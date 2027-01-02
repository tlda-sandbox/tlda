# A notebook from any `.qmd`

Change a document's format to `tlda-notebook-html`, render it with Quarto, and
the page becomes a notebook. It reads as the page Quarto made. Click a
paragraph, heading, list, equation or chunk and that piece alone turns into its
source, in place; leave it and it is typeset again.

```yaml
format: tlda-notebook-html
```

- **R runs in the browser**, once somebody asks. Nothing downloads before that.
  Packages a chunk names are installed when it runs.
- **Edits stay in the reader's browser** and can be downloaded as the `.qmd`, or
  as a `.zip` with its data and pictures that renders again with Quarto.
- **Reading comes first.** Dragging selects text and links go where they point.
- `+` adds an R chunk, a photo or a PDF. Plots and tables can be kept in the
  Library and used again.
- No server is needed. Any static host works, GitHub Pages included.

## Locked sections

Wrap what should not change:

```markdown
::: {.locked}
Read this, but don't edit it.
:::
```

A chunk can be locked with `#| locked: true`. To lock a whole document except
some parts, set `locked` and mark the open parts:

```yaml
tlda-notebook:
  locked: true
```

```markdown
::: {.unlocked}
Write here.
:::
```

A homework is this same notebook with everything locked except its answers
(`::: {#ans-… .callout-answer}`).

## Install

The scripts in `assets/` are built, not kept in Git. From a tlda checkout:

```sh
node packages/tlda-notebook/build.mjs
cp -R extensions/tlda-notebook/_extensions my-project/
```

Then `quarto render analysis.qmd` in your project.

## Published from GitHub, and by whoever copies it

Copy what is in `github/` to the top of the repository, hidden files included,
and set `execute: cache: true` in the notebook. Each time the notebook or its
data change on `main`, GitHub renders it and publishes the page.

- A chunk runs again when its own code, a file it names or something it uses
  from an earlier chunk has changed. Everything else keeps its saved results,
  which are in the repository, so they go along with a copy.
- When a chunk fails, nothing is published and the page stays as it was. The
  run on the Actions tab says which chunk it was.

Somebody else's own version takes four steps:

1. Press **Make a copy** on the page, then **Create fork**.
2. In the copy, open **Actions** and press **I understand my workflows, go ahead
   and enable them**.
3. Open **Settings → Pages** and choose **GitHub Actions** as the source.
4. Open the `.qmd`, press the pencil, change it and press **Commit changes**. Or
   paste in what **Download** gave you on the page.

A few minutes later it is at `https://their-name.github.io/the-repository/`.

## Code the browser cannot run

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

On the page, such a chunk keeps the output Quarto printed. Its code can still be
edited; the output then dims and says it is from before the edit. The declared
data files are available to R chunks below it.

R code can also be too much for a browser. Stop always works, and it leaves the
published output in place. If a run ends in an error, reloading the page brings
the published output back.

## Runtime & Bundle Policy

- `tlda-notebook.js` reads the page; `tlda-notebook-editor.js` loads the first time someone reaches for a piece.
- No WebAssembly, Python or Julia is bundled, here or in a downloaded `.zip`.
- **PDF.js (`6.6 MB`) is strictly opt-in** (`tlda-notebook-pdfjs-base: <url>` or `tlda-notebook: { pdfjs: true }`) and is not copied into ordinary research notebooks by default.
- **Fork-isolated browser storage:** IndexedDB and `localStorage` keys always include the normalized page pathname so sibling forks on `<user>.github.io/<repo-a>/` and `<user>.github.io/<repo-b>/` never collide.

## Develop

The source is `packages/tlda-notebook`, which Classroom's homework uses too.

```sh
node --test packages/tlda-notebook/test/*.test.mjs
node packages/tlda-notebook/test/notebook.browser.mjs --with-r
```
