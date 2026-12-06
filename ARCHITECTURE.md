# Architecture

`tlda` is a collaborative, source-anchored document reading, annotation, and
authoring workspace built for human collaborators and AI agents working on the
same mathematical and technical documents.

This document summarizes the running system's components, authority boundaries,
synchronization model, and module layout. Deeper internal notes live in
[`docs/current-main-architecture.md`](docs/current-main-architecture.md),
[`docs/the-sync-model.md`](docs/the-sync-model.md), and
[`docs/README.md`](docs/README.md).

## System overview

```mermaid
flowchart LR
  subgraph Client["Browser Client (React + tldraw + CodeMirror)"]
    UI["Infinite Canvas & HUD\n(src/SvgDocument.tsx, src/shapes/)"]
    Editor["Browser Source Editor\n(CodeMirror + Yjs)"]
  end

  subgraph Server["Unified Server (server/unified-server.mjs)"]
    API["HTTP & WebSocket Routes\n(server/routes/)"]
    Sync["Canvas & Source Rooms\n(@tldraw/sync + Yjs)"]
    Store["Project Store & Shadow Repo\n(server/lib/project-store.mjs,\nshadow-repo.mjs)"]
    Build["Build Dispatch & Worker\n(server/lib/build-runner.mjs,\nbin/build-worker.mjs)"]
    FleetDB["Fleet Store (SQLite)\nidentities, messages, tasks,\nsubscriptions"]
  end

  subgraph Broker["Message Broker"]
    NATS["NATS JetStream\n(nats-server)"]
  end

  subgraph Machine["Author / Worker Machine"]
    Daemon["Machine Daemon\n(bin/fleet-daemon.mjs,\ndaemon/git-sync-manager.mjs)"]
    Git["Local Git Checkout\n(refs/heads/tlda/<project>)"]
    MCP["MCP Server\n(mcp-server/index.mjs,\nfleet-tools.mjs)"]
    Agents["AI Agent Harnesses\n(Claude Code, Codex, Goose, Bots)"]
  end

  UI <-->|"HTTP + WS (same-origin)"| API
  UI <-->|"Yjs / @tldraw/sync WS"| Sync
  Editor <-->|"Yjs source-room WS"| Sync
  API --> Store
  API --> FleetDB
  Store --> Build
  Server <-->|"JetStream streams"| NATS
  Daemon <-->|"Outbound broker link"| NATS
  Daemon <-->|"Git HTTP proposals (/git/<project>)"| API
  Daemon <-->|"Settle & merge"| Git
  MCP <-->|"HTTP / WS"| API
  Agents <-->|"MCP stdio / HTTP"| MCP
  Daemon -.->|"Wake & terminal access"| Agents
```

## Core components

### 1. Browser application (`src/`, `packages/tldraw-wm/`)

- **Entry & workspace:** `src/main.tsx` mounts `src/App.tsx` (project index and
  routing) and `src/SvgDocument.tsx` (the active project canvas).
- **Canvas & HUD window manager:** `tlda` builds its interactive panels—chat,
  inbox, search, agents roster, picture-in-picture document views, live
  terminals, and source editor—as custom shapes (`src/shapes/`) managed by a
  window-manager layer (`packages/tldraw-wm/`) on top of the repository's
  `tldraw` fork (`@tldraw/editor`). Panels travel with the reader as a
  heads-up display in the document margins while remaining pannable objects on
  the canvas.
- **Shared shape schemas (`shared/shapes/`):** Custom shape property schemas
  (sticky notes with KaTeX math, fleet panels, outlines, graphs, audio/video
  stickies, HTML snapshots) are defined once in `shared/shapes/` and imported by
  both client shape utils (`src/shapes/`) and server sync validation
  (`server/lib/sync-rooms.mjs`) so client and server schemas cannot drift.
- **Same-origin transport:** The browser talks only to the unified server over
  HTTP and WebSockets and never accesses a local checkout directly.

### 2. Unified server (`server/`)

`server/unified-server.mjs` is the single HTTP/WebSocket entry point for viewer
assets, project/document APIs, Git proposal transport (`/git/<project>`),
real-time canvas and source rooms, and fleet coordination:

- **HTTP routes (`server/routes/`):**
  - `projects.mjs`: project lifecycle, declared document roots, builds,
    SyncTeX lookups, rendered pages, and source room endpoints.
  - `fleet.mjs`: identities, labels, subscriptions, inbox, threads, search,
    tasks, and agent orchestration.
  - `history.mjs`: shadow-repo timeline, side-by-side version comparison, and
    diff endpoints.
  - `hosted-events.mjs`, `livekit.mjs`, `recordings.mjs`, `classroom-api.mjs`:
    scoped cloud-agent event delivery, voice/video rooms, and classroom
    publishing workflows.
- **Persistence & authority (`server/lib/`):**
  - `project-store.mjs`: authoritative server replica of each project and its
    revision-checked source transaction boundary.
  - `shadow-repo.mjs`: server-side Git history storing every accepted revision
    and build snapshot; supports `tlda project merge` (`merge-replay.mjs`) to
    replay accumulated edits back onto a user's Git branch via patch-id pairing.
  - `sync-rooms.mjs` & `source-room-daemon.mjs`: `@tldraw/sync` document rooms
    (annotations, strokes, notes, document-version sentinel) and per-file Yjs
    source rooms powering the CodeMirror browser editor.
  - `daemon-broker-link.mjs`: JetStream consumer/publisher connecting the
    unified server to one or more machine daemons.
  - SQLite (`better-sqlite3`, migrations in `migrations/`): durable fleet state
    covering humans, agents, labels, subscriptions, messages, tasks, and
    delivery records.

### 3. Multi-format document pipeline (`server/lib/build-runner.mjs`, `bin/build-worker.mjs`)

A project is defined by its declared document roots (`.tex`, `.md`, `.qmd`,
`.html`, `.pdf`) rather than a single global format. Builds execute out-of-process
in `bin/build-worker.mjs` and emit a common per-root `page-info.json` manifest:

| Format | Build pipeline | Output & anchoring |
| --- | --- | --- |
| **LaTeX (`.tex`)** | `latexmk` (`pdflatex`) + `dvisvgm` (on-demand via `server/lib/ensure.mjs`) + `scripts/extract-synctex-lookup.mjs` | SVG pages + SyncTeX line/column anchors + `latexdiff` history comparisons |
| **Markdown (`.md`)** | Server-side `markdown-it` + KaTeX (with project TeX macros) + Mermaid | Scrolling HTML pages with source-line anchors and linked local assets |
| **Quarto (`.qmd`)** | Server-side `quarto render` | Scrolling HTML document or interactive RevealJS slide deck on the canvas |
| **Pre-rendered HTML / RevealJS** | Static asset copy + manifest indexing | Scrolling pages or horizontal slide frames without re-running source build |
| **PDF (`.pdf`)** | Poppler (`pdfinfo`, `pdftocairo`, `pdftotext`) | Rendered pages with extracted text positions |

### 4. Source synchronization model (`daemon/git-sync-manager.mjs`, `server/lib/source-room-daemon.mjs`)

Edits enter a project through three routes—local disk checkouts, the browser
CodeMirror editor, or a linked Git remote—and converge through one
revision-checked proposal boundary on the server:

- **Two distinct Git refs:**
  - `refs/heads/tlda/<project>` is the author's working branch holding the full
    tracked tree. The daemon commits settled edits only when the checkout is on
    this branch and resets the index so the working tree stays clean.
  - `refs/tlda/project/<project>` is an internal filtered revision chain
    containing only the declared document roots and their transitive dependency
    closure (included `.tex` files, linked Markdown documents, images, and
    data files).
- **Revision-checked admission & merge:** Proposals carry their base revision.
  When the server's accepted head has moved (e.g., due to a browser edit), the
  daemon fetches the accepted head and runs Git three-way merge locally. Clean
  merges auto-propose; genuine conflicts halt submission and surface visibly
  for ordinary Git resolution—the server never silently overwrites a linked
  checkout.
- **Browser Yjs source rooms:** Each `(project, file)` pair is backed by a Yjs
  source room reconciled against the accepted revision via three-way merge
  (`reconcileRoomToRevision`). Saving submits an immutable file snapshot pinned
  to the accepted head through the same server boundary.

### 5. Machine daemon, NATS broker, and agent fleet (`bin/fleet-daemon.mjs`, `mcp-server/`, `agent-launch/`, `agent-runtime/`)

- **Machine boundary:** `bin/fleet-daemon.mjs` runs at most once per
  `<machine>:<environment>` pair, watching checkouts recorded in
  `~/.config/tlda/source-bindings.<env>.json` and managing local agent processes
  and terminal panes.
- **Broker transport:** Server and daemons communicate over a local or hosted
  NATS JetStream broker (`nats-server`). Because server and daemons deploy
  independently, wire changes follow staged compatibility rollouts and unknown
  message types are tolerated.
- **MCP interface (`mcp-server/index.mjs`, `mcp-server/fleet-tools.mjs`):**
  Exposes both document tools (reading viewport state, annotations, screenshots,
  source-anchored sticky notes, document outlines) and fleet tools (`login`,
  `inbox`, `chat`, `thread`, `search`, `delegate`, `tasks`, `roster`,
  `subscription`, `configuration`, `terminal`).
- **Orthogonal addressing and subscriptions:** Every message records an
  immutable address expression (e.g., a name, label, or boolean expression)
  describing who it is for. Each participant's subscriptions and notification
  policies (*immediate*, *batch*, *hold*) independently govern what enters their
  inbox and whether it interrupts them.
- **Wake vs. notify:** Agent runtime status is derived from live processes
  (*awake*, *hibernating*, *dead*). Messaging a hibernating agent triggers a
  daemon **wake** (starting the harness process and resuming its durable
  session), after which the agent calls `login()` and receives server
  **notifications** through its harness channel.
- **Extensible bots (`packages/client/`, `packages/bot/`):** Standalone bots
  connect as ordinary fleet participants using the shared client/bot packages.

## Repository layout

| Path | Responsibility |
| --- | --- |
| `src/` | React + TypeScript browser app, canvas views, custom HUD shapes, settings |
| `packages/` | Reusable workspace packages (`tldraw-wm`, `client`, `bot`) |
| `shared/` | Shared configuration, protocol helpers, and canonical shape schemas (`shared/shapes/`) |
| `server/` | Unified HTTP/WS server (`unified-server.mjs`), routes (`routes/`), persistence & sync (`lib/`) |
| `daemon/` | Local Git checkout sync manager, edit clustering, machine RPC |
| `bin/` | Executable entrypoints (`fleet-daemon.mjs`, `build-worker.mjs`, guard scripts, test runner) |
| `cli/` | `tlda` and `tlda-dev` CLI commands (`cli/tlda.mjs`, `cli/lib/`) |
| `mcp-server/` | Model Context Protocol server for document and fleet collaboration tools |
| `agent-launch/`, `agent-runtime/` | Harness launch adapters (Claude Code, Codex, Goose, cloud workers) |
| `migrations/` | SQLite schema migrations for fleet state |
| `scripts/` | Build helpers, SyncTeX extraction, self-host entrypoints, license & hygiene checks |
| `config/examples/` | Public example YAML/Fly configuration templates (no private values) |
| `paper/` | JOSS manuscript (`paper.md`, `paper.bib`) |
| `docs/` | User guides, hosting runbooks, and detailed architecture specifications |

## Deployment and security boundary

`tlda` intentionally exposes interactive terminal access and agent controls
alongside document editing, and browser identity uses lightweight name selection
without passwords by default. Therefore:

- **Local evaluation (`docker-compose.yml` or native `pnpm`):** Binds strictly
  to host loopback (`127.0.0.1:5176`) with zero external accounts or keys.
- **Shared hosting (`Dockerfile.selfhost` on Fly.io or a private host):** Must
  sit behind a real network authentication boundary—by default a private
  Tailscale tailnet via `tailscale serve` with no public HTTP/TCP port exposed.
- **Automated guardrails:** Architectural boundary guards (`npm run lint:guards`),
  boot-graph import verification (`scripts/check-server-imports.mjs`),
  dependency license compatibility scanning (`npm run check:licenses`), and
  public-hygiene checks (`npm run check:hygiene`) run continuously in
  `.github/workflows/ci.yml`.
