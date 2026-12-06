# `hw-notebook` Quarto Extension

Standalone Quarto homework notebook extension that turns a master homework `.qmd` (containing exercises, optional starters, and solutions) into a static, browser-editable student homework handout — **with zero backend required** (works on GitHub Pages, Canvas file links, or any static host).

Students edit Markdown/LaTeX/R answers in place, run R chunks directly in the browser via WebR, crop and attach images or PDFs, keep drafts in IndexedDB, and download `.qmd` or `.zip` bundles.

## Security Model: Pre-Render Solution Stripping

Quarto Lua/Pandoc filters run **after** `knitr` / Jupyter executes code chunks. Stripping solutions in Lua alone would still execute solution-only R chunks during `quarto render` — risking leaked figures, files, or stdout.

`hw-notebook` strips solutions **before** `quarto render`:

1. `_extensions/hw-notebook/strip-solutions.mjs` strips `.callout-solution`, `.solution`, `#sol-*`, `.discussion`, `# hw-solution-only: begin/end`, and HTML authoring comments, replacing each solution with an `#ans-<exercise-id>` `.callout-answer` block seeded with any preceding `.callout-starter`.
2. `_extensions/hw-notebook/render-handout.mjs` stages **only** the stripped student `.qmd` and assets it explicitly references into a clean temporary directory, runs `quarto render --to hw-notebook-html` there, and fails closed if any solution marker appears in the student `.qmd` or rendered HTML.
3. `_extensions/hw-notebook/hw-notebook.lua` formats `.callout-exercise` blocks, embeds the stripped student `.qmd` in `<script type="application/x-quarto-qmd" data-hw-notebook-source>`, injects the standalone notebook runtime, and also drops solution divs as defense-in-depth.

## Syncing the Standalone Notebook Runtime

From the repository root, build the runtime bundle and copy it into the extension's generated `assets/` directory (which is gitignored):

```sh
npm run build
node scripts/sync-hw-notebook-extension.mjs
```

This keeps `extensions/hw-notebook` synced with `src/classroom/notebook/` without maintaining a hand-edited fork.

## Rendering a Student Handout

```sh
node _extensions/hw-notebook/render-handout.mjs homework.qmd --output-dir _output
```

Serve `_output/` over any static HTTP server (e.g., GitHub Pages or `python3 -m http.server -d _output`) and open `homework.html`.

You can also point to an externally hosted notebook script instead of bundling local assets:

```sh
node _extensions/hw-notebook/render-handout.mjs homework.qmd \
  --output-dir _output \
  --script https://example.org/assets/classroom-notebook.js \
  --pdfjs-base https://example.org/assets/pdfjs/
```

## Rendering a Downloaded Student `.zip` Locally

Each student `.zip` downloaded from a standalone `hw-notebook` page starts from the already-staged solution-free assignment asset bundle (preserving relative paths such as data/audio files and setup/knitr includes), then overlays the student's edited `.qmd` and linked uploads/crops under `photos/`.

Prerequisites to render a downloaded `.zip` locally from an empty folder:

- [Quarto](https://quarto.org/) (`>= 1.4`)
- R with the `knitr` package (for assignments with R/`{webr}` chunks)
- Unzip the downloaded `.zip` and run `quarto render <assignment>.qmd` inside the extracted folder (extension-specific master formats such as `live-html` are normalized to portable `format: html` in the student `.qmd` so no extra Quarto extensions are required locally).

## Installing into Another Quarto Project

```sh
quarto add <owner>/<repo>/extensions/hw-notebook
```
