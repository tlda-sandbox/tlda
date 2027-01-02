// The notebook's look. Colours come from the page or the app around it, so the
// same controls sit on a bare Quarto page, a course book and the canvas.

import vimLogo from './assets/vim-logo.png'
import { CROP_MODAL_STYLES } from './crop-modal.mjs'

export const NOTEBOOK_STYLES = `
.nb-page, .nb-ui {
  --nb-ink: var(--text-bright, var(--bs-body-color, #1c1d2e));
  --nb-muted: var(--text-muted, var(--bs-secondary-color, #5c6078));
  --nb-canvas: var(--tlda-canvas-background, var(--bs-body-bg, #e9eaf2));
  --nb-accent: var(--accent, #5b63e6);
  --nb-line: color-mix(in srgb, currentColor 14%, transparent);
  --nb-wash: color-mix(in srgb, currentColor 6%, transparent);
  --nb-red: var(--red, #d94343);
}
/* The reader's own background, where the page stands alone. */
.nb-plain { --tlda-canvas-background: #e9eaf2; }
.nb-plain, .nb-plain body { background: var(--tlda-canvas-background) !important; }
.nb-ui { font: 12px/1.35 system-ui, sans-serif; color: var(--nb-ink); }
.nb-page .nb-ui { font-size: .8rem; }
.nb-ui [hidden], .nb-ui[hidden], .nb-cell [hidden], .nb-empty[hidden] { display: none !important; }
.nb-gone, .nb-away { display: none !important; }
.nb-visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

.nb-button { display: inline-flex; align-items: center; justify-content: center; gap: .3rem; min-width: 26px; height: 26px; padding: 0 5px;
  border: 0; border-radius: 6px; background: transparent; color: inherit; font: inherit; opacity: .55; cursor: pointer; text-decoration: none; list-style: none; }
.nb-button::-webkit-details-marker { display: none; }
.nb-button:disabled { opacity: .22; cursor: default; }
.nb-button[aria-pressed="true"] { opacity: .85; }
.nb-button:focus-visible { opacity: 1; outline: 2px solid var(--nb-accent); outline-offset: 1px; }
@media (hover: hover) { .nb-button:not(:disabled):hover { opacity: 1; background: var(--nb-wash); } }
.nb-icon, .nb-icon svg { display: block; }
.nb-text-button { padding: 0 8px; white-space: nowrap; color: inherit; }
.nb-hand-in { opacity: .85; border: 1px solid var(--nb-line); border-radius: 999px; padding: 0 12px; margin-left: .4rem; }
/* On the canvas the strokes themselves are shown, over the room this leaves for them. */
.nb-canvas .callout-answer:not(.nb-ink-picture) .nb-image:has(> img[data-nb-image*="-drawing-"]) { display: block; height: max(1px, var(--nb-ink, 0px)); pointer-events: none; }
.nb-canvas .callout-answer:not(.nb-ink-picture) .nb-image:has(> img[data-nb-image*="-drawing-"]) > * { display: none; }
/* Handwriting is as tall as it was written. */
.nb-image > img[data-nb-image*="-drawing-"] { max-height: none !important; }
/* Ink held over an answer that it would go into. */
.nb-drop { outline: 2px solid var(--nb-accent); outline-offset: 2px; }
/* A posted homework that is done on the class server. */
.nb-place { margin: .6rem 0 1.4rem; font-size: 15px; }
.nb-place .nb-hand-in { margin: 0; height: 34px; padding: 0 16px; font-size: 15px; opacity: 1; }
.nb-place p { margin: .8rem 0 0; }
.callout-answer[hidden] { display: none !important; }
.nb-danger { color: var(--nb-red); opacity: .9; }
@media (pointer: coarse) { .nb-button { min-width: 36px; height: 36px; } .nb-icon svg { width: 18px; height: 18px; } }

/* Bar */
.nb-bar { display: flex; align-items: center; flex-wrap: wrap; gap: .1rem .6rem; min-height: 2.4em; margin: .4rem 0 1.1rem; }
.nb-bar.nb-floating-bar { position: fixed; z-index: 1004; top: calc(8px + env(safe-area-inset-top)); right: calc(12px + env(safe-area-inset-right)); max-width: calc(100vw - 24px); margin: 0; min-height: 0; padding: 3px 6px; border: 1px solid var(--nb-line); border-radius: 8px; background: color-mix(in srgb, var(--nb-canvas) 94%, transparent); backdrop-filter: blur(8px); box-shadow: 0 2px 10px rgb(0 0 0 / 10%); }
.nb-bar.nb-floating-bar > output.nb-status { flex: 0 1 auto; min-width: 0; font-size: 11px; }
/* One height, whatever it says: when the connection goes, nobody's page moves. */
.nb-status { color: var(--nb-muted); }
.nb-bar > output.nb-status { flex: 1 1 0; min-width: 10rem; line-height: 1.2; }
.nb-receipt, .nb-drawing { flex-basis: 100%; }
.nb-receipt:empty { display: none; }
@media (max-width: 600px) {
  .nb-bar { position: relative; padding-top: 2.4em; }
  .nb-bar > output.nb-status { min-width: 0; }
  .nb-bar > output.nb-failed { position: absolute; left: 0; right: 0; bottom: calc(36px + .1rem); }
  .nb-bar-tools { flex: none; }
}
.nb-working::before { content: ''; display: inline-block; width: 6px; height: 6px; margin-right: .4rem; border-radius: 50%; background: var(--nb-accent); vertical-align: 1px; }
.nb-bar-tools { display: flex; align-items: center; gap: 1px; margin-left: auto; }
.nb-menu { position: relative; margin: 0; }
.nb-menu > summary { display: flex; }
.nb-menu-items { position: absolute; z-index: 20; top: calc(100% + 4px); right: 0; display: grid; padding: 4px; }
.nb-menu-items .nb-button { justify-content: flex-start; }
.nb-menu-items, .nb-drawer, .nb-notice { border: 1px solid var(--nb-line); border-radius: 6px; background: var(--nb-canvas); color: var(--nb-ink); box-shadow: 0 2px 8px rgb(0 0 0 / 8%); }
.nb-vim-mark { width: 16px; height: 16px; background: url("${vimLogo}") center / contain no-repeat; filter: grayscale(1); }
.nb-vim-state { min-width: 1.6em; text-align: left; }

/* Hand in, away from the bar: beside the account button in the app, in the corner elsewhere. */
.nb-hand-in-corner { position: fixed; z-index: 1005; top: calc(8px + env(safe-area-inset-top)); right: calc(8px + env(safe-area-inset-right)); display: flex; align-items: center; gap: .5rem; max-width: calc(100vw - 16px); }
.classroom-notebook-overlay-host .nb-hand-in-corner { top: calc(40px + env(safe-area-inset-top)); }
.nb-hand-in-corner .nb-hand-in { flex: none; margin: 0; min-height: 30px; background: var(--nb-canvas); box-shadow: 0 2px 8px rgb(0 0 0 / 8%); opacity: 1; }
.nb-hand-in-corner .nb-receipt { flex-basis: auto; padding: 5px 10px; border-radius: 6px; background: var(--nb-canvas); box-shadow: 0 2px 8px rgb(0 0 0 / 8%); }
/* On a phone the corner is over the text, so the title starts below it. */
@media (max-width: 600px) { .nb-corner-room { padding-top: 3.2rem !important; } }
.nb-copied-from { margin: .4rem 0 0; color: var(--nb-muted); }
.nb-corrected { margin: 0 0 .6rem; }
.nb-corrected .nb-text-button { color: var(--bs-link-color, LinkText); }
.callout .nb-corrected { margin: 0 0 .4rem; color: var(--nb-muted); font-size: .8em; }
.nb-end-bar { margin: 1.2rem 0 2rem; }
@media (max-width: 600px) { .nb-hand-in-corner { display: none; } }
/* What goes in, in the place of what it is written with. */
.nb-reviewing .nb-answer .callout-body > :not(.nb-reviewed) { display: none !important; }
.nb-reviewing :is(.nb-bar-tools, .nb-transfer) { visibility: hidden; }
.nb-reviewing :is(.nb-cell-bar, .nb-over, .nb-insert, .nb-hand-in-corner) { display: none !important; }
.nb-review-bar { position: fixed; z-index: 11002; inset: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; gap: .6rem; padding: calc(6px + env(safe-area-inset-top)) calc(10px + env(safe-area-inset-right)) 6px calc(10px + env(safe-area-inset-left)); background: var(--nb-canvas); border-bottom: 1px solid var(--nb-line); pointer-events: auto; }
.nb-review-bar > .nb-button { flex: none; min-height: 36px; padding: 0 14px; font-size: 15px; }
.nb-review-bar > .nb-receipt { flex: 1; text-align: center; font-size: 14px; }
.nb-review-bar a { color: var(--nb-link, var(--nb-accent)); }
.nb-review-notes { flex-basis: 100%; font-size: 13px; line-height: 1.5; text-align: center; color: var(--nb-muted); }
.nb-review-notes > summary { padding: 2px 0 4px; cursor: pointer; }
@media (min-width: 601px) { .nb-review-notes > summary { display: none; } }
.nb-review-notes p { margin: 0; }
.nb-no-answer { margin: 0; color: var(--nb-muted); }

/* Text */
.nb-piece { position: relative; cursor: text; }
.nb-piece::before, .nb-editing::before { content: ''; position: absolute; left: -.85rem; top: .1em; bottom: .1em; width: 2px; border-radius: 1px; background: currentColor; opacity: 0; pointer-events: none; }
.nb-editing::before { background: var(--nb-accent); opacity: .8; }
@media (hover: hover) { .nb-piece:hover::before { opacity: .16; } }
ul.nb-piece::before, ol.nb-piece::before { left: -.85rem; }
table.nb-piece::before { content: none; }
.nb-editing { position: relative; }
.nb-page .cm-editor { background: transparent; color: inherit; font: inherit; }
.nb-page .cm-editor.cm-focused { outline: none; }
.nb-page .cm-scroller { font: inherit; line-height: inherit; overflow-x: visible; }
.nb-page .cm-content { padding: 0; caret-color: var(--nb-accent); box-shadow: none; }
.nb-page .cm-line { padding: 0; }
.nb-page .cm-content ::selection { background: color-mix(in srgb, var(--nb-accent) 22%, transparent); }
.nb-page .cm-cursor { border-left: 2px solid var(--nb-accent); margin-left: -1px; }
.nb-page .cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .nb-page .cm-selectionBackground { background: color-mix(in srgb, var(--nb-accent) 22%, transparent); }
.nb-caret-off :is(.cm-cursorLayer, .cm-vimCursorLayer) { opacity: 0; }
.nb-page .cm-fat-cursor { background: color-mix(in srgb, var(--nb-accent) 55%, transparent) !important; }
.nb-page .cm-panels { background: transparent; color: var(--nb-muted); border: 0; font: 12px/1.35 ui-monospace, monospace; }
.nb-page .cm-tooltip { border: 0; background: transparent; }
.nb-src-mark, .nb-src-tex { color: var(--nb-muted); }
.nb-src-tex, .nb-src-code { font-family: var(--bs-font-monospace, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: .88em; line-height: 1; }
.nb-page .nb-foot { display: flex; gap: .6rem; align-items: center; justify-content: space-between; min-width: 0; min-height: var(--nb-tall, 0px); font: inherit; color: inherit; cursor: text; }
.nb-tex-preview { flex: 1; min-width: 0; min-height: 1.9em; display: flex; align-items: center; overflow: auto hidden; }
.nb-tex-preview.nb-blank { visibility: hidden; }
.nb-tex-preview .katex-display { margin: 0; }
.nb-tex-preview > img { display: block; height: 7rem; max-width: 100%; object-fit: contain; object-position: left; border-radius: 4px; }
.nb-undo-here { position: relative; height: 0; }
.nb-undo-here > .nb-plus { position: absolute; z-index: 4; right: 0; top: calc(var(--nb-finger) / -2); width: var(--nb-finger); min-width: 0; height: var(--nb-finger); }
.nb-page .nb-foot-phone { position: relative; min-height: max(var(--nb-tall, 0px), var(--nb-finger) + 4px); }
.nb-foot > .nb-plus { order: 1; align-self: flex-start; flex: none; width: var(--nb-finger); min-width: 0; height: var(--nb-finger); margin-left: auto; box-shadow: none; }
.nb-foot > .nb-plus .nb-icon svg { width: 50%; height: 50%; margin: auto; }
.nb-foot > .nb-plus .nb-icon { width: 100%; }
.nb-tex-error { color: var(--nb-red); font-family: ui-monospace, monospace; font-size: .88em; }
.nb-image-preview { display: block; max-width: min(16rem, 75vw); max-height: 11rem; border-radius: 6px; box-shadow: 0 2px 8px rgb(0 0 0 / 18%); }
.nb-inline-r, .nb-reference { opacity: .7; }
.nb-page .katex-display { max-width: 100%; overflow: auto hidden; }
.nb-page .nb-wide { mask-image: linear-gradient(to right, transparent, #000 var(--nb-more-left), #000 calc(100% - var(--nb-more-right)), transparent); }
.nb-run { margin-bottom: 1rem; }
.nb-run > p, .nb-run > .nb-editing { margin-top: 0 !important; margin-bottom: 0 !important; }
.nb-group > :last-child, .nb-group > p:last-child { margin-bottom: 0; }
.nb-group { margin-bottom: 1rem; }
.nb-answer:has(.nb-empty:not([hidden])) { cursor: text; }
.nb-empty::before { content: 'Click to answer'; color: var(--nb-muted); opacity: .6; }
@media (pointer: coarse) { .nb-empty::before { content: 'Tap to answer'; } }
.nb-answer:has(img[data-nb-image*="-drawing-"]) .nb-empty::before { content: none; }
.nb-empty { height: 4.6rem; cursor: text; border-radius: 6px; }
.nb-empty:focus-visible { outline: 2px solid var(--nb-accent); }
.nb-insert-here { position: relative; }
.nb-insert-here::after { content: ''; position: absolute; left: 0; right: 0; bottom: -.55rem; height: 2px; border-radius: 1px; background: var(--nb-accent); opacity: .8; }

.nb-answer .nb-insert-here::after { bottom: -.2rem; }

/* Answers */
.nb-answer .callout-header { align-items: center; }
.nb-answer .callout-body { padding-left: 1.2rem; min-height: 6rem; }
.nb-answer .callout-body > :last-child { margin-bottom: .6rem; }
.nb-answer .callout-body > .nb-cell { margin-top: 1.9rem !important; }
@media (pointer: coarse) { .nb-answer .callout-body > .nb-cell { margin-top: 2.3rem !important; } }

/* Chunks: a rule above, a rule below, numbers at the left. The controls sit
   above the top rule, and only on the chunk being worked on or pointed at. */
.nb-cell { position: relative; margin: 1.7rem 0 1.1rem; }
.nb-cell-bar { position: absolute; z-index: 3; right: 0; bottom: 100%; display: flex; justify-content: flex-end; gap: 1px; height: 26px; color: var(--nb-ink); }
.nb-cell > .nb-cell-bar { top: -26px; bottom: auto; }
.nb-cell-bar > :last-child { margin-left: 14px; }
.nb-cell:not(.nb-open, .nb-current, [data-running], [data-queued]) > .nb-cell-bar { opacity: 0; pointer-events: none; }
.nb-quiet-run .nb-cell:not(.nb-open, .nb-current, [data-running], [data-queued]) > .nb-cell-bar { opacity: 1; pointer-events: none; }
.nb-quiet-run .nb-cell:not(.nb-open, .nb-current, [data-running], [data-queued]) > .nb-cell-bar > :not([aria-label="Run"]) { opacity: 0; pointer-events: none; }
.nb-quiet-run .nb-cell:not(.nb-open, .nb-current, [data-running], [data-queued]) > .nb-cell-bar > [aria-label="Run"] { opacity: .45; pointer-events: auto; }
@media (hover: hover) { .nb-cell:is(:hover, :focus-within) > .nb-cell-bar { opacity: 1 !important; pointer-events: auto !important; }
  .nb-quiet-run .nb-cell:is(:hover, :focus-within) > .nb-cell-bar > * { opacity: 1; pointer-events: auto; }
  /* The way from the code to a control runs beside it, and would hide it. */
  .nb-cell:hover > .nb-cell-bar { left: 0; } }
@media (pointer: coarse) { .nb-cell > .nb-cell-bar { top: -36px; height: 36px; } .nb-cell { margin-top: 2.1rem; } }
.nb-code { border-block: 1px solid var(--nb-line); padding: .4rem 0; font-family: var(--bs-font-monospace, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: .845em; line-height: 1.5; }
.nb-cell:not([data-locked]) .nb-code { cursor: text; }
.nb-code-open { border-block-color: color-mix(in srgb, var(--nb-accent) 60%, transparent); }
.nb-code pre { margin: 0; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; line-height: inherit; white-space: pre-wrap; overflow-wrap: anywhere; overflow: visible; }
.nb-code pre > code { display: block; padding: 0; background: transparent; color: inherit; font: inherit; line-height: inherit; white-space: inherit; }
.nb-line { display: flex; }
.nb-line-number, .nb-code .cm-lineNumbers .cm-gutterElement { flex: none; box-sizing: border-box; width: 2.9em; min-width: 2.9em; padding: 0 1.1em 0 0; text-align: right; color: var(--nb-muted); opacity: .7; user-select: none; -webkit-user-select: none; }
.nb-line-code { flex: 1; min-width: 0; }
.nb-page .nb-code .cm-gutters { background: transparent; border: 0; color: inherit; }
.nb-page .nb-code .cm-activeLineGutter { background: transparent; }
.nb-note, .nb-tok-note { flex: none; color: inherit; }
.nb-note { display: inline-grid; place-items: center; align-self: center; min-width: 1.5em; height: 1.5em; margin-left: .8em; padding: 0; border: 1px solid var(--nb-line); border-radius: 999px; background: transparent; color: inherit; font: 11px/1 system-ui, sans-serif; }
.nb-notes > li:has(> .nb-note) { list-style: none; }
button.nb-note { margin: 0 .45em 0 0; cursor: pointer; vertical-align: middle; }
.nb-note[aria-pressed="true"], .nb-line.nb-noted { background: color-mix(in srgb, var(--yellow, #c9a227) 24%, transparent); }
.nb-tok-note { float: right; padding: 0 .3em; border-radius: 3px; background: color-mix(in srgb, var(--yellow, #c9a227) 24%, transparent); }
.nb-tok-keyword { color: #6e52c8; } .nb-tok-string { color: #2b7a5f; } .nb-tok-number { color: #b04a3c; }
.nb-tok-operator { color: #8a5a9e; } .nb-tok-call { color: #2f66b8; } .nb-tok-comment { color: var(--nb-muted); font-style: italic; }
/* Where the text is only read there is nothing to add, to keep or to put somewhere, and no bar for that. */
.nb-text-locked :is(.nb-bar:not(.nb-floating-bar), .nb-result > .nb-over, .nb-cell-bar [aria-label="Split at the cursor"], .nb-cell-bar [aria-label^="Merge with"], .nb-cell-bar [aria-label="Delete chunk"]) { display: none !important; }
.nb-here { position: absolute; left: 0; bottom: 100%; padding-bottom: .15rem; font-size: 12px; line-height: 1.3; color: var(--nb-muted); }
.nb-still > .nb-code { box-sizing: border-box; height: var(--nb-code-height, auto); overflow: auto; }
.nb-still > .nb-code-open { position: relative; z-index: 5; overflow: visible; }
.nb-still > .nb-code-open > .cm-editor { min-height: 100%; background: var(--nb-canvas); }
.nb-still > .nb-output { box-sizing: border-box; height: calc(100% - var(--nb-code-height, 0px)); min-height: 6rem; overflow: auto; }
.nb-result-over > .nb-code-open { height: auto; min-height: var(--nb-code-height, 0px); background: var(--nb-canvas); }
.nb-result-over > .nb-output { position: relative; z-index: 4; height: auto; min-height: 0; padding: .6rem; background: var(--nb-canvas); border: 1px solid var(--nb-line); border-radius: 0 0 6px 6px; box-shadow: 0 2px 8px rgb(0 0 0 / 10%); }
.nb-output { padding-top: .6rem; }
.nb-output:empty { display: none; }
.nb-output > :last-child { margin-bottom: 0; }
.nb-stale > .nb-output :is(img, pre, table, .nb-output-note) { opacity: .5; }
.nb-output-note { padding-top: .5rem; color: var(--nb-muted); }
[data-queued] > .nb-cell-bar [aria-label="Waiting to run"] { opacity: .22; }
[data-running] > .nb-code { border-top-color: var(--nb-accent); }
.nb-text { margin: 0; padding: 0; border: 0; background: transparent; color: inherit; font: .845em/1.5 var(--bs-font-monospace, ui-monospace, SFMono-Regular, Menlo, monospace); white-space: pre-wrap; overflow-wrap: anywhere; }
.nb-stderr { color: var(--nb-red); }
.nb-scroll { max-height: min(24rem, 60vh); overflow: auto; }
.nb-scroll-end { display: flex; margin: .1rem auto 0; font: 12px/1.35 system-ui, sans-serif; }
.nb-result { position: relative; width: fit-content; max-width: 100%; margin-bottom: .6rem; }
.nb-result-plot img { mix-blend-mode: multiply; }
.nb-result img { display: block; max-width: 100%; height: auto; }
.nb-result-table { max-width: calc(100% - 72px); }
.nb-result-table > .nb-over { top: 0; right: auto; left: calc(100% + 6px); flex-wrap: nowrap; }
.nb-table { max-width: 100%; overflow-x: auto; }
.nb-table table { width: auto; margin: 0; font-size: .92em; }
.nb-table caption { caption-side: top; }
table.nb-piece, .nb-piece .nb-table, .nb-table.nb-piece { margin-bottom: 1rem; }
.nb-pdf { margin-bottom: 1rem; }
.nb-pdf object { display: block; width: 100%; height: 26rem; border: 1px solid var(--nb-line); border-radius: 6px; }

/* Controls laid over a picture or a table. */
.nb-over { position: absolute; z-index: 2; top: .3rem; right: .3rem; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 2px; opacity: 0; }
.nb-over .nb-button { opacity: 1; background: color-mix(in srgb, var(--nb-canvas) 88%, transparent); }
.nb-result:hover > .nb-over, .nb-result:focus-within > .nb-over, .nb-tile:hover > .nb-over, .nb-tile:focus-within > .nb-over, .nb-over:has(.nb-copied) { opacity: 1; }
.nb-words { display: none; }
@media (hover: none) { .nb-result > .nb-over { display: none; }
  :is(.nb-open, .nb-current) .nb-result > .nb-over { position: static; display: flex; justify-content: flex-start; gap: .6rem; padding-top: .3rem; }
  .nb-result > .nb-over .nb-button { padding: 0 8px; background: transparent; opacity: .75; }
  .nb-words { display: inline; } .nb-result > .nb-over .nb-button:has(.nb-words:empty) { display: none; } .nb-result-table { max-width: 100%; } }
@media (hover: none) { .nb-tile > .nb-over, .nb-open .nb-over, .nb-current .nb-over { opacity: 1; } .nb-cell:not(.nb-open, .nb-current) .nb-over { pointer-events: none; } .nb-over .nb-button { min-width: 30px; height: 30px; } }
.nb-image { position: relative; display: inline-block; max-width: 100%; }
.nb-image > img { display: block; width: 100%; }
.nb-image:not([style*="width"]) > img { width: auto; max-width: 100%; max-height: min(20rem, var(--nb-photo-height)); }
.nb-image > img { cursor: zoom-in; }
.nb-grip { position: absolute; right: 0; bottom: 0; cursor: nwse-resize; touch-action: none; background: color-mix(in srgb, var(--nb-canvas) 88%, transparent); }
@media (hover: hover) { .nb-grip { opacity: 0; } .nb-image:hover > .nb-grip, .nb-grip:focus-visible { opacity: 1; } }

/* A photo at full size. */
.nb-photo-view { position: fixed; z-index: 2100; inset: 0; background: rgb(15 23 42 / 94%); color: #f8fafc; }
.nb-photo-stage { display: grid; place-items: center; width: 100%; height: 100%; overflow: hidden; touch-action: none; cursor: grab; }
.nb-photo-stage > img { display: block; max-width: 100vw; max-height: 100dvh; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; will-change: transform; }
.nb-photo-tools { position: absolute; top: calc(8px + env(safe-area-inset-top)); right: calc(8px + env(safe-area-inset-right)); display: flex; gap: 6px; }
.nb-photo-tools .nb-button { width: 40px; height: 40px; border-radius: 50%; background: rgb(15 23 42 / 70%); opacity: 1; }

/* What the page does not show. */
.nb-hidden-row { display: none; align-items: baseline; gap: .8rem; margin: 0 0 .6rem; padding: .25rem 0; border-block: 1px dashed color-mix(in srgb, currentColor 18%, transparent); font: 12px/1.4 system-ui, sans-serif; color: var(--nb-muted); cursor: text; white-space: nowrap; overflow: hidden; }
.nb-hidden-row code { overflow: hidden; text-overflow: ellipsis; background: transparent; color: inherit; font-size: 12px; }
.nb-show-hidden .nb-hidden-row { display: flex; }
.nb-hidden-row + .nb-editing { font: .845em/1.5 var(--bs-font-monospace, ui-monospace, monospace); margin-bottom: 1rem; }

/* + and its drawer */
.nb-insert { position: fixed; z-index: 1005; right: calc(16px + env(safe-area-inset-right)); bottom: calc(16px + env(safe-area-inset-bottom) + var(--nb-keyboard, 0px)); }
.classroom-notebook-overlay-host .nb-insert { right: var(--classroom-corner-right); bottom: calc(var(--classroom-corner-bottom) + 3 * var(--classroom-corner-step)); }
.nb-plus { width: 44px; height: 44px; border: 1px solid var(--nb-line); border-radius: 50%; background: var(--nb-canvas); opacity: 1; box-shadow: 0 2px 8px rgb(0 0 0 / 10%); }
.nb-plus .nb-icon svg { width: 20px; height: 20px; }
@media (hover: hover) { .nb-plus:not(:disabled):hover { background: color-mix(in srgb, var(--nb-canvas) 92%, currentColor); } }
@media (max-width: 600px) { .nb-insert > .nb-plus { display: none; } }
.nb-plus[aria-expanded="true"] .nb-icon { transform: rotate(45deg); }
.nb-drawer { position: absolute; right: 0; bottom: calc(100% + 8px); width: max-content; max-width: min(22rem, calc(100vw - 32px)); max-height: 65vh; overflow: auto; padding: 6px; }
.nb-foot > .nb-drawer { z-index: 1005; top: calc(var(--nb-finger) + 6px); bottom: auto; max-height: var(--nb-room); font: 12px/1.35 system-ui, sans-serif; color: var(--nb-ink); cursor: default; transform: scale(var(--nb-drawer-scale)); transform-origin: top right; }
.nb-foot > .nb-drawer .nb-tray { width: min(17rem, calc(100vw - 96px)); }
.nb-foot > .nb-drawer.nb-above { top: auto; bottom: calc(100% + 6px); transform-origin: bottom right; }
.nb-insert-actions { display: flex; gap: 2px; }
.nb-insert-actions .nb-button { min-width: 40px; height: 40px; opacity: .7; }
.nb-insert-actions .nb-icon svg { width: 20px; height: 20px; }
.nb-r-logo { width: 24px; height: 20px; object-fit: contain; filter: grayscale(1); }
html[data-theme="dark"] .nb-r-logo { filter: grayscale(1) invert(1); }
.nb-tray { display: grid; grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr)); gap: 6px; width: min(20rem, calc(100vw - 48px)); padding-top: 6px; }
.nb-tile { position: relative; min-width: 0; margin: 0; }
.nb-tile-face { display: grid; place-items: center; height: 5rem; overflow: hidden; border-radius: 6px; background: var(--nb-wash); }
.nb-tile-face img { width: 100%; height: 100%; object-fit: contain; }
.nb-tile-face .nb-icon svg { width: 28px; height: 28px; opacity: .6; }
.nb-tile-table { grid-column: 1 / -1; }
.nb-tile-table .nb-tile-face { display: block; height: auto; max-height: 6rem; overflow: auto; font-size: 11px; }
.nb-tile figcaption { padding: 2px 1px 0; color: var(--nb-muted); font-size: 11px; line-height: 1.3; overflow-wrap: anywhere; }
.nb-tile figcaption small { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.nb-notices { position: fixed; z-index: 1010; left: 16px; bottom: calc(16px + env(safe-area-inset-bottom)); max-width: min(26rem, calc(100vw - 96px)); }
.nb-notice { display: flex; align-items: center; gap: .3rem; padding: 4px 4px 4px 12px; }
.nb-questions { position: sticky; z-index: 50; top: 0; display: flex; align-items: center; justify-content: space-between; min-height: 44px; margin-bottom: .6rem; background: var(--nb-canvas); }
.nb-transfer { display: flex; align-items: center; gap: .8rem; margin-bottom: .6rem; }
.nb-transfer img { width: 96px; }
@media print { .nb-ui, .nb-empty { display: none !important; } }
${CROP_MODAL_STYLES}
`
