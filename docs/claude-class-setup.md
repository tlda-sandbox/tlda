# Setting up a class with Claude

This guide is written for a Claude Code (or Claude chat) session that sets up a
course website and optional Fly.io Classroom backend for an instructor — without
asking the instructor to memorize CLI commands.

An instructor starts by pasting:

> Follow docs/claude-class-setup.md in tlda-app/tlda — set up a class for me.

For the full conceptual overview of all three adoption rungs, see
[Teaching a class with tlda](teaching-a-class.md).

## Instructions for the Claude reading this

You run the setup commands; the instructor answers three short questions, signs
into accounts in their browser when needed, and verifies the finished links.

- Say what each step is for in one plain sentence before running it.
- Verify each step before moving to the next. If a check fails, explain what
  failed plainly and fix that step; do not push past a broken check.
- **Never print keys or tokens, and never ask the instructor to paste a secret
  into chat.** Check environment variables by name only. If the instructor
  accidentally pastes a key into chat, have them revoke it immediately and mint
  a new one.
- **Keep the security boundary strict:**
  - The **static course website** (GitHub Pages or another HTTPS static host)
    and the isolated **Classroom backend** (`server/classroom-server.mjs`) are
    student-facing over HTTPS. `server/classroom-server.mjs` serves only
    Classroom identities, WebAuthn passkeys, homework drafts, hand-ins, and
    marking rooms — no fleet, daemon, terminals, or source builds.
  - The **authoring `tlda` server** (`server/unified-server.mjs`) exposes
    terminals and agent controls and must **never** be exposed on a public
    `[http_service]` port. Keep it on localhost or inside a private Tailscale
    tailnet (see [Start here](start-here.md)).
- Keep what you show the instructor short and plain: the one question you are
  asking, the URL to open, and any failure in plain English.
- Put a `timeout` on any remote or long-running command so nothing hangs
  silently.

---

## Step 0: Ask three questions

Ask these three questions in one short message and wait for the answers:

1. **Course name and repository:** What short course slug and title do you want
   (for example `econ101` and `"Econometrics 101"`), and do you already have a
   Quarto course repository on GitHub or should we create a fresh starter?
2. **How much of tlda do you want right now?**
   - **Option A — Static course site only (no server):** `halfass-book` +
     `hw-notebook` on GitHub Pages. Students edit homework in the browser
     (WebR, local drafts, `.qmd`/`.zip` downloads) with nothing to host.
   - **Option B — Static course site + live Classroom on Fly.io (recommended
     for running a class):** adds student registration with WebAuthn passkeys,
     server-synced homework drafts, submissions, and an instructor gradebook.
   - **Option C — Option B + private `tlda` authoring workspace:** adds the
     private canvas/agent authoring workflow on your machine or a private
     Tailscale Fly box.
3. **If Option B or C:** What is your university login and display name (for
   your instructor account, e.g. `jsmith` / `"Prof. Jordan Smith"`), and which
   city are you near (to pick the closest Fly.io region)?

---

## Step 1: Check the environment

Check what tools and credentials are available without printing secret values:

```bash
for cmd in git node quarto; do
  command -v "$cmd" >/dev/null && echo "$cmd: ok" || echo "$cmd: MISSING"
done
# Needed if publishing to GitHub Pages:
command -v gh >/dev/null && gh auth status >/dev/null 2>&1 && echo "gh: ok" || echo "gh: not signed in"
# Needed only for Option B / C (Fly.io Classroom):
command -v flyctl >/dev/null && echo "flyctl: ok" || echo "flyctl: MISSING"
[ -n "${FLY_API_TOKEN:-}" ] && echo "FLY_API_TOKEN: set" || echo "FLY_API_TOKEN: unset (flyctl auth login or env var needed)"
```

- If `quarto` is missing, direct the instructor to
  https://quarto.org/docs/get-started/ (or install on macOS with
  `brew install --cask quarto`). For R homework chunks, R with `knitr` is also
  needed locally.
- For **Option B / C**, if `flyctl` is not signed in and `FLY_API_TOKEN` is
  unset, have the instructor create an account at https://fly.io/app/sign-up,
  add billing, and either run `flyctl auth login` in their terminal or put an
  organization deploy token into their environment's `FLY_API_TOKEN` variable
  (never pasted into chat). Verify with `flyctl apps list >/dev/null`.

---

## Step 2: Scaffold the course repository (`halfass-book` + `hw-notebook`)

Use the course slug (`COURSE=econ101`) and title (`TITLE="Econometrics 101"`)
from Step 0. If the instructor already has a Quarto repository, clone it and
add the extensions in place without overwriting existing chapters.

For a fresh starter repository:

```bash
COURSE=econ101
mkdir -p "$COURSE/chapters" "$COURSE/slides" "$COURSE/homework"
cd "$COURSE"
git init -b main
quarto add tlda-app/tlda/extensions/halfass-book --no-prompt
quarto add tlda-app/tlda/extensions/hw-notebook --no-prompt
```

Create starter course files:

- `_quarto.yml`:

```yaml
project:
  type: halfass-book

book:
  title: "Econometrics 101"
  author: "Course Instructor"
  chapters:
    - index.qmd
    - chapters/ch1-intro.qmd
    - slides/deck1-overview.qmd
    - homework/hw1.qmd
```

- `index.qmd` (`# Preface {.unnumbered}` with course welcome).
- `chapters/ch1-intro.qmd` (`# Introduction` with a short opening section).
- `slides/deck1-overview.qmd` (`title: "Lecture 1: Overview"`, `format: revealjs: { output-file: deck1-overview.html, html-math-method: katex }`, and two slides).
- `homework/hw1.qmd` with at least one `#exr-...` `.callout-exercise`, an
  optional `.callout-starter`, and a `.callout-solution` block. (For Option B/C,
  also include `tlda-classroom-server: "https://<APP>.fly.dev"` and
  `tlda-classroom-assignment: "hw1"` in the homework front matter.)

### Sync the `hw-notebook` runtime bundle

The `hw-notebook` extension does not commit prebuilt JavaScript bundles. From a
checkout of `tlda-app/tlda`, build the notebook bundle and copy it into the
course repository's `_extensions/hw-notebook/assets/` directory (or host
`classroom-notebook.js` + `assets/pdfjs/` at a static HTTPS URL and pass
`--script` / `--pdfjs-base` below):

```bash
# In the tlda checkout:
pnpm install --frozen-lockfile --ignore-scripts
node cli/tlda.mjs config init
pnpm rebuild && pnpm run postinstall && pnpm run build
node scripts/sync-hw-notebook-extension.mjs
cp -R extensions/hw-notebook/_extensions/hw-notebook/assets \
  "/path/to/$COURSE/_extensions/hw-notebook/assets"
```

### Render and verify zero solution leaks

```bash
cd "/path/to/$COURSE"
quarto render
node _extensions/hw-notebook/render-handout.mjs homework/hw1.qmd --output-dir _book/homework-handouts
```

Verify both outputs before continuing:

1. `_book/halfass-manifest.json` exists, has `"version": 1` and
   `"kind": "halfass-book"`, and lists `index.html`, `chapters/ch1-intro.html`,
   `slides/deck1-overview.html`, and `homework/hw1.html` with accurate `kind`
   and `chapterNumber`.
2. `_book/homework-handouts/hw1.html` and `_book/homework-handouts/hw1.qmd`
   contain `#ans-` answer boxes and **zero** matches for `callout-solution` or
   solution text (`render-handout.mjs` enforces this fail-closed).

Commit the starter course files (keeping `_book/` and `.quarto/` gitignored).

---

## Step 3: Publish the static course site (GitHub Pages)

Push the course repository to GitHub (or use the instructor's preferred static
host) and publish `_book/` to GitHub Pages (for example via `quarto publish gh-pages`
or a GitHub Actions workflow that runs `quarto render` and
`render-handout.mjs`).

Record the live static course URL, e.g.:

```
SITE_URL=https://<github-user>.github.io/<course>/
```

Verify `curl -fsSI "$SITE_URL"` returns HTTP 200 and
`curl -fsS "${SITE_URL}halfass-manifest.json"` returns the valid manifest.

> **Stop here if the instructor chose Option A.** Give them their live course
> URL and student homework URL (`${SITE_URL}homework-handouts/hw1.html`), and
> let them know they can come back anytime to add Option B (Classroom) without
> changing their course files.

---

## Step 4: Deploy the Classroom backend on Fly.io (Option B / C)

Deploy **only** the isolated Classroom backend (`server/classroom-server.mjs`)
on its own public HTTPS Fly app. Never deploy `server/unified-server.mjs` with
a public `[http_service]` block.

Choose a unique Fly app name (for example `APP=${COURSE}-classroom`) and the
closest region from `flyctl platform regions` (`REGION=<region>`).

Create the app, a 10 GB persistent volume, and a fresh operator secret (never
printed to chat):

```bash
APP="${COURSE}-classroom"
REGION="<region>"
SITE_URL="https://<github-user>.github.io/<course>/"

flyctl apps create "$APP"
flyctl volumes create classroom_data --app "$APP" --region "$REGION" --size 10 --yes
TOKEN=$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')
flyctl secrets set --app "$APP" --stage TLDA_TOKEN_RW="$TOKEN"
unset TOKEN
```

In the `tlda-app/tlda` checkout (after `pnpm run build` in Step 2 produced
`dist/`), write a minimal `Dockerfile.classroom` that installs dependencies
with `pnpm` and runs only `server/classroom-server.mjs` against `/data`:

```dockerfile
FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential python3 git ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && corepack enable
COPY package.json pnpm-lock.yaml ./
COPY patches/ ./patches/
RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm rebuild
COPY server ./server
COPY shared ./shared
COPY packages/tlda-notebook ./packages/tlda-notebook
COPY migrations ./migrations
COPY dist/classroom-notebook.js ./dist/classroom-notebook.js
COPY dist/assets/pdfjs ./dist/assets/pdfjs
COPY extensions/tlda-classroom-positron/package.json ./extensions/tlda-classroom-positron/package.json
COPY extensions/tlda-classroom-positron/src/classroom-upload.js ./extensions/tlda-classroom-positron/src/classroom-upload.js
CMD ["sh", "-c", "mkdir -p /data/files /data/rooms && exec node server/classroom-server.mjs"]
```

And a Fly config (`fly-classroom.toml`) pointing `TLDA_CLASSROOM_READER_URLS`
at `SITE_URL` (the trailing `/` is required so CORS and WebAuthn passkey origin
checks succeed; remember `server/classroom-server.mjs` is the API/draft
backend — the Classroom frontend shell `app.html` is published on `SITE_URL`
via `frontend: 'classroom'`, see [Classroom backend](classroom-backend.md)):

```toml
app = "econ101-classroom"
primary_region = "iad"

[build]
  dockerfile = "Dockerfile.classroom"

[env]
  HOST = "0.0.0.0"
  PORT = "5176"
  TLDA_CLASSROOM_DB = "/data/classroom.db"
  TLDA_CLASSROOM_FILES_DIR = "/data/files"
  TLDA_CLASSROOM_ROOMS_DIR = "/data/rooms"
  TLDA_CLASSROOM_CLIENT_LOG = "/data/client.log"
  TLDA_CLASSROOM_READER_URLS = '["https://<github-user>.github.io/econ101/"]'
  # Permanent, and different for a test copy of the course on the same host.
  TLDA_CLASSROOM_PASSKEY_DEPLOYMENT = "econ101"

[http_service]
  internal_port = 5176
  force_https = true
  auto_stop_machines = "stop"
  auto_start_machines = true
  min_machines_running = 0

[mounts]
  source = "classroom_data"
  destination = "/data"

[[vm]]
  size = "shared-cpu-1x"
  memory = "1gb"
```

Deploy (passing `--depot=false` so remote builds work from Claude cloud
sessions too) and verify health:

```bash
flyctl deploy --config fly-classroom.toml --app "$APP" --ha=false --depot=false
curl -fsS "https://${APP}.fly.dev/api/health"
```

Verify the JSON response includes `"ok":true` and `"service":"classroom"`.

---

## Step 5: Bootstrap the course, instructor account, and Homework 1

Make sure `homework/hw1.qmd` has:

```yaml
tlda-classroom-server: "https://<APP>.fly.dev"
tlda-classroom-assignment: "hw1"
```

Point `tlda`'s local environment configuration at `https://${APP}.fly.dev` (with
the operator token stored in `~/.config/tlda/` with mode `0600`, never printed
in chat), then run `tlda classroom setup` using `hw-notebook`'s zero-dependency
Node stripper as `--handout-generator`:

```bash
tlda classroom setup \
  --course "$COURSE" \
  --course-title "$TITLE" \
  --assignment hw1 \
  --assignment-title "Homework 1" \
  --due 2026-09-18T23:59:00Z \
  --homework-root "/path/to/$COURSE" \
  --homework homework/hw1.qmd \
  --handout-generator _extensions/hw-notebook/strip-solutions.mjs \
  --solution-filter _extensions/hw-notebook/hw-notebook.lua \
  --instructor-login "<university-login>" \
  --instructor-preferred-name "<Instructor Name>"
```

Record the printed **Registration**, **Gradebook**, and **Student work** paths
(no URL carries a `name=` parameter).

---

## Step 6: Verify end to end (including passkeys)

Have the instructor check four things in their browser and confirm each works:

1. **Course website:** open `SITE_URL` and confirm the chapters, RevealJS slide
   deck, and Homework 1 handout all load with zero solutions visible on the
   student page.
2. **Registration + WebAuthn passkey:** open the printed **Registration** URL
   on the HTTPS course origin, enroll a test account, click **Add passkey**
   (Touch ID / Face ID / Windows Hello), sign out or open a fresh private
   window, and sign back in with that passkey.
3. **Homework notebook draft:** open
   `https://${APP}.fly.dev/classroom/assignments/hw1/draft`, edit an answer,
   confirm the toolbar reports saved to the server, and confirm no solution
   block appears.
4. **Gradebook:** open the **Gradebook** URL as the instructor (using
   `tlda classroom login --course "$COURSE" --login "<university-login>"` if a
   fresh instructor link is needed) and confirm `hw1` appears.

Report back clearly to the instructor: their live course URL, Classroom backend
URL, student registration URL, instructor gradebook URL, and anything that
needed attention.

---

## Step 7: Optional — add the private `tlda` authoring workspace (Option C)

If the instructor also wants the shared canvas, voice notes, RevealJS deck
outline workflow, and agent collaboration:

- **Quarto courses (recommended):** run `tlda server start` and `tlda daemon run`
  locally on a macOS or Linux machine that has `quarto` and R/Python installed
  (see [Run locally on localhost](../README.md#run-locally-on-localhost)), then
  run `tlda book link` inside the course checkout and use
  `tlda classroom new <deck|chapter|homework> <name>` to add course items.
- **Private cloud authoring box (LaTeX/Markdown or custom Quarto image):**
  follow [Start here](start-here.md) and
  [Setting up tlda from a Claude Code session](claude-cloud-setup.md) to stand
  up a separate Tailscale-only Fly machine. Never combine the private authoring
  server with the public Classroom Fly app.

---

## Later: everyday prompts the instructor can send Claude

Once the class is live, the instructor can return to Claude and ask in plain
English:

- *"Add Homework 2 (`hw2`) due next Friday to my course."* → scaffold
  `homework/hw2.qmd` and run `tlda classroom setup --instructor-token-file ...`.
- *"A student got locked out of Classroom — generate a recovery link for
  `<login>`."* → run `tlda classroom repair --course <course> --login <login>`.
- *"Render and publish my latest edits to the course site."* → run
  `quarto render`, `render-handout.mjs`, verify zero solution leaks, and
  publish `_book/`.
- *"Check if my Classroom server is healthy."* → run
  `flyctl status --app "$APP"` and `curl -fsS "https://${APP}.fly.dev/api/health"`.
