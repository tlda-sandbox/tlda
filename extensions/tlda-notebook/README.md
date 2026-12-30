# `tlda-notebook` Quarto Extension

Standalone interactive Quarto notebook extension (`format: tlda-notebook-html`) that turns any ordinary `.qmd` document — prose, KaTeX math, normal `{r}` chunks, relative CSV/data files, and saved outputs from non-browser engines such as `{julia}` — into a static HTML page where readers can:

- read the rendered Quarto page with **zero** runtime/WASM/worker boots on load,
- edit prose, edit existing `{r}` cells, and insert & run new `{r}` cells in-browser via lazy-loaded WebR,
- save plots/tables to the browser library and export an edited `.qmd` or a portable source-and-assets `.zip` (edited `.qmd`, `photos/`, and relative data assets — drop into a forked repo alongside `_quarto.yml` and `_extensions/tlda-notebook/` to rebuild with `quarto render`),
- restore saved outputs and saved data for unsupported browser engines (`{julia}`, `{python}`, etc.) via **"Restore saved output"** with visible stale provenance when code changes — without overwriting edited source or booting any engine.

No TLDA server, daemon, or repository checkout is required.

## Clean Installation (Outside the Monorepo)

Copy `_extensions/tlda-notebook` into any fresh Quarto project directory (or install with `quarto add`):

```sh
# Option A: copy directly from a checkout into a fresh folder
mkdir -p my-notebook/_extensions
cp -R /path/to/extensions/tlda-notebook/_extensions/tlda-notebook my-notebook/_extensions/

# Option B: install from Git once published
# quarto add <owner>/<repo>/extensions/tlda-notebook
```

Then render any ordinary `.qmd` with plain `quarto render`:

```sh
cd my-notebook
quarto render analysis.qmd --to tlda-notebook-html
```

Or declare `format: tlda-notebook-html` in YAML frontmatter and run `quarto render analysis.qmd`.

Serve the rendered folder over any static HTTP server (e.g., GitHub Pages or `python3 -m http.server`) and open `analysis.html`.

## Saved Outputs for Unsupported Engines (`{julia}`, `{python}`, …)

On notebooks that include non-R cells (for example, precomputed Julia simulations whose CSV results feed downstream R figures), use a knitr-safe `{.julia}` fenced block with `#| saved-*` metadata so ordinary forks re-render with **Quarto + R only** (note that knitr's `{julia}` engine tries to load `JuliaCall` even under `#| eval: false`, whereas `{.julia}` requires zero Julia or `JuliaCall`):

```markdown
```{.julia}
#| label: sim-phase
#| saved-data:
#|   - results/summary.csv
#| saved-output: figures/sim-summary.svg
#| saved-provenance: "Julia 1.13 (precomputed)"
# Simulation source code preserved for inspection/editing
```
```

(`{julia}` blocks in Julia-rendered or `_freeze/` notebooks are also recognized automatically. If an author prefers keeping `{julia}` with `#| eval: false` in a dual `engine: julia` / `engine: knitr` document without requiring `JuliaCall`, register `knitr::knit_engines$set(julia = function(options) if (!isTRUE(options$eval)) knitr::engine_output(options, options$code, "") else stop("Julia execution is not enabled in knitr forks."))` in a setup chunk.)

In the browser:
- The Run position displays **Restore saved output** (never implying live browser execution).
- Clearing and restoring saved output initializes **0** engines or workers and re-exposes the declared `saved-data` files and provenance (`getOption("tlda.saved_outputs")`) to downstream editable WebR cells.
- Editing the `{julia}` cell (or upstream code) preserves the edited source and visibly marks the saved output as **stale**.

## Runtime & Bundle Policy

- **Zero bundled WASM, Python, or Julia** in `_extensions/tlda-notebook/assets/` or exported `.zip` archives.
- **PDF.js (`6.6 MB`) is strictly opt-in** (`tlda-notebook-pdfjs-base: <url>` or `tlda-notebook: { pdfjs: true }`) and is not copied into ordinary research notebooks by default.
- **Fork-isolated browser storage:** IndexedDB and `localStorage` keys always include the normalized page pathname so sibling forks on `<user>.github.io/<repo-a>/` and `<user>.github.io/<repo-b>/` never collide.

## Rebuilding the Prebuilt Asset Bundle (Maintainers)

From the monorepo root (run builds on QTM when working from the Mini):

```sh
node scripts/build-tlda-notebook-extension.mjs
```
