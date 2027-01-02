# Static Quarto Notebook Mixin (`notebook/1.js`)

Turn any standard Quarto `format: html` page into an interactive tlda notebook with a single `<script>` line — no Quarto extension or custom format required:

```html
<script src="https://tlda-app.github.io/notebook/1.js"></script>
```

## Optional: `keep-source: true`

> **Warning — never use `keep-source: true` on homework with solutions.**
> Quarto's `keep-source: true` embeds your complete `.qmd` source (including comments and hidden chunks) in the HTML file where anyone can read it.

For ordinary chapters, notes, and articles where sharing the source is intended, add Quarto's built-in setting:

```yaml
format:
  html:
    keep-source: true
```

| Capability | `<script src=".../notebook/1.js">` alone | With `keep-source: true` |
|---|---|---|
| Visible code chunks | Editable and runnable in-browser via WebR | Editable and runnable in-browser via WebR |
| Hidden setup chunks | Not present; error output shows a one-line `keep-source: true` hint | Run automatically before dependent chunks |
| Prose paragraphs | Read-only | Editable inline |
| Save / Download | — | Downloads updated `.qmd` |

When `keep-source: true` embeds hidden chunks or comments, `1.js` logs a one-time notice in the browser console summarizing what hidden content is present in the page source.

## Optional: Static tlda Canvas (`data-tldraw-key`)

Pass a domain-bound tldraw license key on the same `<script>` tag to lift a standalone Quarto page onto tlda's static canvas (pencil/highlighter wheel, ToC, dark mode, browser-local ink, and locked page):

```html
<script src="https://tlda-app.github.io/notebook/1.js" data-tldraw-key="..."></script>
```

Without `data-tldraw-key` — or when the key is unlicensed or the page is opened inside tlda itself — the page stays cleanly as an interactive plain Quarto notebook with zero double-wrapping or layout shift.

## Building Locally

```bash
# Build notebook/1.js and notebook/1-editor.js
node packages/tlda-notebook/build.mjs --target static dist/notebook
```
