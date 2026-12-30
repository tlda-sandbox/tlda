# `paper-export`

Standalone CLI and Node.js library for turning `.tex` manuscripts, `.pdf` documents, `.svg` figures (including `dvisvgm` pages with embedded `woff2` math fonts and transparent plots), and raster images into portable, zero-runtime-dependency **Markdown + `assets/*.png`** bundles for AI coding and research agents.

`paper-export` has **zero npm runtime dependencies** (`"dependencies": {}`) and works directly on local files without any background server or daemon.

---

## Architecture

### Two-Stage TeX Pipeline

1. **Stage 1 — Flattened TeX Intermediate (`flattenTex` / `--stage1-only`)**
   - Inlines nested `\input`, `\include`, and `.bbl` bibliography files read-only via `latexpand --keep-comments` (falling back to a built-in pure-JS expander when `latexpand` is unavailable), **never modifying authored files**.
   - Expands safe zero-optional-argument author macros (`\newcommand`, `\renewcommand`, and `\DeclareMathOperator(*)` $\to \operatorname(*)$) in the document body via CTAN `de-macro` (`python3 -W ignore <de-macro>`, falling back cleanly to a built-in balanced-group expander if `de-macro` is absent or exits non-zero), while preserving standard LaTeX math commands (`\frac`, `\sum`, `\mathbb`, `\mathcal`, `\operatorname`, environments) and guarding against `\let`-coupled aliases, empty-body macros, optional-default arguments, and LaTeX layout hooks.
   - Emits:
     - `flattened.tex` — single self-contained, readable, compilable TeX file;
     - `macros.tex` — verbatim original author macro definitions with `file:line` provenance and expansion disposition;
     - `source-map.json` — 1-based line-level map back to original `{ file, line }` coordinates.

2. **Stage 2 — Portable Agent Bundle (`exportTexBundle`)**
   - Projects Stage 1 into `export.md` + relative `assets/*.png` in exact reading order.
   - Uses Markdown strictly as a readable container: **exact LaTeX inline (`$...$`) and display (`$$...$$`, `align`, `equation`, etc.) math is preserved verbatim without lossy math-to-Markdown rewriting**.
   - Materializes `\includegraphics` figures (`.pdf`, `.svg`, `.png`, `.jpg`, honoring `\graphicspath`) into `assets/*.png` on a `#ffffff` ground.
   - Preserves unsupported visual/tabular constructs (`tikzpicture`, `algorithm`, `tabular`) as exact verbatim LaTeX blocks with `file:line` provenance comments, paired with a cropped region `.png` preview when local `pdflatex` + `pdftocairo` are installed.
   - Optional `--include-source` copies untouched canonical source files under `source/` so offline or web-based agents can edit canonical files and return diffs; optional `--archive <file.zip>` packages the bundle into a standard `.zip` archive using `node:zlib`.

### PDF, SVG, and Raster Preview Bundles

- **PDF (`exportPdfBundle`):** Rasterizes selected 1-based page ranges (`--pages 1-3,5`) via `pdftocairo -png` with optional `--crop x,y,w,h` and `--scale-to <px>`, paired with bounded per-page `pdftotext` extraction and explicit page-count / pixel-dimension bounds.
- **SVG & Raster (`exportImageBundle`, `rasterizeSvgToPng`):** Defaults to an opaque `#ffffff` background so transparent dark-ink plots and `dvisvgm` `woff2` `@font-face` SVGs remain legible across light and dark viewers without mutating the original `.svg`. For `dvisvgm --font-format=woff2` math pages, `outlineEmbeddedWoff2Text` converts embedded `woff2` `@font-face` glyph runs into exact vector `<path>` outlines when optional `fontkit` (or a `customSvgRasterizer` browser hook) is present—refusing rather than silently substituting tofu/fallback glyphs when neither is installed.
- **On-Demand Content-Hash TTL Cache (`createRasterCache`):** Caches rendered PNGs by `(contentSha256, options)` with automatic TTL expiry (`--ttl-ms`).

---

## System Prerequisites

- **Node.js** `>= 20`
- **Recommended CLI tools** (detected automatically from `PATH`, `/opt/homebrew/bin`, `/Library/TeX/texbin`, `/usr/local/bin`, `/usr/bin`):
  - TeX flattening: `latexpand` and `de-macro` + `python3` (included in TeX Live / MacTeX; built-in pure-JS fallbacks are used automatically if absent)
  - PDF rendering & text: Poppler (`pdfinfo`, `pdftocairo`, `pdftotext` — `brew install poppler` on macOS or `apt-get install poppler-utils` on Debian/Ubuntu)
  - SVG rasterization: `resvg`, `rsvg-convert`, macOS `/usr/bin/sips`, or ImageMagick `magick`

---

## Installation & CLI Usage

```bash
# Run directly from a checkout:
node ./bin/paper-export.mjs /path/to/paper/main.tex --out ./paper-bundle

# Or link globally:
npm link
paper-export /path/to/paper/main.tex --out ./paper-bundle --include-source --archive ./paper-bundle.zip
```

### Common Commands

```bash
# Stage 1 only (flattened.tex + macros.tex + source-map.json):
paper-export /path/to/paper/main.tex --stage1-only --out ./flat-out

# Full portable TeX bundle + .zip archive for an offline/cloud agent:
paper-export /path/to/paper/main.tex --out ./bundle --include-source --archive ./bundle.zip

# PDF pages 1-3 + page 7 with bounded extracted text:
paper-export /path/to/slides-or-paper.pdf --pages 1-3,7 --dpi 150 --out ./pdf-preview

# Standalone SVG plot on white background:
paper-export /path/to/figure.svg --background "#ffffff" --out ./fig-preview
```

---

## Library API

```js
import {
  exportArtifact,
  flattenTex,
  exportTexBundle,
  exportPdfBundle,
  rasterizeSvgToPng,
} from 'paper-export';

// Stage 1 only
const stage1 = flattenTex('/path/to/paper/main.tex', { outDir: '/tmp/stage1' });

// Full TeX, PDF, or SVG bundle
const bundle = exportArtifact('/path/to/paper/main.tex', {
  outDir: '/tmp/paper-bundle',
  includeSource: true,
  archivePath: '/tmp/paper-bundle.zip',
});
```

## Running Tests

```bash
npm test
```
