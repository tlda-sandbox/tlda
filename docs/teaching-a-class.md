# Teaching a class with tlda

Everything for teaching a Quarto course lives in this single repository
(`tlda-app/tlda`). You do not have to adopt all of it at once. Start with the
standalone Quarto extensions on a static website, add the Classroom server when
you want student accounts and homework collection, and add the private `tlda`
authoring workspace if you want canvas review, agent collaboration, and deck
tooling.

If you would rather talk Claude through creating a course site and Classroom
server without memorizing CLI commands, start with
[Setting up a class with Claude](claude-class-setup.md).

## Three rungs — adopt as little or as much as you want

| Rung | What you use | Hosting required | What students get |
| --- | --- | --- | --- |
| **1. Quarto extensions alone** | `extensions/halfass-book` + `extensions/hw-notebook` | Any static host (GitHub Pages, Canvas files, department web space) | Course book mixing chapters, RevealJS decks, and homework sheets; browser-editable homework notebooks (WebR, cropping, IndexedDB drafts, `.qmd`/`.zip` downloads) |
| **2. Classroom server** | `server/classroom-server.mjs` + static course site | One HTTPS Classroom backend (e.g. Fly.io) + static course site | Student registration with **WebAuthn passkeys**, server-synced homework drafts, phone QR upload for handwritten work, hand-ins, and instructor gradebook/marking |
| **3. Authoring in `tlda`** | Private `tlda` server + daemon + `tlda book` / `tlda classroom` CLI | Localhost or private Tailscale server (never public) | Canvas annotation, live Git-backed editing, `tlda classroom new` per-item worktrees, RevealJS deck outline & paired reader companion, preview → publish workflow |

Every rung reads the same Quarto source files and manifest format, so moving up
a rung does not require rewriting your course repository.

---

## Rung 1: Quarto extensions alone (no server)

Both extensions install directly from `tlda-app/tlda` into any Quarto project.

### 1a. Course book, slide decks, and homeworks (`halfass-book`)

[`extensions/halfass-book`](../extensions/halfass-book/README.md) wraps
Quarto's `book` project type with HTML defaults (`embed-resources: false`,
`fig-format: svg`, `html-math-method: katex`) for course repositories that mix
numbered chapters, RevealJS slide decks, and homework pages under one
`_quarto.yml`.

```bash
quarto add tlda-app/tlda/extensions/halfass-book
```

Point `_quarto.yml` at `project: type: halfass-book`:

```yaml
project:
  type: halfass-book

book:
  title: "Econometrics 101"
  author: "Course Instructor"
  chapters:
    - index.qmd
    - chapters/ch1-intro.qmd
    - chapters/ch2-regression.qmd
    - slides/deck1-overview.qmd
    - homework/hw1-practice.qmd
```

Rendering the book with `quarto render` emits `_book/halfass-manifest.json`
(`version: 1`, `kind: "halfass-book"`), listing every rendered page with its
clean `title` (stripped of chapter-number prefixes), separate `chapterNumber`,
`kind` (`"chapter"`, `"deck"`, `"homework"`, or `"page"`), and `source`.
`tlda`'s server, builder, publisher, and Classroom frontend all dual-support
`halfass-manifest.json` alongside `tlda-manifest.json`.

When you work in a sparse branch or worktree where sibling chapters are absent
from disk, render one chapter cleanly using the bundled zero-dependency stand-in
renderer (temporary metadata-only stand-ins are removed automatically on exit,
error, or interruption):

```bash
node _extensions/halfass-book/render-subset.mjs \
  --project /path/to/sparse-worktree \
  --sources-dir /path/to/full-course-repo \
  chapters/ch2-regression.qmd
```

### 1b. Single-source homework notebooks (`hw-notebook`)

[`extensions/hw-notebook`](../extensions/hw-notebook/README.md) turns one master
homework `.qmd` — containing exercises, optional `.callout-starter` code, and
`.callout-solution` blocks — into a static, browser-editable student handout
with zero backend required.

```bash
quarto add tlda-app/tlda/extensions/hw-notebook
```

Author each exercise and its solution in a single file (e.g., `homework/hw1.qmd`):

````markdown
---
title: "Homework 1: Estimation"
---

::: {#exr-sample-mean .callout-exercise}
## Sample Mean

Compute the sample mean of `x <- c(12, 15, 18, 21, 24)` in R.
:::

::: {.callout-starter}
```{r}
x <- c(12, 15, 18, 21, 24)
# Replace NA with your answer
ans <- NA
ans
```
:::

::: {.callout-solution}
The sample mean is `18`.

```{r}
mean(c(12, 15, 18, 21, 24))
```
:::
````

#### Why stripping happens pre-render

Quarto Lua/Pandoc filters run *after* `knitr` executes code chunks. Stripping
solutions only in Lua would still execute solution-only R chunks during
`quarto render` and risk leaking generated figures or files.

`hw-notebook` strips solutions **before** Quarto runs:

1. `_extensions/hw-notebook/strip-solutions.mjs` removes `.callout-solution`,
   `.solution`, `#sol-*`, `.discussion`, `# hw-solution-only: begin/end`
   regions, and HTML authoring comments, replacing each solution with an
   `#ans-<exercise-id>` `.callout-answer` div seeded with any preceding
   `.callout-starter`.
2. `_extensions/hw-notebook/render-handout.mjs` stages *only* the stripped
   student `.qmd` and its transitive referenced assets into a clean temporary
   directory, runs `quarto render --to hw-notebook-html` there, and fails closed
   if any solution marker appears in the student `.qmd` or rendered HTML.

To bundle the browser notebook runtime from a checkout of `tlda` (or pass
`--script` and `--pdfjs-base` pointing to an already-hosted copy):

```bash
# Once in your tlda checkout to populate extensions/hw-notebook/_extensions/hw-notebook/assets/:
pnpm run build
node scripts/sync-hw-notebook-extension.mjs

# Render a solution-free student handout from your course repo:
node _extensions/hw-notebook/render-handout.mjs homework/hw1.qmd --output-dir _output
```

Host `_output/` on GitHub Pages, Canvas, or any static HTTPS server. Students
open `hw1.html` and can:

- edit Markdown, LaTeX math, and R chunks directly in place;
- run R code in the browser via **WebR** (including SVG plots and parallel
  browser workers for `furrr`);
- crop and attach photos or PDF pages of handwritten work;
- keep drafts locally in IndexedDB/localStorage (if browser storage is blocked,
  the toolbar warns plainly that edits live only in the current tab until
  downloaded); and
- download `.qmd` or a self-contained `.zip` seeded from the staged
  solution-free assignment asset bundle (preserving relative paths for data
  files, audio clips, and setup/knitr includes), which renders locally from an
  empty folder with standard Quarto and R/`knitr`.

> **Languages note:** Quarto itself renders R or Python chunks at build time
> (and `tlda`'s builder carries both `webr.resources` and `pyodide.resources`
> for courses that use `quarto-live`). `hw-notebook`'s built-in browser code
> runner executes R via WebR.

---

## Rung 2: Classroom server + student workflow

Step up to Rung 2 when you want students to sign in with passkeys, keep synced
homework drafts across devices, hand in directly from the browser or Positron,
and receive marked feedback in a gradebook.

### Security boundary

Keep the two surfaces separate:

- **Student-facing:** your static course website (GitHub Pages or any HTTPS
  static host carrying the Classroom shell) plus the isolated Classroom backend
  ([`server/classroom-server.mjs`](../server/classroom-server.mjs)). The
  Classroom backend serves only identities, WebAuthn passkeys, homework drafts,
  submissions, and marking rooms — it runs **no** fleet, broker, daemon,
  terminals, or source builds. See [Classroom backend](classroom-backend.md) for
  its exact environment variables (`TLDA_CLASSROOM_DB`,
  `TLDA_CLASSROOM_FILES_DIR`, `TLDA_CLASSROOM_ROOMS_DIR`,
  `TLDA_CLASSROOM_CLIENT_LOG`, `PORT`, `HOST`, `TLDA_CLASSROOM_READER_URLS`, and
  an operator token such as `TLDA_TOKEN_RW`).
- **Instructor-only:** your `tlda` authoring server (if you use Rung 3) stays
  private on localhost or behind Tailscale, never on the public internet.

### Bootstrap a course and first assignment

From a machine with `tlda` configured against your Classroom server, run
`tlda classroom setup`. Both Python handout scripts and `hw-notebook`'s
zero-dependency Node stripper (`_extensions/hw-notebook/strip-solutions.mjs`)
work as `--handout-generator`:

```bash
tlda classroom setup \
  --course econ101 \
  --course-title "Econometrics 101" \
  --assignment hw1 \
  --assignment-title "Homework 1: Estimation" \
  --due 2026-09-18T23:59:00Z \
  --homework-root /path/to/econ101 \
  --homework homework/hw1.qmd \
  --handout-generator _extensions/hw-notebook/strip-solutions.mjs \
  --solution-filter _extensions/hw-notebook/hw-notebook.lua \
  --instructor-login jsmith \
  --instructor-preferred-name "Prof. Jordan Smith"
```

`tlda classroom setup` prints three course URLs (none containing a `name=`
query parameter):

- **Registration:** `?workspace=classroom-register&course=econ101&project=...`
- **Gradebook:** `?workspace=classroom-gradebook&course=econ101`
- **Student work / hand-in:** `?workspace=classroom-work&assignment=hw1`

To add later assignments without recreating the course or rotating your
instructor credential, pass `--instructor-token-file <path>` to
`tlda classroom setup`.

### Student registration and WebAuthn passkeys

1. Share the **Registration** URL with your class. Each student enrolls once
   with their course identity.
2. Prompt students to save a **passkey** (Touch ID, Face ID, Windows Hello, or
   security key; up to 20 per account). Passkeys are bound to the course's
   HTTPS origin (`TLDA_CLASSROOM_READER_URLS`), so returning students sign back
   in cleanly without hunting for an old login link.
3. If a student loses access on all devices, issue a 7-day recovery link:

```bash
tlda classroom repair --course econ101 --login student-id
```

### Interactive drafts, submissions, and marking

- Students work on an assignment at `/classroom/assignments/<id>/draft`. When
  Classroom serves an `hw-notebook`-rendered handout page, it strips any
  standalone browser-only script tag before injecting the server-backed
  Classroom client, so drafts sync to the student's Git-backed draft repository
  on the server (with QR-code handoff for photographing handwritten work on a
  phone).
- **Sync** in the editor plugin brings the folder on a student's computer and the
  same draft together, and **Download .zip** on the page gives them an ordinary
  folder that builds without tlda.
- Students submit from the notebook or from Positron, and review returned
  feedback at `?workspace=classroom-work&assignment=<id>`.
- Instructors check assignments, return to marking, or attach an existing
  solutions project with:

```bash
tlda classroom assignments --course econ101
tlda classroom login --course econ101 --assignment hw1 --login jsmith
tlda classroom attach --course econ101 --assignment hw1 --solutions <solutions-project>
```

### Publishing your course website

When publishing a static course site with the Classroom shell attached,
`tlda`'s publisher (`bin/build-qmd-course-publication.mjs` and
`refreshPublishedSiteReader`) reads and refreshes whichever book manifest the
site uses (`static/book/halfass-manifest.json` or
`static/book/tlda-manifest.json`), enriches RevealJS slide decks, and fails
closed if any student-facing homework page still contains a solution block,
`.discussion` note, or presenter note.

---

## Rung 3: Authoring the course in the `tlda` workspace

Step up to Rung 3 when you want to write and revise chapters, RevealJS decks,
and homeworks on `tlda`'s shared canvas with collaborators or AI agents before
publishing.

### Run your private authoring server

Because Quarto (`.qmd`) builds invoke `quarto` (and R or Python if chunks run
code), run your authoring server on a machine that has Quarto and your course's
R/Python toolchain installed — either locally on macOS/Linux (see
[Run locally on localhost](../README.md#run-locally-on-localhost)) or privately
behind Tailscale ([Hosting tlda](hosting.md)).

> **Self-hosted Fly image note:** the prebuilt `ghcr.io/tlda-app/tlda-selfhost`
> image used by [Start here](start-here.md) ships TeX Live and Node for LaTeX
> and Markdown papers, not Quarto/R. For Quarto courses, run the authoring
> server on a local machine with Quarto installed, or build a custom image with
> Quarto and R included.

### Link a course book and work item-by-item

Link your `halfass-book` (or `tlda`) course repository from its `main`
checkout:

```bash
cd /path/to/econ101
tlda book link
```

Each active chapter, deck, or homework gets its own isolated branch
(`tlda/<item>`) and worktree (`_projects/<item>`), so edits rebuild just that
item without blocking the rest of the course:

```bash
# Scaffold a new chapter, deck, or homework and link it automatically
tlda classroom new chapter ch3-instrumental-variables --unscheduled
tlda classroom new deck lecture-iv --unscheduled
tlda classroom new homework hw2 --assignment hw2 --unscheduled

# Or open an existing item already on main as its own project
tlda classroom new chapter ch1-intro --existing --unscheduled
```

Use `tlda book edit <project>` to recreate `_projects/<project>` when revisiting
a completed item, `tlda book path <project>` to print its worktree path, and
`tlda book complete <project>` to merge `tlda/<project>` back into `main` and
remove its temporary worktree while keeping its built page in the book.

### Slide decks, outlines, and preview → publish

- **RevealJS deck outline & linting:** organize slides with `.locked`,
  `.library`, and `.discussion` blocks using
  [Working on a deck through its outline](deck-outline-workflow.md).
- **Paired scrolling reader:** give students both interactive RevealJS slides
  and a scrolling reading view from one `.qmd` using
  [Deck reader companion](deck-reader-companion.md).
- **Preview before publishing:** verify rendered chapters, decks, and stripped
  student handouts on your private preview surface before publishing artifacts
  to the student-facing course website.

---

## Reference

- [Setting up a class with Claude](claude-class-setup.md) — guided, zero-CLI
  setup for a starter course site and Fly.io Classroom backend
- [`extensions/halfass-book`](../extensions/halfass-book/README.md) — course
  book extension and partial-book stand-in renderer
- [`extensions/hw-notebook`](../extensions/hw-notebook/README.md) — pre-render
  solution stripping and standalone WebR homework notebooks
- [Classroom](classroom.md) and [Classroom backend](classroom-backend.md) —
  architecture, environment variables, and access boundaries
- [Deck outline workflow](deck-outline-workflow.md) and
  [Deck reader companion](deck-reader-companion.md) — authoring RevealJS course
  decks in `tlda`
- [Start here](start-here.md) — private Fly.io + Tailscale `tlda` server with
  Claude cloud agents
