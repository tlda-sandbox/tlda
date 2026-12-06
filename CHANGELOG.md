# Changelog

All notable changes to `tlda` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
for tagged releases.

## [Unreleased]

### Added
- Root [`docker-compose.yml`](docker-compose.yml) built on `Dockerfile.selfhost`
  for one-command, zero-account local evaluation on loopback (`127.0.0.1:5176`).
- Two-tier Quickstart in [`README.md`](README.md) covering local Docker Compose
  evaluation and private Fly.io + Tailscale hosting.
- Main GitHub Actions CI workflow ([`.github/workflows/ci.yml`](.github/workflows/ci.yml))
  running strict TypeScript checks, architectural guards, dependency license
  compatibility scanning (`scripts/check-dependency-licenses.mjs`), public-hygiene
  checks (`scripts/check-public-hygiene.mjs`), production build, core unit tests,
  and a self-host container startup smoke test.
- Root [`ARCHITECTURE.md`](ARCHITECTURE.md), [`CONTRIBUTING.md`](CONTRIBUTING.md),
  GitHub issue templates, and a subtle in-app "Report Bug / Feedback" link in
  the Settings panel footer.
- Anchored scroll physics and UI stillness invariants (`docs/ui-stillness.md`)
  plus refined light/dark themes and unread-sender rail controls.

## [0.5.1] - 2026-12-05

### Added
- Per-root document manifests (`page-info.json` and root index), allowing a
  project to be defined solely by its declared document roots rather than a
  single project-level format.
- `git-filter-repo` bundled into `Dockerfile.selfhost` so `tlda project link`
  seeds shadow history directly inside self-hosted containers.
- Support for opening the project index cleanly on a fresh server with zero
  projects.

### Fixed
- Self-hosted container setup and linking via the in-container `loopback`
  environment (`tlda --env loopback project link`).
- Overleaf token cloning and resume flows in the guided self-host setup.
- Deferred agent wake retries under launch-cap pressure and reconnect-only chat
  history catch-up after server restarts.

## [0.5.0] - 2026-12-04

### Added
- Single-machine self-hosted container image (`Dockerfile.selfhost`) bundling
  TeX Live, NATS JetStream, unified server, fleet daemon, and Tailscale
  (`tailscale serve` behind the owner's tailnet) with automated GHCR publishing
  (`.github/workflows/selfhost-image.yml`).
- Guided self-host setup (`docs/start-here.md` and `docs/claude-cloud-setup.md`)
  and cloud agent worker onboarding (`docs/cloud-fleet-workers.md`).
- Chat suggestion chips routed directly back to their authoring agent.

## Pre-release Milestones

Earlier development milestones prior to the `v0.5.0` tagged release series,
recorded from repository commit history:

- **2026-10-24 — NATS JetStream broker transport (`1309e2e33`):** Moved
  daemon-to-server synchronization and agent notification delivery onto a
  durable NATS JetStream broker (`server/lib/daemon-broker-link.mjs`).
- **2026-08-25 — Dual-ref Git-proposal sync model (`cab3ac545`):** Separated
  the author's working branch (`refs/heads/tlda/<project>`) from the filtered
  document-closure revision chain (`refs/tlda/project/<project>`), added
  three-way Yjs source-room reconciliation, and introduced `tlda project merge`.
- **2026-08-04 — `0.4.0` release line (`a7ab18307`):** Shared working
  environment for human and AI agent fleets, per-agent subscriptions and
  searchable threads, terminal sessions in chat, unified voice dictation, touch
  canvas gestures, and revision-checked source transactions
  (`.github/release-notes-v0.4.0.md`).
- **2026-07-31 — Quarto Markdown & RevealJS decks (`625cfe4e1`):** Added
  server-rendered `.qmd` support for scrolling documents and interactive
  RevealJS slide decks laid out on the canvas.
- **2026-05-30 — Unified fleet MCP server (`0d7365641`):** Merged fleet
  collaboration tools (identities, inbox, subscriptions, delegation, tasks,
  agent lifecycle) into the `tlda` MCP server (`mcp-server/fleet-tools.mjs`).
- **2026-02-04 — Initial canvas prototype (`9e22d60c9`):** First commit of the
  tldraw-based LaTeX SVG + SyncTeX annotation canvas with Yjs real-time sync
  and MCP annotation tools.

[Unreleased]: https://github.com/tlda-app/tlda/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/tlda-app/tlda/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/tlda-app/tlda/releases/tag/v0.5.0
