# `halfass-book` Quarto Project Extension

A standalone Quarto project-type extension wrapping `project: type: book` for course books that mix numbered chapters, RevealJS slide decks, and homework pages in one repository — with:

1. **Canonical manifest (`halfass-manifest.json`):** emitted on full book renders (`QUARTO_PROJECT_RENDER_ALL=1` or `HALFASS_BOOK_WRITE_MANIFEST=1`), schema-compatible with `tlda-manifest.json` (`version: 1`) plus separate `chapterNumber` and `kind` (`"chapter" | "deck" | "homework" | "page"`), and clean page titles stripped of chapter-number prefixes.
2. **Partial-book / single-chapter stand-in renderer (`_extensions/halfass-book/render-subset.mjs`):** renders a single chapter (or subset of chapters) when sibling chapters declared in `_quarto.yml` are absent from the working copy, by materializing temporary metadata-only stand-ins (`title`, `number-sections`, `number-offset`, `output-file`, `ready`, and first H1 — never lesson bodies or code chunks) and removing every stand-in on exit, error, or interruption.
3. **HTML defaults:** `embed-resources: false`, `fig-format: svg`, and `html-math-method: katex`.

## Full Book Render

```sh
quarto render
```

Writes `_book/halfass-manifest.json` alongside the rendered HTML pages, decks, and homework sheets.

## Single-Chapter Render with Absent Siblings

If a sparse worktree or branch only contains `chapters/ch2-bootstrap.qmd` (plus `_quarto.yml` and `_extensions/halfass-book/`), render it with stand-ins sourced from the full repository (or a JSON plan):

```sh
node _extensions/halfass-book/render-subset.mjs \
  --project /path/to/sparse-worktree \
  --sources-dir /path/to/full-book-repo \
  chapters/ch2-bootstrap.qmd
```

Stand-in files are written with exclusive creation (`wx`), never overwrite existing files, and are removed automatically in `finally` and on `SIGINT`/`SIGTERM`/`SIGHUP`.

## Installing into Another Quarto Project

```sh
quarto add <owner>/<repo>/extensions/halfass-book
```

Then set `project: type: halfass-book` in `_quarto.yml`.
