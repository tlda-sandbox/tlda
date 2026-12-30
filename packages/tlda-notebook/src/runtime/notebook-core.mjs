import { Annotation, Compartment, StateEffect, StateField, Transaction } from '@codemirror/state'
import { drawSelection, EditorView, keymap, showTooltip } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { defaultHighlightStyle, ensureSyntaxTree, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { vim } from '@replit/codemirror-vim'
import MarkdownIt from 'markdown-it'
import { renderMarkdownMathWith } from './markdown-math.mjs'
import vimLogo from './assets/vim-logo.png'
import { mountClassroomInlineQmdEditor, mountClassroomInsertPanel } from './inline-qmd-editor.mjs'
import { classroomImageAttributes, classroomImageCssWidth } from '../core/image-width.mjs'
import { classroomAttachmentLinked, classroomLinkedAttachmentMessage } from '../core/library-links.mjs'
import { openNotebookRunCache } from './notebook-save.mjs'
import { createNotebookR } from './notebook-r.mjs'
import { CLASSROOM_TABLE_LIMIT } from '../core/result-table.mjs'
import {
  classroomRAnnotationMarkdown,
  classroomRPresentation,
  classroomRPreview,
  connectClassroomRNotes,
} from './r-presentation.mjs'
import {
  classroomImageMarkdown,
  classroomPdfMarkdown,
  fingerprintChunkSource,
  readNotebookDocumentChunks,
  stripClassroomAnswerPlaceholders,
} from '../core/qmd-chunks.mjs'
import { evaluateSavedOutputProvenance } from '../core/standalone-notebook.mjs'
import { formatCropProvenance } from '../core/crop.mjs'
import { CROP_MODAL_STYLES, openClassroomCropModal } from './crop-modal.mjs'

function findGoverningExercise(template, questionId, root = document) {
  const exact = root.getElementById ? root.getElementById(questionId) : root.querySelector(`#${CSS.escape(questionId)}`)
  if (exact && exact !== template) return exact
  let cursor = template.previousElementSibling
  while (cursor) {
    if (cursor.classList.contains('callout-answer')) break
    if (cursor.classList.contains('callout-exercise')) return cursor
    cursor = cursor.previousElementSibling
  }
  return null
}

/**
 * Discover all `[id^="ans-"].callout-answer` regions in a rendered Quarto
 * homework page together with their governing exercise elements.
 */
export function discoverHomeworkQuestions(root = document) {
  return [...root.querySelectorAll('[id^="ans-"].callout-answer')]
    .map(template => {
      const id = template.id.slice(4)
      const question = findGoverningExercise(template, id, root)
      return { id, scope: 'answers-only', question, template }
    })
    .filter(({ id }) => Boolean(id))
}

function findDocumentContainer(root = document) {
  return root.querySelector('main#quarto-document-content')
    || root.querySelector('main.content')
    || root.querySelector('main')
    || root.querySelector('#quarto-content')
    || root.body
}

/**
 * Discover editable notebook regions for either Classroom homework pages
 * (`answers-only`: `[id^="ans-"].callout-answer`) or ordinary Quarto documents
 * (`document`: full document body with prose, math, R cells, and saved-output cells).
 */
export function discoverNotebookSections(root = document, { editableScope = 'auto' } = {}) {
  const homework = discoverHomeworkQuestions(root)
  if (editableScope === 'answers-only') return homework
  if (editableScope === 'auto' && homework.length) return homework
  const container = findDocumentContainer(root)
  if (!container) return []
  return [{
    id: 'document',
    scope: 'document',
    question: null,
    template: container,
    container,
  }]
}

function element(tag, text, properties = {}) {
  const node = Object.assign(document.createElement(tag), properties)
  if (text) node.textContent = text
  return node
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function waveformFile(waveform, sampleRate) {
  const dataSize = waveform.length * 2
  const bytes = new ArrayBuffer(44 + dataSize)
  const view = new DataView(bytes)
  const writeTag = (offset, tag) => {
    for (let index = 0; index < tag.length; index++) view.setUint8(offset + index, tag.charCodeAt(index))
  }
  writeTag(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeTag(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeTag(36, 'data')
  view.setUint32(40, dataSize, true)
  waveform.forEach((sample, index) => {
    const value = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)))
    view.setInt16(44 + index * 2, value, true)
  })
  return new Blob([bytes], { type: 'audio/wav' })
}

const styledDocuments = new WeakSet()

function mirrorBootstrapIcons(targetDoc) {
  if (targetDoc === document) return
  for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
    const href = link.href
    if (!href || !/bootstrap-icons/i.test(href)) continue
    const already = [...targetDoc.querySelectorAll('link[rel="stylesheet"]')].some(existing => existing.href === href)
    if (!already) {
      const copy = targetDoc.createElement('link')
      copy.rel = 'stylesheet'
      copy.href = href
      targetDoc.head.append(copy)
    }
  }
}

function resolveNotebookOverlayHost() {
  try {
    if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
      const host = window.parent.document?.getElementById('classroom-notebook-overlay-host')
      if (host) return host
    }
  } catch { /* cross-origin parent: fall back to own document.body */ }
  return document.body
}

function resolveAssetUrl(url) {
  if (!url || /^(?:data:|blob:|https?:|\/)/i.test(url)) return url
  try { return new URL(url, document.baseURI).href } catch { return url }
}

/**
 * Relative image paths (such as published `photos/*` or `figures/*` in a
 * republished fork whose IndexedDB library is empty) are rendered safely
 * against `document.baseURI` instead of collapsing to plain alt text.
 */
function isSafeRelativePreviewImage(path) {
  const clean = String(path || '').trim().split(/[?#]/, 1)[0]
  if (!clean || clean.startsWith('/') || clean.includes('..') || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(clean)) {
    return false
  }
  return /\.(?:png|jpe?g|webp|svg|gif|heic|heif)$/i.test(clean)
}

function sanitizeSavedHtmlFragment(html) {
  const template = document.createElement('template')
  template.innerHTML = String(html || '')
  for (const bad of template.content.querySelectorAll('script, iframe, object, embed, link[rel="import"]')) {
    bad.remove()
  }
  for (const el of template.content.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      if (/^on/i.test(attr.name) || (/^(?:href|src|xlink:href)$/i.test(attr.name) && /^\s*javascript:/i.test(attr.value))) {
        el.removeAttribute(attr.name)
      }
    }
  }
  return template.content
}

function capturePublishedDomCellOutputs(container) {
  const map = new Map()
  if (!container?.querySelectorAll) return map
  const cells = [...container.querySelectorAll('.cell')]
  cells.forEach((cell, idx) => {
    const rawId = (cell.id || '').replace(/^cell-/, '').trim()
    const codeEl = cell.querySelector('pre.sourceCode')
    const classes = codeEl ? [...codeEl.classList] : []
    const langClass = classes.find(cls => cls !== 'sourceCode' && cls !== 'numberSource' && cls !== 'code-with-copy') || ''
    const outputs = [...cell.querySelectorAll(':scope > .cell-output, :scope > .cell-output-display, :scope > .cell-output-stdout, :scope > .cell-output-stderr')]
    if (!outputs.length) return
    const html = outputs.map(node => node.outerHTML).join('\n')
    const entry = {
      id: rawId || `chunk-${idx}`,
      domIndex: idx,
      engine: langClass.toLowerCase(),
      sourceText: cell.querySelector('pre.sourceCode code')?.textContent || '',
      outputHtml: html,
      cellEl: cell,
    }
    if (rawId) map.set(rawId, entry)
    map.set(`chunk-${idx}`, entry)
  })
  return map
}

function ensureNotebookStyles(targetDoc = document) {
  if (!targetDoc?.head) return
  mirrorBootstrapIcons(targetDoc)
  if (styledDocuments.has(targetDoc)) return
  styledDocuments.add(targetDoc)
  const style = targetDoc.createElement('style')
  style.textContent = `
    [data-classroom-nb-question][hidden] { display: none !important; }
    .classroom-nb-draft { position: relative; padding-block: .65rem 1rem; display: grid; grid-template-columns: minmax(0, 1fr); gap: .65rem; min-inline-size: 0; max-inline-size: 100%; }
    .classroom-nb-answer-editor { border: 1px solid var(--bs-border-color, #999); border-radius: .35rem; min-inline-size: 0; max-inline-size: 100%; overflow: hidden; }
    .classroom-nb-answer-editor:focus-within { border-color: var(--bs-primary, #355b86); }
    .classroom-nb-answer-preview { border: 1px solid var(--bs-border-color, #999); border-radius: .35rem;
      min-block-size: 9rem; padding: .65rem; overflow-wrap: anywhere; min-inline-size: 0; max-inline-size: 100%; overflow-x: auto; }
    .classroom-nb-answer-preview .katex-display { overflow: auto hidden; }
    .callout-header:has(> .classroom-nb-answer-buttons) { align-items: center; }
    .classroom-nb-answer-buttons { display: flex; flex: none; align-items: center; gap: .35rem; margin-inline-start: auto; }
    .classroom-nb-answer-buttons .classroom-nb-quiet-control { border-color: transparent; color: var(--bs-secondary-color, #526578);
      background: transparent; }
    .classroom-nb-answer-buttons .classroom-nb-quiet-control:hover,
    .classroom-nb-answer-buttons .classroom-nb-quiet-control:focus-visible {
      border-color: var(--bs-border-color, #aaa); background: var(--bs-tertiary-bg, #f5f6f7); color: var(--bs-body-color, #18253d); }
    .classroom-nb-vim-toggle { display: inline-flex; align-items: center; gap: .35rem; min-block-size: 36px;
      transition-property: color, border-color, box-shadow; }
    .classroom-nb-answer-buttons .classroom-nb-vim-toggle:is(:hover, :focus, :active) { background: transparent; }
    .classroom-nb-vim-toggle img { inline-size: 20px; block-size: 20px; filter: grayscale(1); }
    .classroom-nb-vim-toggle[aria-pressed="false"] img { opacity: .7; }
    .classroom-nb-draft-photo { display: block; max-inline-size: 100%; max-block-size: 18rem; object-fit: contain; }
    .classroom-nb-draft-photo[hidden] { display: none; }
    .classroom-nb-preview-image { display: block; inline-size: fit-content; max-inline-size: 100%; }
    .classroom-nb-preview-image .classroom-nb-draft-photo { inline-size: 100%; }
    .classroom-nb-image-size { position: absolute; z-index: 1; inset-block-start: 2.5rem; inset-inline-start: 0;
      padding: .55rem; border: 1px solid var(--bs-border-color, #aaa); border-radius: .35rem;
      background: var(--bs-body-bg, white); color: var(--bs-body-color, #18253d); }
    .classroom-nb-image-size:not([hidden]) { display: grid; gap: .3rem; inline-size: 12rem; max-inline-size: 65vw; }
    .classroom-nb-image-tooltip { display: block; max-inline-size: min(16rem, 75vw); max-block-size: 11rem;
      object-fit: contain; background: var(--bs-body-bg, white); }
    .classroom-nb-photo-tray { display: flex; flex-wrap: wrap; gap: .75rem; }
    .classroom-nb-photo-tray figure { inline-size: 9rem; margin: 0; }
    .classroom-nb-photo-tray img { inline-size: 100%; block-size: 6rem; object-fit: contain;
      background: var(--bs-secondary-bg, #eee); border-radius: .25rem; }
    .classroom-nb-photo-tray figcaption { display: flex; justify-content: space-between; align-items: center; gap: .3rem; padding-block: .25rem; font-size: .82rem; overflow-wrap: anywhere; }
    .classroom-nb-pdf-thumb { display: grid; place-items: center; inline-size: 100%; block-size: 5rem;
      background: var(--bs-secondary-bg, #eee); border-radius: .25rem; font-size: 1.75rem; color: var(--bs-secondary-color, #526578); }
    .classroom-nb-pdf-preview-card { border: 1px solid var(--bs-border-color, #ccc); border-radius: .35rem; padding: .5rem; margin-block: .5rem; display: grid; gap: .4rem; }
    .classroom-nb-pdf-preview-frame { inline-size: 100%; block-size: 26rem; border: 0; border-radius: .25rem; }
    .classroom-nb-media-tile { position: relative; min-inline-size: 0; }
    .classroom-nb-media-actions { position: absolute; z-index: 1; inset-block-start: .25rem; inset-inline-end: .25rem;
      display: flex; flex-wrap: wrap; justify-content: flex-end; max-inline-size: calc(100% - .5rem);
      gap: .2rem; opacity: 0; pointer-events: none; }
    .classroom-nb-media-tile:hover > .classroom-nb-media-actions,
    .classroom-nb-media-tile:focus-within > .classroom-nb-media-actions,
    .classroom-nb-media-actions:has(.classroom-nb-copy-feedback) { opacity: 1; pointer-events: auto; }
    .classroom-nb-media-actions button { min-inline-size: 2rem; min-block-size: 2rem; padding: .2rem;
      background: var(--bs-body-bg, white); color: var(--bs-body-color, #18253d); }
    .classroom-nb-media-actions .classroom-nb-copy-success { color: var(--bs-success-text-emphasis, #146340); }
    .classroom-nb-media-actions .classroom-nb-copy-error { color: var(--bs-danger-text-emphasis, #a72a38); }
    .code-copy-button-tooltip { display: none !important; }
    @media (hover: none) { .classroom-nb-media-actions { opacity: 1; pointer-events: auto; } }
    .classroom-nb-plot-output, .classroom-nb-result-table { inline-size: fit-content; max-inline-size: 100%; }
    .classroom-nb-draft .cm-focused .cm-cursorLayer:not(.cm-vimCursorLayer) .cm-cursor {
      border-left: 2px solid var(--bs-body-color, #18253d); }
    .classroom-nb-inline-r-chunk .cm-focused > .cm-scroller:not(.cm-vimMode) > .cm-cursorLayer:not(.cm-vimCursorLayer) {
      display: block; }
    .classroom-nb-table { max-inline-size: 100%; overflow-x: auto; }
    .classroom-nb-table table { border-collapse: collapse; border-block: 2px solid var(--bs-border-color, #999); }
    .classroom-nb-table th, .classroom-nb-table td { padding: .28rem .6rem; border-block-end: 1px solid var(--bs-border-color, #ddd); }
    .classroom-nb-table th { background: var(--bs-secondary-bg, #eee); }
    .classroom-nb-photo-tray .classroom-nb-table-tile { min-inline-size: 0; grid-column: 1 / -1; }
    .classroom-nb-table-tile > .classroom-nb-media-tile { inline-size: fit-content; max-inline-size: 100%; }
    .classroom-nb-table-tile .classroom-nb-table { max-block-size: 6rem; overflow: auto; font-size: .8rem; }
    .classroom-nb-table-tile table { min-inline-size: 6.65rem; }
    .classroom-nb-native-hidden[hidden] { display: none !important; }
    .classroom-nb-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; margin-block: .5rem; font-size: .9rem; }
    .tlda-nb-doc-toolbar { padding: .5rem .75rem; border: 1px solid var(--bs-border-color, #dee2e6); border-radius: .45rem;
      background: var(--bs-tertiary-bg, #f8f9fa); margin-block: .5rem 1rem; }
    .classroom-nb-toolbar-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: .4rem; margin-inline-start: auto; }
    .classroom-nb-worker-status { font-size: .82rem; color: var(--bs-secondary-color, #58636c); }
    .classroom-nb-worker-status[hidden] { display: none; }
    .classroom-nb-inline-r-chunk { display: grid; grid-template-columns: minmax(0, 1fr); min-inline-size: 0; max-inline-size: 100%; gap: .15rem; margin-block: .65rem; }
    .tlda-nb-setup-fold { margin-block: .35rem; padding: .3rem .55rem; border: 1px dashed var(--bs-border-color, #ced4da); border-radius: .3rem; background: var(--bs-tertiary-bg, #f8f9fa); font-size: .82rem; color: var(--bs-secondary-color, #58636c); }
    .tlda-nb-setup-fold > summary { cursor: pointer; user-select: none; }
    .tlda-nb-setup-fold > pre { margin: .4rem 0 0; padding: .4rem .5rem; overflow-x: auto; background: var(--bs-body-bg, #fff); border-radius: .25rem; font-size: .78rem; color: var(--bs-body-color, #212529); }
    .classroom-nb-inline-r-content { min-inline-size: 0; border-block: 1px solid var(--bs-border-color, #dfe2e6); padding-block: .3rem; }
    .classroom-nb-inline-r-actions { display: flex; align-items: center; justify-content: flex-end; gap: .25rem; flex-wrap: wrap; }
    .classroom-nb-inline-r-actions > button { border-color: transparent; padding-block: .1rem; }
    .classroom-nb-inline-r-actions > button[hidden] { display: none !important; }
    .classroom-nb-inline-r-actions > button[aria-busy="true"] { opacity: .45; }
    .classroom-nb-run-above-btn { font-size: .78rem; color: var(--bs-secondary-color, #526578); }
    .classroom-nb-inline-r-actions > button:hover, .classroom-nb-inline-r-actions > button:focus-visible {
      border-color: var(--bs-border-color, #aaa); background: var(--bs-tertiary-bg, #f5f6f7); color: var(--bs-body-color, #18253d); }
    .classroom-nb-unsupported-actions .classroom-nb-restore-saved-btn { border-color: var(--bs-border-color, #adb5bd); }
    .classroom-nb-engine-badge { margin-inline-end: auto; font-size: .78rem; padding: .1rem .45rem; border-radius: .3rem;
      background: var(--bs-secondary-bg, #eef1f4); color: var(--bs-secondary-color, #495057); }
    .classroom-nb-inline-unsupported-chunk[data-saved-output-state="stale"] .classroom-nb-engine-badge {
      background: var(--bs-warning-bg-subtle, #fff3cd); color: var(--bs-warning-text-emphasis, #664d03); }
    .tlda-nb-saved-banner { font-size: .82rem; padding: .35rem .6rem; margin-block: .25rem .45rem; border-radius: .3rem;
      border: 1px solid var(--bs-border-color, #dee2e6); background: var(--bs-tertiary-bg, #f8f9fa); color: var(--bs-secondary-color, #495057); }
    .tlda-nb-saved-banner[data-stale="true"] {
      border-color: var(--bs-warning-border-subtle, #ffe69c);
      background: var(--bs-warning-bg-subtle, #fff3cd);
      color: var(--bs-warning-text-emphasis, #664d03);
      font-weight: 500;
    }
    .tlda-nb-saved-data-list { margin-top: .25rem; font-size: .78rem; opacity: .9; }
    .tlda-nb-saved-cleared { font-size: .82rem; color: var(--bs-secondary-color, #58636c); font-style: italic; padding: .35rem .5rem; }
    .tlda-nb-reading-cell-bar { display: flex; align-items: center; gap: .4rem; flex-wrap: wrap; margin-block: .25rem; font-size: .82rem; }
    .classroom-nb-inline-r-chunk .cm-editor { background: transparent; color: inherit; min-inline-size: 0; max-inline-size: 100%; }
    .classroom-nb-inline-r-chunk .cm-gutters { background: var(--bs-body-bg, #ffffff); color: var(--bs-secondary-color, #526578); border-right: 1px solid var(--bs-border-color, #eef1f4); padding-inline-end: .35rem; z-index: 2; }
    .classroom-nb-inline-r-chunk .cm-content { padding-inline-start: .4rem; }
    .classroom-nb-r-output { max-block-size: min(24rem, 50vh); overflow: auto; padding: .15rem .35rem .55rem; }
    .tlda-nb-preview-callout { margin-block: .75rem; padding: .55rem .8rem; border: 1px solid var(--bs-border-color, #dee2e6);
      border-inline-start: 4px solid var(--bs-primary, #355b86); border-radius: .35rem; background: var(--bs-tertiary-bg, #f8f9fa); }
    .tlda-nb-preview-callout > summary { cursor: pointer; font-weight: 600; list-style: disclosure-closed inside; }
    .tlda-nb-preview-callout[open] > summary { list-style: disclosure-open inside; margin-block-end: .45rem; }
    .tlda-nb-preview-callout-title { font-weight: 600; margin-block-end: .35rem; }
    .classroom-nb-r-output-panel:has(.classroom-nb-r-output-content:empty), .classroom-nb-r-more-output[hidden] { display: none; }
    .classroom-nb-r-more-output { display: flex; align-items: center; gap: .35rem; margin: .25rem auto 0;
      color: var(--bs-secondary-color, #526578); border-color: transparent; }
    .classroom-nb-answer-feedback { position: fixed; z-index: 110; inset-inline-start: 1rem;
      inset-block-end: max(1rem, env(safe-area-inset-bottom)); display: grid; gap: .4rem;
      max-inline-size: min(calc(100vw - 5.25rem), 26rem); }
    .classroom-nb-answer-feedback .visually-hidden { position: absolute !important; width: 1px !important; height: 1px !important;
      padding: 0 !important; margin: -1px !important; overflow: hidden !important; clip: rect(0, 0, 0, 0) !important;
      white-space: nowrap !important; border: 0 !important; }
    .classroom-nb-answer-feedback-item:not(.visually-hidden) { padding: .55rem .7rem; background: var(--bs-body-bg, white);
      color: var(--bs-body-color, #18253d); border: 1px solid var(--bs-border-color, #aaa); border-radius: .4rem;
      box-shadow: 0 .15rem .6rem #0002; }
    .classroom-nb-answer-feedback-item output { display: block; }
    .classroom-nb-answer-feedback-item button:not([hidden]) { margin: .35rem .35rem 0 0; cursor: pointer; border-radius: .3rem;
      border: 1px solid var(--bs-border-color, #aaa); background: transparent; color: inherit; padding: .2rem .5rem; font: inherit; }
    .classroom-nb-insert-panel { position: fixed; inset-inline-end: max(1rem, env(safe-area-inset-right));
      inset-block-end: max(1rem, env(safe-area-inset-bottom)); z-index: 105; }
    .classroom-nb-insert-panel > summary { display: grid; place-items: center; inline-size: 2.8rem; block-size: 2.8rem;
      border: 1px solid var(--bs-border-color, #aaa); border-radius: 50%; cursor: pointer; list-style: none;
      background: var(--bs-body-bg, white); color: inherit; font-size: 1.65rem; line-height: 1;
      box-shadow: 0 .15rem .6rem #0002; }
    .classroom-nb-insert-panel > summary::-webkit-details-marker { display: none; }
    .classroom-nb-insert-panel > summary:hover, .classroom-nb-insert-panel[open] > summary {
      background: var(--bs-secondary-bg, #eee); }
    .classroom-nb-insert-drawer { position: absolute; inset-inline-end: 0; inset-block-end: calc(100% + .4rem);
      inline-size: min(15rem, calc(100vw - 2rem)); padding: .55rem; border: 1px solid var(--bs-border-color, #aaa);
      border-radius: .5rem; background: var(--bs-body-bg, white);
      box-shadow: 0 .15rem .6rem #0001; max-block-size: 65vh; overflow: auto; }
    .classroom-nb-insert-actions { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
    .classroom-nb-insert-panel button { cursor: pointer; border-radius: .35rem; }
    .classroom-nb-r-insert-logo { inline-size: 1.5rem; block-size: 1.25rem; object-fit: contain; filter: grayscale(1); opacity: .8; }
    .classroom-nb-insert-drawer .classroom-nb-photo-tray:empty { display: none; }
    .classroom-nb-insert-drawer .classroom-nb-photo-tray:not(:empty) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .4rem; }
    .classroom-nb-insert-drawer .classroom-nb-photo-tray figure { inline-size: auto; }
    .classroom-nb-insert-drawer .classroom-nb-photo-tray img { block-size: 4.5rem; }
    .classroom-nb-insert-drawer .classroom-nb-photo-tray figcaption { flex-wrap: wrap; }
    @media (min-width: 900px) {
      .classroom-nb-insert-drawer { inline-size: min(22rem, calc(100vw - 2rem)); padding: .75rem; }
      .classroom-nb-insert-drawer .classroom-nb-photo-tray:not(:empty) { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: .55rem; }
      .classroom-nb-insert-drawer .classroom-nb-photo-tray img { block-size: 5.6rem; }
    }
    .classroom-nb-r-source .tok-keyword, .classroom-nb-r-preview .tok-keyword { color: #463a99; font-weight: 650; }
    .classroom-nb-r-source .tok-string, .classroom-nb-r-preview .tok-string { color: #186049; }
    .classroom-nb-r-source .tok-number, .classroom-nb-r-source .tok-atom,
    .classroom-nb-r-preview .tok-number, .classroom-nb-r-preview .tok-atom { color: #a33231; }
    .classroom-nb-r-source .tok-operator, .classroom-nb-r-preview .tok-operator { color: #704886; }
    .classroom-nb-r-source .tok-comment, .classroom-nb-r-preview .tok-comment { color: #526578; font-style: italic; }
    .classroom-nb-r-source .classroom-nb-r-call, .classroom-nb-r-preview .classroom-nb-r-call { color: #174ca1; }
    .classroom-nb-r-source .classroom-nb-r-note-comment { float: inline-end; margin-inline-start: 1em;
      background: var(--bs-warning-bg-subtle, #fef3cc); font-style: normal; }
    .classroom-nb-r-preview { min-inline-size: 0; max-inline-size: 100%; overflow-x: auto; border-block: 1px solid var(--bs-border-color, #dfe2e6); margin-block: .8rem; }
    .classroom-nb-r-preview pre { margin: 0; padding: .45rem 0; overflow-x: auto; }
    .classroom-nb-r-preview-output { border-block-start: 1px solid var(--bs-border-color, #dfe2e6); padding: .4rem .65rem; }
    .classroom-nb-r-preview-line { display: flex; min-inline-size: max-content; padding-inline-end: .8rem; }
    .classroom-nb-r-preview-source { flex: 1; }
    .classroom-nb-r-preview-number { display: inline-block; min-inline-size: 2.7em; padding-inline: .4em .75em;
      color: var(--bs-secondary-color, #58636c); text-align: end; user-select: none; flex: none; }
    .classroom-nb-r-note-marker { display: inline-grid; place-items: center; min-inline-size: 1.45em;
      border: 1px solid var(--bs-border-color, #aaa); border-radius: 999px; font-size: .8em; line-height: 1.35;
      background: var(--bs-secondary-bg, #eceff1); color: inherit; vertical-align: middle; }
    .classroom-nb-r-preview-notes li:has(button)::marker { content: ''; }
    .classroom-nb-r-preview-notes button { margin-inline-end: .45em; }
    .classroom-nb-r-note-marker[aria-pressed="true"], .classroom-nb-r-preview-selected { background: var(--bs-warning-bg-subtle, #fef3cc); }
    .classroom-nb-draft label { display: block; }
    .classroom-nb-photo-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
    .classroom-nb-photo-action { display: inline-grid; place-items: center; min-inline-size: 44px; min-block-size: 44px;
      padding: 0; border: 1px solid transparent; background: transparent; color: inherit; font-size: 1.2rem; }
    .classroom-nb-photo-action:hover, .classroom-nb-photo-action:focus-visible {
      background: var(--bs-secondary-bg, #eee); border-color: var(--bs-border-color, #aaa); }
    .classroom-nb-navigation { position: sticky; top: var(--quarto-header-height, 0); z-index: 100; margin-block: .75rem; padding: .65rem;
      display: flex; align-items: center; gap: .6rem; background: var(--bs-body-bg, white); border-bottom: 1px solid currentColor; }
    .classroom-nb-qr { inline-size: 132px; max-inline-size: 100%; display: block; }
    .classroom-nb-transfer { display: flex; align-items: center; gap: .75rem; margin-block: .75rem; flex-wrap: wrap; }
    .classroom-nb-audio-result audio { max-inline-size: 100%; }
    .classroom-nb-crop-badge {
      font-size: .74rem;
      line-height: 1.25;
      color: var(--bs-secondary-color, #58636c);
      background: var(--bs-secondary-bg, #f1f3f5);
      border: 1px solid var(--bs-border-color, #dee2e6);
      border-radius: .25rem;
      padding: .08rem .35rem;
      margin-top: .18rem;
      display: inline-block;
      max-inline-size: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    ${CROP_MODAL_STYLES}
  `
  targetDoc.head.append(style)
}

/**
 * Create a zero-engine saved-output controller for unsupported cells (`{julia}`, `{python}`, etc.).
 * Restoring saved output never boots WebR or any worker; it renders the saved
 * output with fresh/stale provenance and exposes active saved data files to
 * downstream WebR cells when R eventually runs.
 */
function createSavedOutputController({ publishedDomOutputs, getEmbeddedSavedOutputs, publishedQmd }) {
  const records = new Map()
  const cellState = new Map()

  function seedFromPublished(qmdText, embeddedMap) {
    const chunks = qmdText ? readNotebookDocumentChunks(qmdText) : []
    let acc = ''
    for (const chunk of chunks) {
      const upstreamHash = fingerprintChunkSource(acc)
      acc += `\n[${chunk.id}:${chunk.engine || 'r'}]\n${chunk.source || ''}`
      if (chunk.runnableInBrowser) continue
      const fromEmbedded = embeddedMap?.[chunk.id] || embeddedMap?.[`chunk-${chunk.execIndex}`] || null
      const fromDom = publishedDomOutputs.get(chunk.id) || publishedDomOutputs.get(`chunk-${chunk.execIndex}`) || null
      const dataFiles = [
        ...new Set([
          ...(Array.isArray(fromEmbedded?.dataFiles) ? fromEmbedded.dataFiles : []),
          ...(Array.isArray(chunk.savedData) ? chunk.savedData : []),
        ].filter(Boolean)),
      ]
      const outputHtml = fromEmbedded?.outputHtml || fromDom?.outputHtml || ''
      const outputImage = fromEmbedded?.outputImage || (chunk.savedOutput && /\.(?:svg|png|jpe?g|webp)$/i.test(chunk.savedOutput) ? chunk.savedOutput : '')
      const outputText = fromEmbedded?.outputText || (chunk.savedOutput && !outputImage ? chunk.savedOutput : '')
      const provenance = fromEmbedded?.provenance || chunk.savedProvenance || `Published build (${chunk.engine})`
      const hasSaved = Boolean(outputHtml || outputImage || outputText || dataFiles.length)
      if (!hasSaved) continue
      const record = {
        id: chunk.id,
        engine: chunk.engine,
        savedSource: fromEmbedded?.source ?? chunk.source,
        savedUpstreamHash: fromEmbedded?.upstreamHash || upstreamHash,
        provenance,
        dataFiles,
        outputHtml,
        outputImage,
        outputText,
      }
      records.set(chunk.id, record)
      if (!cellState.has(chunk.id)) {
        cellState.set(chunk.id, { visible: true, restored: true, stale: false, provenance: record.provenance, dataFiles: record.dataFiles, engine: record.engine })
      }
    }
    // Also register any explicitly declared embedded saved outputs whose ID wasn't matched above.
    for (const [id, entry] of Object.entries(embeddedMap || {})) {
      if (records.has(id) || !entry || typeof entry !== 'object') continue
      const dataFiles = Array.isArray(entry.dataFiles) ? entry.dataFiles.filter(Boolean) : []
      const hasSaved = Boolean(entry.outputHtml || entry.outputImage || entry.outputText || dataFiles.length)
      if (!hasSaved) continue
      const record = {
        id,
        engine: entry.engine || 'julia',
        savedSource: entry.source || '',
        savedUpstreamHash: entry.upstreamHash || '',
        provenance: entry.provenance || `Published build (${entry.engine || 'julia'})`,
        dataFiles,
        outputHtml: entry.outputHtml || '',
        outputImage: entry.outputImage || '',
        outputText: entry.outputText || '',
      }
      records.set(id, record)
      if (!cellState.has(id)) {
        cellState.set(id, { visible: true, restored: true, stale: false, provenance: record.provenance, dataFiles: record.dataFiles, engine: record.engine })
      }
    }
  }

  seedFromPublished(publishedQmd || '', getEmbeddedSavedOutputs?.() || {})

  function renderCell({ id, engine, currentSource, upstreamHash = '', output, action = 'sync' }) {
    const record = records.get(id)
    if (!record) {
      output.replaceChildren()
      return { hasSaved: false, visible: false, stale: false, status: 'unavailable' }
    }
    const existing = cellState.get(id) || { visible: true, restored: true }
    let visible = existing.visible
    let restored = existing.restored
    if (action === 'clear') {
      visible = false
      restored = false
    } else if (action === 'restore') {
      visible = true
      restored = true
    }

    const evalInfo = evaluateSavedOutputProvenance({
      savedSource: record.savedSource,
      currentSource,
      savedUpstreamHash: record.savedUpstreamHash,
      currentUpstreamHash: upstreamHash,
      provenance: record.provenance,
      engine: engine || record.engine,
      dataFiles: record.dataFiles,
    })

    const status = !visible ? 'cleared' : evalInfo.stale ? 'stale' : 'fresh'
    cellState.set(id, {
      visible,
      restored,
      stale: evalInfo.stale,
      status,
      engine: evalInfo.engine,
      provenance: evalInfo.provenance,
      dataFiles: record.dataFiles,
    })

    output.replaceChildren()
    if (!visible) {
      const note = element('div', `Saved output cleared — click Restore saved output to reload saved output and data (browser cannot execute ${evalInfo.engine}).`, {
        className: 'tlda-nb-saved-cleared',
      })
      note.dataset.savedOutputStatus = 'cleared'
      output.append(note)
      return { hasSaved: true, visible: false, stale: evalInfo.stale, status }
    }

    const banner = element('div', evalInfo.summary, { className: 'tlda-nb-saved-banner' })
    banner.dataset.stale = String(evalInfo.stale)
    banner.dataset.savedOutputStatus = status
    if (record.dataFiles.length) {
      const dataNote = element('div', `${evalInfo.stale ? 'Restored saved data available to R (stale)' : 'Saved data available to R'}: ${record.dataFiles.join(', ')}`, {
        className: 'tlda-nb-saved-data-list',
      })
      banner.append(dataNote)
    }
    output.append(banner)

    if (record.outputHtml) {
      const body = element('div', '', { className: 'tlda-nb-saved-output-body' })
      body.append(sanitizeSavedHtmlFragment(record.outputHtml))
      output.append(body)
    } else if (record.outputImage) {
      const wrap = element('div', '', { className: 'classroom-nb-plot-output tlda-nb-saved-output-body' })
      wrap.append(element('img', '', { src: resolveAssetUrl(record.outputImage), alt: `Saved ${evalInfo.engine} output`, className: 'img-fluid' }))
      output.append(wrap)
    } else if (record.outputText) {
      output.append(element('pre', record.outputText, { className: 'tlda-nb-saved-output-body' }))
    }

    return { hasSaved: true, visible: true, stale: evalInfo.stale, status }
  }

  function getSavedDataState() {
    const files = []
    const provenance = {}
    for (const [id, st] of cellState.entries()) {
      provenance[id] = {
        engine: st.engine,
        status: st.status || (st.restored ? (st.stale ? 'stale' : 'fresh') : 'cleared'),
        stale: Boolean(st.stale),
        restored: Boolean(st.restored),
        provenance: st.provenance || '',
        dataFiles: Array.isArray(st.dataFiles) ? [...st.dataFiles] : [],
      }
      if (st.restored && Array.isArray(st.dataFiles)) {
        for (const f of st.dataFiles) {
          if (f && !files.includes(f)) files.push(f)
        }
      }
    }
    return { files, provenance }
  }

  return {
    records,
    seedFromPublished,
    renderCell,
    getSavedDataState,
  }
}

/**
 * Pure standalone notebook runtime with zero backend assumptions.
 *
 * Supports both:
 * - `editableScope: 'answers-only'` (Classroom/Homework `[id^="ans-"].callout-answer`)
 * - `editableScope: 'document'` (ordinary standalone `.qmd` documents without homework wrappers)
 */
export function mountNotebook({
  adapter,
  editableScope = 'auto',
  questions = null,
  sections = null,
  phone = new URL(location.href).searchParams.has('phone')
    || Boolean(typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches),
  pdfjsBase = '',
  katexMacros = null,
  overlayHost = resolveNotebookOverlayHost(),
} = {}) {
  const resolvedSections = sections || questions || discoverNotebookSections(document, { editableScope })
  if (!adapter || !resolvedSections.length) return null
  const isDocumentScope = resolvedSections.length === 1 && resolvedSections[0].scope === 'document'
  const effectiveScope = isDocumentScope ? 'document' : 'answers-only'
  const hostEl = overlayHost || document.body
  const hostDoc = hostEl.ownerDocument || document
  ensureNotebookStyles(document)
  if (hostDoc !== document) ensureNotebookStyles(hostDoc)

  const firstAnchor = resolvedSections[0].question || resolvedSections[0].template
  const fromServer = Annotation.define()
  const markdownPreview = new MarkdownIt({ html: false })
  markdownPreview.inline.ruler.before('text', 'classroom_image_width', (state, silent) => {
    if (silent || state.pending || state.src[state.pos] !== '{') return false
    const image = state.tokens.at(-1)
    const src = image?.attrGet('src')
    if (image?.type !== 'image' || (!state.env.photos?.has(src) && !isSafeRelativePreviewImage(src))) return false
    const attributes = classroomImageAttributes(state.src.slice(state.pos, state.posMax))
    const width = classroomImageCssWidth(attributes?.width?.value)
    if (!width) return false
    image.attrSet('style', `width:${width}`)
    state.pos += attributes.text.length
    return true
  })
  markdownPreview.renderer.rules.table_open = () => '<div class="classroom-nb-table"><table>\n'
  markdownPreview.renderer.rules.table_close = () => '</table></div>\n'
  const renderFence = markdownPreview.renderer.rules.fence
  markdownPreview.renderer.rules.fence = (tokens, index, options, env, renderer) => {
    const token = tokens[index]
    const trimmed = token.info.trim()
    const isR = /^\{?(?:r|webr)(?:[\s,}]|$)/.test(trimmed)
    const isOtherExec = !isR && /^\{\.?[A-Za-z][A-Za-z0-9_-]*(?:[\s,}].*)?\}$/.test(trimmed)
    let fallbackLabel = null
    if (isR || isOtherExec) {
      const nextIdx = env.__tldaExecChunkIdx || 0
      env.__tldaExecChunkIdx = nextIdx + 1
      fallbackLabel = `chunk-${nextIdx}`
    }
    if (/^\s*#\|\s*include:\s*false\b/im.test(token.content)) return ''
    if (/^\s*#\|\s*echo:\s*false\b/im.test(token.content)) {
      const label = /^\s*#\|\s*label:\s*([A-Za-z0-9_-]+)\s*$/m.exec(token.content)?.[1] || fallbackLabel
      return label ? `<div data-chunk-output="${markdownPreview.utils.escapeHtml(label)}"></div>\n` : ''
    }
    if (isR) return classroomRPreview(token, markdownPreview.utils.escapeHtml, fallbackLabel)
    if (isOtherExec) {
      const label = /^\s*#\|\s*label:\s*([A-Za-z0-9_-]+)\s*$/m.exec(token.content)?.[1]
        || /(?:^|[\s{])#(?:cell-)?([A-Za-z0-9_-]+)(?=[\s.}])/.exec(trimmed)?.[1]
        || fallbackLabel
      const body = token.content.replace(/^(?:\s*#\|[^\n]*\n)+/, '').replace(/^\n|\n$/g, '')
      const escaped = markdownPreview.utils.escapeHtml(body)
      return `<div class="classroom-nb-r-preview"${label ? ` data-chunk-output="${label}"` : ''}><pre><code>${escaped}</code></pre></div>\n`
    }
    return renderFence(tokens, index, options, env, renderer)
  }
  const renderImage = markdownPreview.renderer.rules.image
  markdownPreview.renderer.rules.image = (tokens, index, options, env, renderer) => {
    const image = tokens[index]
    const path = image.attrGet('src')
    let url = env.photos?.get(path)
    if (!url && isSafeRelativePreviewImage(path)) {
      url = resolveAssetUrl(path)
    }
    if (!url) return markdownPreview.utils.escapeHtml(image.content)
    image.attrSet('src', url)
    image.attrSet('class', 'classroom-nb-draft-photo')
    image.attrSet('data-classroom-image', path)
    return renderImage(tokens, index, options, env, renderer)
  }

  const vimControls = []
  let useVim = false
  try { useVim = localStorage.getItem('tlda-classroom-notebook-vim') === 'true' } catch {
    // Restricted browsers can still use the in-memory Vim setting.
  }

  const proseTheme = EditorView.theme({
    '&': { minHeight: isDocumentScope ? '18rem' : '9rem' },
    '.cm-scroller': { fontFamily: 'inherit' },
    '.cm-content': { padding: '.65rem', lineHeight: '1.5' },
    '&.cm-focused': { outline: 'none' },
  })
  const showImageTooltip = StateEffect.define()
  const imageTooltip = StateField.define({
    create: () => null,
    update(tooltip, transaction) {
      const effect = transaction.effects.find(effect => effect.is(showImageTooltip))
      return effect ? effect.value : transaction.docChanged ? null : tooltip
    },
    provide: field => showTooltip.from(field),
  })

  function mediaAction(title, label, icon, action) {
    const button = element('button', '', { type: 'button', className: 'btn btn-sm btn-outline-secondary', title })
    button.append(element('span', '', { className: `bi bi-${icon}` }))
    button.setAttribute('aria-label', label)
    button.addEventListener('click', action)
    return button
  }

  function setMediaActions(tile, ...buttons) {
    tile.classList.add('classroom-nb-media-tile')
    const actions = element('div', '', { className: 'classroom-nb-media-actions' })
    actions.append(...buttons)
    tile.append(actions)
  }

  function addSaveToLibrary(tile, save) {
    const button = mediaAction('Save to library', 'Save to library', 'bookmark-plus', async () => {
      button.disabled = true
      try { await save() }
      finally { button.disabled = false }
    })
    setMediaActions(tile, button)
  }

  function vimButton() {
    const button = element('button', '', {
      type: 'button',
      className: 'btn btn-sm btn-outline-secondary classroom-nb-quiet-control classroom-nb-vim-toggle',
      title: isDocumentScope ? 'Vim mode for notebook editors' : 'Vim mode for all answers',
    })
    button.setAttribute('aria-label', 'Vim mode')
    const state = element('span')
    button.append(element('img', '', { src: vimLogo, alt: '' }), state)
    const update = enabled => {
      button.setAttribute('aria-pressed', String(enabled))
      state.textContent = enabled ? 'On' : 'Off'
    }
    update(useVim)
    vimControls.push(update)
    button.addEventListener('click', () => {
      useVim = !useVim
      try { localStorage.setItem('tlda-classroom-notebook-vim', String(useVim)) } catch {
        // The setting still applies for the rest of this tab's session.
      }
      for (const notify of vimControls) notify(useVim)
    })
    return button
  }

  function replaceEditorText(view, value) {
    if (view.state.doc.toString() === value) return
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      annotations: [fromServer.of(true), Transaction.addToHistory.of(false)],
    })
  }

  const publishedDomOutputs = isDocumentScope
    ? capturePublishedDomCellOutputs(resolvedSections[0].container)
    : new Map()

  const answerControls = new Map()
  const itemLibraries = new Map()
  const setupByQuestion = new Map()
  const inlineEditors = new Map()
  const audioPlayers = new Map()
  const insertMenu = mountClassroomInsertPanel(hostEl)
  let navigationQuestion
  let draftMetadata = {}
  let tableLibraryAvailable = adapter.capabilities?.tableLibrary !== false
  let libraryRemovalAvailable = adapter.capabilities?.libraryRemoval !== false
  let initialLibrary
  let savedOutputController = null

  async function pageReferencedResources() {
    const found = new Set(draftMetadata.resources || [])
    for (const node of document.querySelectorAll('audio[src], source[src], a[href]')) {
      const ref = (node.getAttribute('src') || node.getAttribute('href') || '').split('?')[0].split('#')[0].trim()
      if (!ref || /^(?:https?:|data:|blob:|mailto:|\/)/i.test(ref) || ref.includes('..')) continue
      if (/\.(?:wav|csv|tsv|rds|rdata|json)$/i.test(ref)) found.add(ref)
    }
    const handout = await draftMetadata.handoutData?.() || []
    for (const { path } of handout) found.delete(path)
    return [...found, ...handout]
  }

  const workerStatus = element('span', '', { className: 'classroom-nb-worker-status', hidden: true })

  function updateWorkerStatus(info) {
    if (!info || info.workers === 0) {
      workerStatus.hidden = true
      workerStatus.textContent = ''
      return
    }
    workerStatus.hidden = false
    if (info.phase === 'starting') {
      workerStatus.textContent = `Starting ${info.workers} R workers…`
    } else if (info.busy > 0) {
      workerStatus.textContent = `Running on ${info.workers} R workers…`
    } else {
      workerStatus.textContent = `${info.workers} R workers ready`
    }
  }

  const engine = createNotebookR(setupByQuestion, {
    showTables: true,
    isPhone: phone,
    getPreamble: () => draftMetadata.setupChunks || [],
    getSharedImage: () => draftMetadata.sharedImage,
    standalone: adapter.name === 'local-standalone',
    getResources: pageReferencedResources,
    getSavedDataState: () => savedOutputController?.getSavedDataState?.() || { files: [], provenance: {} },
    onWorkerChange: updateWorkerStatus,
  })

  const libraryStatus = element('div', '', { className: 'visually-hidden' })
  libraryStatus.setAttribute('role', 'status')
  const answerFeedback = element('div', '', { className: 'classroom-nb-answer-feedback' })
  document.body.append(libraryStatus)
  hostEl.append(answerFeedback)
  if (hostEl !== document.body && typeof window !== 'undefined') {
    const cleanupOverlay = () => {
      insertMenu.destroy()
      answerFeedback.remove()
    }
    window.addEventListener('pagehide', cleanupOverlay, { once: true })
  }

  function copyMediaAction(title, label, markdownText, confirmation) {
    let timer
    const button = mediaAction(title, label, 'copy', async () => {
      let copied = false
      libraryStatus.textContent = ''
      try {
        await navigator.clipboard.writeText(markdownText)
        copied = true
      } catch { /* The icon and accessible status report clipboard failure. */ }
      clearTimeout(timer)
      const icon = button.firstElementChild
      icon.className = copied ? 'bi bi-check-lg' : 'bi bi-exclamation-circle'
      libraryStatus.textContent = copied ? confirmation : 'The browser could not copy the Markdown.'
      button.classList.remove('classroom-nb-copy-success', 'classroom-nb-copy-error')
      button.classList.add('classroom-nb-copy-feedback', copied ? 'classroom-nb-copy-success' : 'classroom-nb-copy-error')
      timer = setTimeout(() => {
        icon.className = 'bi bi-copy'
        button.classList.remove('classroom-nb-copy-feedback', 'classroom-nb-copy-success', 'classroom-nb-copy-error')
      }, 1800)
    })
    return button
  }

  function playQuestionAudio(questionId, templateBody, sampleRate, waveform) {
    let slot = audioPlayers.get(questionId)
    if (!slot) {
      const player = element('audio', '', { controls: true, preload: 'metadata' })
      player.setAttribute('aria-label', 'Transformed result')
      const wrap = element('div', '', { className: 'classroom-nb-audio-result' })
      wrap.append(player)
      templateBody.append(wrap)
      slot = { player, url: null }
      audioPlayers.set(questionId, slot)
    }
    if (slot.url) URL.revokeObjectURL(slot.url)
    slot.url = URL.createObjectURL(waveformFile(waveform, sampleRate))
    slot.player.src = slot.url
  }

  let inlineRunning = false
  let inlineBatchCancelled = false
  const toolbar = element('section', '', {
    className: isDocumentScope ? 'classroom-nb-toolbar tlda-nb-doc-toolbar' : 'classroom-nb-toolbar',
  })
  const status = element('output')
  status.setAttribute('aria-live', 'polite')
  const retry = element('button', 'Retry save', { type: 'button', className: 'btn btn-sm btn-outline-secondary', hidden: true })
  toolbar.append(status, retry, workerStatus)

  const toolbarActions = element('div', '', { className: 'classroom-nb-toolbar-actions' })
  const submitLinkInfo = adapter.getSubmitLink?.()
  if (submitLinkInfo?.href) {
    toolbarActions.append(element('a', submitLinkInfo.label || 'Submission & hand-in', {
      href: submitLinkInfo.href,
      className: 'btn btn-sm btn-outline-secondary',
    }))
  }
  const downloadButtons = []
  if (typeof adapter.downloadQmd === 'function') {
    const dlQmd = element('button', 'Download .qmd', { type: 'button', className: 'btn btn-sm btn-outline-secondary' })
    dlQmd.addEventListener('click', () => {
      void inlineDraft.then(draft => adapter.downloadQmd(draft.document))
    })
    downloadButtons.push(dlQmd)
  }
  if (typeof adapter.downloadZip === 'function') {
    const dlZip = element('button', 'Download .zip', {
      type: 'button',
      className: 'btn btn-sm btn-outline-secondary',
      title: 'Download edited .qmd and any photos/results — drop into a repo with _extensions/tlda-notebook/ (or run quarto render --to html)',
    })
    dlZip.addEventListener('click', () => {
      void inlineDraft.then(async draft => {
        await adapter.downloadZip(draft.document)
        status.value = 'Downloaded .zip (edited .qmd and assets — drop into a repo with _extensions/tlda-notebook/ or run quarto render --to html).'
      }).catch(error => {
        status.value = `Download failed. ${error.message}`
      })
    })
    downloadButtons.push(dlZip)
  }
  toolbarActions.append(...downloadButtons)
  if (toolbarActions.childNodes.length || isDocumentScope) toolbar.append(toolbarActions)

  if (isDocumentScope) {
    firstAnchor.prepend(toolbar)
  } else {
    firstAnchor.before(toolbar)
  }

  const inlineRuns = openNotebookRunCache(adapter.cacheKey || location.pathname)
  const inlineDraft = adapter.openDraft((message, canRetry) => {
    status.value = message
    retry.hidden = !canRetry
  }, { prepare: isDocumentScope ? doc => doc : stripClassroomAnswerPlaceholders })
  void inlineDraft.then(draft => {
    draftMetadata = draft.metadata || {}
    if (isDocumentScope) {
      savedOutputController = createSavedOutputController({
        publishedDomOutputs,
        getEmbeddedSavedOutputs: () => draftMetadata.savedOutputs || {},
        publishedQmd: draft.publishedDocument || draft.document,
      })
    }
  }).catch(() => {
    /* draft open errors are surfaced per-section on editor mount */
  })
  retry.addEventListener('click', () => void inlineDraft.then(draft => draft.save()))

  function makeCodeEditor(parent, source, onChange, onRun, { engine: cellEngine = 'r' } = {}) {
    const inputMode = new Compartment()
    const isR = cellEngine === 'r' || cellEngine === 'webr'
    const view = new EditorView({
      parent,
      doc: source,
      extensions: [
        inputMode.of(useVim ? vim() : []),
        drawSelection(),
        history(),
        keymap.of([{ key: 'Mod-Enter', run: () => { onRun(); return true } }, ...defaultKeymap, ...historyKeymap]),
        ...(isR ? classroomRPresentation : [syntaxHighlighting(defaultHighlightStyle)]),
        EditorView.editorAttributes.of({ class: isR ? 'classroom-nb-r-source' : 'classroom-nb-code-source' }),
        EditorView.contentAttributes.of({ 'aria-label': isR ? 'R code' : `${cellEngine} code` }),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !update.transactions.every(transaction => transaction.annotation(fromServer))) {
            onChange(update.state.doc.toString())
          }
        }),
      ],
    })
    const setMode = enabled => view.dispatch({ effects: inputMode.reconfigure(enabled ? vim() : []) })
    vimControls.push(setMode)
    return {
      get state() { return view.state },
      source: () => view.state.doc.toString(),
      focus: () => view.focus(),
      replace: value => replaceEditorText(view, value),
      destroy() {
        vimControls.splice(vimControls.indexOf(setMode), 1)
        view.destroy()
      },
    }
  }

  function renderInlineResults(questionId, output, results) {
    output.replaceChildren()
    for (const result of results) {
      const table = result.data?.['text/markdown']
      if (table) {
        const display = element('div', '', { className: 'classroom-nb-result-table' })
        display.innerHTML = markdownPreview.render(table)
        if (tableLibraryAvailable) addSaveToLibrary(display, () => itemLibraries.get(questionId).addTable(table))
        output.append(display)
        continue
      }
      const svg = result.data?.['image/svg+xml']
      if (svg) {
        const src = `data:image/svg+xml;base64,${utf8ToBase64(svg)}`
        const display = element('div', '', { className: 'classroom-nb-plot-output' })
        display.append(element('img', '', { src, alt: 'R plot', className: 'img-fluid' }))
        addSaveToLibrary(display, async () => {
          const library = itemLibraries.get(questionId)
          try { await library.addDataUrl(src, 'plot') }
          catch (error) { library.error(error.message) }
        })
        output.append(display)
        continue
      }
      const png = result.data?.['image/png']
      if (!png) {
        if (result.text) output.append(element('pre', result.text))
        continue
      }
      const src = `data:image/png;base64,${png}`
      const display = element('div', '', { className: 'classroom-nb-plot-output' })
      display.append(element('img', '', { src, alt: 'R plot', className: 'img-fluid' }))
      addSaveToLibrary(display, async () => {
        const library = itemLibraries.get(questionId)
        try { await library.addDataUrl(src, 'plot') }
        catch (error) { library.error(error.message) }
      })
      output.append(display)
    }
  }

  async function executeSingleInlineChunk({ question, id, source, output, button, runAbove, stop, split, remove, merges, markRan, templateBody, expectsAudio }) {
    markRan?.()
    if (button) {
      button.disabled = true
      button.setAttribute('aria-busy', 'true')
      button.setAttribute('aria-label', 'Running')
    }
    if (runAbove) runAbove.disabled = true
    if (stop && engine.canInterrupt()) {
      stop.hidden = false
      stop.disabled = false
    }
    if (split) split.disabled = true
    if (remove) remove.disabled = true
    for (const merge of merges || []) merge.disabled = true
    output.replaceChildren()
    let results
    let threw = false
    const audioHandler = expectsAudio || /\bplayback\b/.test(source)
      ? (sampleRate, samples) => playQuestionAudio(question, templateBody, sampleRate, samples)
      : null
    try {
      results = await engine.run(question, source, audioHandler)
    } catch (error) {
      threw = true
      results = [{ text: error.message }]
    }
    try {
      renderInlineResults(question, output, results)
      await inlineRuns(question, id, { source, results })
    } catch (error) {
      itemLibraries.get(question)?.error(`This browser could not save the R output for reload: ${error.message}`)
    } finally {
      if (button) {
        button.removeAttribute('aria-busy')
        button.setAttribute('aria-label', 'Run')
        button.disabled = false
      }
      if (runAbove) runAbove.disabled = false
      if (stop) {
        stop.hidden = true
        stop.disabled = false
      }
      if (split) split.disabled = false
      if (remove) remove.disabled = false
      for (const merge of merges || []) merge.disabled = false
    }
    const hasFatalError = threw || results.some(item => item.name === 'stderr' && /^Error(?:\s+in\b|:)/m.test(item.text || ''))
    return !hasFatalError
  }

  async function runInline({ question, id, source, output, button, runAbove, stop, split, remove, merges, refreshPreview, templateBody, expectsAudio }) {
    if (inlineRunning) return
    inlineRunning = true
    inlineBatchCancelled = false
    try {
      await executeSingleInlineChunk({ question, id, source, output, button, runAbove, stop, split, remove, merges, templateBody, expectsAudio })
    } finally {
      inlineRunning = false
      refreshPreview()
    }
  }

  async function runInlineSequence({ question, chunks, triggerButton = null, refreshPreview, templateBody, expectsAudio }) {
    if (inlineRunning || !chunks?.length) return
    inlineRunning = true
    inlineBatchCancelled = false
    if (triggerButton) {
      triggerButton.disabled = true
      triggerButton.setAttribute('aria-busy', 'true')
    }
    try {
      for (const item of chunks) {
        if (inlineBatchCancelled) break
        const ok = await executeSingleInlineChunk({
          question,
          ...item,
          templateBody,
          expectsAudio,
        })
        if (!ok || inlineBatchCancelled) break
      }
    } finally {
      if (triggerButton) {
        triggerButton.removeAttribute('aria-busy')
        triggerButton.disabled = false
      }
      inlineRunning = false
      refreshPreview()
    }
  }

  function preprocessQuartoPreviewDivs(text, calloutTokens) {
    const lines = String(text || '').split(/\r?\n/)
    const out = []
    let inFence = false
    let fenceMarker = ''
    const stack = []
    for (const line of lines) {
      const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
      if (fenceMatch) {
        if (!inFence) {
          inFence = true
          fenceMarker = fenceMatch[1][0]
        } else if (fenceMatch[1][0] === fenceMarker && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
          inFence = false
          fenceMarker = ''
        }
        out.push(line)
        continue
      }
      if (inFence) {
        out.push(line)
        continue
      }
      const openCallout = /^\s*:{3,}\s*\{([^}]*\.callout-[a-z-]+[^}]*)\}\s*$/i.exec(line)
      if (openCallout) {
        const attrs = openCallout[1]
        const title = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs)
        const collapse = /\bcollapse\s*=\s*(?:"true"|'true'|true)\b/i.test(attrs)
        const kind = /\.callout-([a-z-]+)/i.exec(attrs)?.[1] || 'note'
        const idx = calloutTokens.length
        const openToken = `TLDA_CALLOUT_OPEN_${idx}_END`
        const closeToken = `TLDA_CALLOUT_CLOSE_${idx}_END`
        calloutTokens.push({ openToken, closeToken, title: title?.[1] ?? title?.[2] ?? kind, collapse, kind })
        stack.push(closeToken)
        out.push('', openToken, '')
        continue
      }
      if (stack.length > 0 && /^\s*:{3,}\s*$/.test(line)) {
        const closeToken = stack.pop()
        out.push('', closeToken, '')
        continue
      }
      // Strip Quarto heading attribute blocks like `## Heading {#one-visit .unnumbered}` in Preview only.
      const headingCleaned = line.replace(/^(\s*#{1,6}\s+.+?)\s+\{(?:#[A-Za-z0-9_:-]+|\.[A-Za-z0-9_-]+)[^}]*\}\s*$/, '$1')
      out.push(headingCleaned)
    }
    return out.join('\n')
  }

  function renderPreviewWithPdfs(source, photos) {
    const pdfMap = new Map(photos.filter(item => item.kind === 'pdf' && !item.removed).map(item => [item.path, item]))
    const tokens = []
    const calloutTokens = []
    const withCallouts = preprocessQuartoPreviewDivs(source, calloutTokens)
    const scrubbed = withCallouts.replace(
      /<embed\b[^>]*?\bsrc\s*=\s*(["'])(photos\/[A-Za-z0-9_-]+\.pdf)\1[^>]*>/gi,
      (match, _quote, path) => {
        const pdf = pdfMap.get(path)
        if (!pdf) return match
        const token = `TLDA_PDF_EMBED_${tokens.length}_END`
        tokens.push({ token, pdf })
        return `\n\n${token}\n\n`
      },
    )
    const renderer = {
      render: text => markdownPreview.render(classroomRAnnotationMarkdown(text, markdownPreview), {
        photos: new Map(photos.filter(photo => photo.kind !== 'pdf').map(photo => [photo.path, photo.url])),
        __tldaExecChunkIdx: 0,
      }),
    }
    const activeMacros = typeof katexMacros === 'function' ? katexMacros() : katexMacros
    let html = renderMarkdownMathWith(scrubbed, true, renderer, { macros: activeMacros })
    for (const c of calloutTokens) {
      const safeTitle = markdownPreview.utils.escapeHtml(c.title)
      const safeKind = markdownPreview.utils.escapeHtml(c.kind)
      const openHtml = c.collapse
        ? `<details class="tlda-nb-preview-callout tlda-nb-preview-callout-${safeKind}"><summary>${safeTitle}</summary>`
        : `<div class="tlda-nb-preview-callout tlda-nb-preview-callout-${safeKind}"><div class="tlda-nb-preview-callout-title">${safeTitle}</div>`
      const closeHtml = c.collapse ? '</details>' : '</div>'
      html = html.replace(new RegExp(`<p>${c.openToken}</p>|${c.openToken}`, 'g'), openHtml)
      html = html.replace(new RegExp(`<p>${c.closeToken}</p>|${c.closeToken}`, 'g'), closeHtml)
    }
    for (const { token, pdf } of tokens) {
      const safeName = markdownPreview.utils.escapeHtml(pdf.name)
      const safeUrl = markdownPreview.utils.escapeHtml(pdf.url)
      const card = `<div class="classroom-nb-pdf-preview-card" data-classroom-pdf="${markdownPreview.utils.escapeHtml(pdf.path)}">`
        + `<object data="${safeUrl}" type="application/pdf" class="classroom-nb-pdf-preview-frame">`
        + `<p><a href="${safeUrl}" target="_blank" rel="noopener">${safeName}</a></p></object>`
        + `<div><a href="${safeUrl}" target="_blank" rel="noopener">Open ${safeName}</a></div></div>`
      html = html.replace(new RegExp(`<p>${token}</p>|${token}`, 'g'), card)
    }
    return html
  }

  for (const section of resolvedSections) {
    const { id: questionId, question, template } = section
    const docMode = section.scope === 'document'
    let templateBody
    let publishedWrapper = null

    if (docMode) {
      // Preserve Quarto's published rendered HTML in a toggleable reading container
      // so initial reads render authentically with zero layout jank or engine boot.
      publishedWrapper = element('div', '', { className: 'tlda-nb-published-view' })
      for (const child of [...template.childNodes]) {
        if (child === toolbar) continue
        publishedWrapper.append(child)
      }
      templateBody = element('div', '', { className: 'tlda-nb-document-editor-shell', hidden: true })
      template.append(publishedWrapper, templateBody)
    } else {
      if (question) question.dataset.classroomNbQuestion = ''
      template.dataset.classroomNbQuestion = ''
      templateBody = template.querySelector('.callout-body') || template
      const title = template.querySelector('.callout-title-container')
      if (title) title.textContent = 'Answer'
      template.removeAttribute('title')

      const cellContainer = question || template
      const cells = new Set([...cellContainer.querySelectorAll('.exercise-cell[id^="webr-"], script[type^="exercise-setup-"]')]
        .map(cell => cell.closest('.cell')).filter(Boolean))
      for (const cell of cells) {
        cell.classList.add('classroom-nb-native-hidden')
        cell.hidden = true
        const setup = cell.querySelector('script[type^="exercise-setup-"]')
        if (setup) {
          const bytes = Uint8Array.from(atob(setup.textContent.trim()), char => char.charCodeAt(0))
          setupByQuestion.set(questionId, JSON.parse(new TextDecoder().decode(bytes)).code)
        }
      }
      templateBody.replaceChildren()
    }

    const expectsAudio = Boolean((question || template)?.querySelector('audio'))
    if (expectsAudio && !docMode) {
      const player = element('audio', '', { controls: true, preload: 'metadata' })
      player.setAttribute('aria-label', 'Transformed result')
      const wrap = element('div', '', { className: 'classroom-nb-audio-result' })
      wrap.append(player)
      templateBody.append(wrap)
      audioPlayers.set(questionId, { player, url: null })
    }

    const form = element('section', '', { className: 'classroom-nb-draft' })
    const label = element('label', docMode ? 'Notebook document' : 'Answer', {
      id: `classroom-nb-label-${questionId}`,
      className: 'visually-hidden',
    })
    const answer = element('div', '', { className: 'classroom-nb-answer-editor' })
    const renderedAnswer = element('div', '', { className: 'classroom-nb-answer-preview', hidden: true })
    const switchMode = element('button', 'Preview', { type: 'button', className: 'btn btn-sm btn-outline-secondary classroom-nb-quiet-control' })
    const answerButtons = element('div', '', { className: 'classroom-nb-answer-buttons' })
    answerButtons.append(switchMode, vimButton())
    if (!docMode) {
      const header = template.querySelector('.callout-header')
      if (header) header.append(answerButtons)
      else form.append(answerButtons)
    }

    const photoActions = element('div', '', { className: 'classroom-nb-photo-actions' })
    const tray = element('div', '', { className: 'classroom-nb-photo-tray' })
    tray.setAttribute('aria-label', docMode ? 'Notebook library' : 'Library for this question')
    const itemStatus = element('output')
    itemStatus.setAttribute('aria-live', 'polite')
    const itemRetry = element('button', 'Retry', { type: 'button', className: 'btn btn-outline-secondary', hidden: true })
    const feedback = element('div', '', { className: 'classroom-nb-answer-feedback-item visually-hidden' })
    const dismiss = element('button', 'Dismiss', { type: 'button', className: 'btn btn-sm btn-outline-secondary', hidden: true })
    feedback.append(itemStatus, itemRetry, dismiss)
    answerFeedback.append(feedback)

    let retryRequired = false
    function setAnswerStatus(message, { error = false, canRetry = false } = {}) {
      itemStatus.value = message
      feedback.classList.toggle('visually-hidden', !error)
      itemRetry.hidden = !canRetry
      dismiss.hidden = !error || canRetry
    }

    const queuedAttachments = []
    let photos = []
    let tables = []
    let saving = false
    let editor
    let inlineEditor
    let editorMountPromise = null

    function enableImageResizing() {
      if (!editor) return
      const doc = editor.state.doc
      const tree = ensureSyntaxTree(editor.state, doc.length)
      if (!tree) return
      const positions = new Map()
      tree.iterate({
        enter(node) {
          if (node.name !== 'Image') return
          const url = node.node.getChild('URL')
          if (!url) return
          const path = doc.sliceString(url.from, url.to).replace(/^<(.*)>$/, '$1')
          if (!positions.has(path)) positions.set(path, [])
          positions.get(path).push(node.to)
        },
      })
      const images = renderedAnswer.querySelectorAll('img[data-classroom-image]')
      for (const [path, positionsInSource] of positions) {
        const rendered = [...images].filter(image => image.dataset.classroomImage === path)
        if (rendered.length !== positionsInSource.length) continue
        rendered.forEach((image, index) => mountImageResizer(image, positionsInSource[index], index, doc))
      }
    }

    function mountImageResizer(image, position, index, doc) {
      const tile = element('span', '', { className: 'classroom-nb-preview-image' })
      tile.style.width = image.style.width
      image.style.removeProperty('width')
      image.replaceWith(tile)
      tile.append(image)
      const panel = element('span', '', { className: 'classroom-nb-image-size', hidden: true })
      const sizeLabel = element('label')
      const value = element('span')
      const slider = element('input', '', { type: 'range', min: '10', max: '100' })
      sizeLabel.append(value, slider)
      const apply = element('button', 'Apply', { type: 'button', className: 'btn btn-sm btn-outline-secondary' })
      panel.append(sizeLabel, apply)
      tile.append(panel)
      const originalWidth = tile.style.width
      let initialValue
      function updateWidth() {
        value.textContent = `Width ${slider.value}%`
        tile.style.width = `${slider.value}%`
      }
      function close() {
        panel.hidden = true
        toggle.setAttribute('aria-expanded', 'false')
      }
      const toggle = mediaAction('Resize image', `Resize ${image.alt || 'image'}`, 'arrows-angle-expand', () => {
        if (!panel.hidden) {
          tile.style.width = originalWidth
          close()
          return
        }
        const parentWidth = tile.parentElement.clientWidth
        const imageWidth = image.getBoundingClientRect().width
        slider.value = String(Math.round(100 * imageWidth / Math.max(1, parentWidth)))
        initialValue = slider.value
        value.textContent = `Width ${slider.value}%`
        panel.hidden = false
        toggle.setAttribute('aria-expanded', 'true')
        slider.focus()
      })
      toggle.setAttribute('aria-expanded', 'false')
      setMediaActions(tile, toggle)
      slider.addEventListener('input', updateWidth)
      apply.addEventListener('click', () => {
        if (slider.value === initialValue || editor.state.doc !== doc) {
          tile.style.width = originalWidth
          close()
          toggle.focus()
          return
        }
        const width = `${slider.value}%`
        const remainder = doc.sliceString(position, doc.lineAt(position).to)
        const attributes = classroomImageAttributes(remainder)
        let from = position
        let to = position
        let insert = `{width=${width}}`
        if (attributes?.width) {
          from += attributes.width.from
          to += attributes.width.to
          insert = width
        } else if (attributes) {
          from += attributes.text.length - 1
          to = from
          insert = ` width=${width}`
        }
        editor.dispatch({ changes: { from, to, insert } })
        updatePreview()
        const resized = [...renderedAnswer.querySelectorAll('img[data-classroom-image]')]
          .filter(candidate => candidate.dataset.classroomImage === image.dataset.classroomImage)[index]
        resized?.closest('.classroom-nb-preview-image')?.querySelector('button')?.focus()
      })
    }

    function updatePreview() {
      if (!renderedAnswer.hidden) {
        const value = editor?.state.doc.toString() || ''
        if (value.trim()) {
          renderedAnswer.innerHTML = renderPreviewWithPdfs(value, photos)
          connectClassroomRNotes(renderedAnswer)
          enableImageResizing()
        } else {
          renderedAnswer.textContent = docMode ? 'Your notebook preview will appear here.' : 'Your answer will appear here.'
        }
        inlineEditor?.renderOutputs(renderedAnswer)
      }
    }

    function insertMarkdown(markdownText, block = false) {
      try {
        inlineEditor?.insertMarkdown(markdownText, block)
        updatePreview()
      } catch (error) {
        showItemError(error.message)
      }
    }

    function removeLibraryAction(item, kind) {
      if (!libraryRemovalAvailable || !item.id) return []
      const button = mediaAction('Remove from library', `Remove ${item.name} from library`, 'trash3', async () => {
        const focused = document.activeElement === button
        const index = [...tray.children].indexOf(button.closest('figure'))
        button.disabled = true
        try {
          const source = (await inlineDraft).document
          if (kind === 'image' || kind === 'pdf') {
            if (classroomAttachmentLinked(source, item.path, adapter.linkPrefixes || [])) {
              showItemError(classroomLinkedAttachmentMessage(item.name))
              return
            }
          }
          const updated = await adapter.removeMedia(questionId, kind, item.id, { source })
          const restoreFocus = focused && [button, document.body].includes(document.activeElement)
          renderLibrary(updated)
          libraryStatus.textContent = `${item.name} removed from the library.`
          if (restoreFocus) {
            const next = tray.children[Math.min(index, tray.children.length - 1)]?.querySelector('button')
              || hostDoc.querySelector('.classroom-nb-insert-panel summary') || photoActions.querySelector('button')
            next?.focus({ preventScroll: true })
          }
        } catch (error) { showItemError(error.message) }
        finally { button.disabled = false }
      })
      return [button]
    }

    async function saveCropPayload(payload, { insert = false } = {}) {
      const id = crypto.randomUUID()
      const updated = await adapter.addMedia(questionId, {
        id,
        kind: payload.kind,
        data: payload.data,
        meta: payload.meta,
      })
      renderLibrary(updated)
      const saved = updated.photos?.find(candidate => candidate.id === id)
      libraryStatus.textContent = saved ? `${saved.name} saved to the library.` : 'Crop saved to the library.'
      if (insert && saved) {
        insertMarkdown(classroomImageMarkdown(saved), false)
      }
      return saved
    }

    function openCropForItem(sourceItem, options = {}) {
      openClassroomCropModal({
        item: { ...sourceItem, url: resolveAssetUrl(sourceItem.url) },
        title: options.title || null,
        initialMeta: options.initialMeta || null,
        pdfjsBase,
        host: hostEl,
        onSave: saveCropPayload,
      })
    }

    function renderLibrary(next) {
      const nextPhotos = next?.photos || []
      const nextTables = next?.tables || []
      const samePhotos = photos.length === nextPhotos.length && photos.every((photo, index) =>
        photo.url === nextPhotos[index].url
        && photo.removed === nextPhotos[index].removed
        && photo.parentName === nextPhotos[index].parentName
        && photo.parentRemoved === nextPhotos[index].parentRemoved
        && JSON.stringify(photo.meta || null) === JSON.stringify(nextPhotos[index].meta || null))
      const sameTables = tables.length === nextTables.length && tables.every((table, index) => table.id === nextTables[index].id)
      if (samePhotos && sameTables) return
      photos = nextPhotos
      tables = nextTables
      const photosById = new Map(photos.map(item => [item.id, item]))

      const mediaTiles = photos.filter(photo => !photo.removed).map(photo => {
        const tile = element('figure')
        const caption = element('figcaption', photo.name)
        const isPdf = photo.kind === 'pdf'
        const thumbnail = element('div', '', isPdf ? { className: 'classroom-nb-pdf-thumb' } : {})
        const itemMarkdown = isPdf ? classroomPdfMarkdown(photo) : classroomImageMarkdown(photo)
        if (isPdf) {
          thumbnail.append(element('span', '', { className: 'bi bi-file-earmark-pdf' }))
        } else {
          thumbnail.append(element('img', '', { src: resolveAssetUrl(photo.url), alt: photo.name, loading: 'lazy' }))
        }
        const parent = photo.meta?.parentId ? photosById.get(photo.meta.parentId) : null
        const adjustButtons = parent && !parent.removed
          ? [mediaAction(
            'Adjust crop',
            `Adjust crop of ${photo.name}`,
            'sliders',
            () => openCropForItem(parent, { initialMeta: photo.meta, title: `Adjust crop of ${parent.name}` }),
          )]
          : []
        setMediaActions(thumbnail,
          copyMediaAction(
            isPdf ? 'Copy PDF link' : 'Copy Markdown image link',
            `Copy Markdown link for ${photo.name}`,
            itemMarkdown,
            isPdf ? 'PDF link copied' : 'Image link copied',
          ),
          mediaAction('Insert at cursor', `Insert ${photo.name}`, 'input-cursor-text', () => insertMarkdown(itemMarkdown, isPdf)),
          mediaAction('Crop', `Crop ${photo.name}`, 'crop', () => openCropForItem(photo)),
          ...adjustButtons,
          ...removeLibraryAction(photo, 'image'),
        )
        tile.append(thumbnail, caption)
        if (photo.meta?.parentId) {
          const badgeText = formatCropProvenance(photo.meta, parent?.name || photo.parentName)
          if (badgeText) {
            const badge = element('div', badgeText, { className: 'classroom-nb-crop-badge', title: badgeText })
            tile.append(badge)
          }
        }
        return tile
      })

      const tableTiles = tables.map(table => {
        const tile = element('figure', '', { className: 'classroom-nb-table-tile' })
        const preview = element('div')
        preview.innerHTML = markdownPreview.render(table.markdown)
        const caption = element('figcaption', table.name)
        setMediaActions(preview,
          copyMediaAction('Copy Markdown table', `Copy ${table.name}`, table.markdown, 'Table copied'),
          mediaAction('Insert at cursor', `Insert ${table.name}`, 'input-cursor-text', () => insertMarkdown(table.markdown, true)),
          ...removeLibraryAction(table, 'table'),
        )
        tile.append(preview, caption)
        return tile
      })

      tray.replaceChildren(...mediaTiles, ...tableTiles)
      updatePreview()
    }

    async function flushLibraryQueue() {
      if (saving || !queuedAttachments.length) return
      saving = true
      retryRequired = false
      setAnswerStatus('Saving attachment…')
      const next = queuedAttachments[0]
      try {
        const updated = await adapter.addMedia(questionId, next)
        queuedAttachments.shift()
        renderLibrary(updated)
        setAnswerStatus(queuedAttachments.length ? 'Saving attachment…' : 'Saved')
      } catch (error) {
        retryRequired = true
        setAnswerStatus(error.message, { error: true, canRetry: true })
      } finally {
        saving = false
        if (!retryRequired && queuedAttachments.length) void flushLibraryQueue()
      }
    }

    const inputMode = new Compartment()
    let hoverTimer
    let hoverPosition
    function hoveredPhoto(view, target) {
      if (!(target instanceof HTMLSpanElement) || target.closest('.cm-line')?.parentElement !== view.contentDOM) return null
      const position = view.posAtDOM(target)
      const line = view.state.doc.lineAt(position)
      const tree = ensureSyntaxTree(view.state, line.to) ?? syntaxTree(view.state)
      let node = tree.resolveInner(position, 1)
      while (node && node.name !== 'Image' && node.name !== 'Link') node = node.parent
      const url = node?.getChild('URL')
      if (!url) return null
      const path = view.state.sliceDoc(url.from, url.to).replace(/^<(.*)>$/, '$1')
      const photo = photos.find(photo => photo.path === path)
      const imgUrl = photo?.url || (isSafeRelativePreviewImage(path) ? resolveAssetUrl(path) : null)
      if (!imgUrl) return null
      return {
        pos: node.from,
        above: true,
        create: () => ({ dom: element('img', '', { src: imgUrl, alt: photo?.name || path, className: 'classroom-nb-image-tooltip' }) }),
      }
    }

    const proseExtensions = [
      inputMode.of(useVim ? vim() : []),
      drawSelection(),
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      markdown(),
      imageTooltip,
      EditorView.domEventObservers({
        pointerover(event, view) {
          if (event.pointerType === 'touch') return
          const tooltip = hoveredPhoto(view, event.target)
          if (tooltip?.pos === hoverPosition) return
          clearTimeout(hoverTimer)
          hoverPosition = tooltip?.pos
          if (view.state.field(imageTooltip)) view.dispatch({ effects: showImageTooltip.of(null) })
          if (!tooltip) return
          const doc = view.state.doc
          hoverTimer = setTimeout(() => {
            if (view.state.doc === doc) view.dispatch({ effects: showImageTooltip.of(tooltip) })
          }, 300)
        },
        pointerleave(_event, view) {
          clearTimeout(hoverTimer)
          hoverPosition = undefined
          if (view.state.field(imageTooltip)) view.dispatch({ effects: showImageTooltip.of(null) })
        },
      }),
      syntaxHighlighting(defaultHighlightStyle),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-labelledby': label.id }),
      proseTheme,
    ]

    function ensureInlineEditorMounted() {
      if (editorMountPromise) return editorMountPromise
      editorMountPromise = inlineDraft.then(draft => {
        if (docMode && !savedOutputController) {
          savedOutputController = createSavedOutputController({
            publishedDomOutputs,
            getEmbeddedSavedOutputs: () => draft.metadata?.savedOutputs || {},
            publishedQmd: draft.publishedDocument || draft.document,
          })
        }
        inlineEditor = mountClassroomInlineQmdEditor({
          parent: answer,
          question: questionId,
          editableScope: effectiveScope,
          read: () => draft.document,
          change: nextDoc => {
            draft.update(nextDoc)
            if (resetDraftBtn) resetDraftBtn.hidden = !draft.hasLocalEdits
          },
          makeR: (p, src, onChg, onRun) => makeCodeEditor(p, src, onChg, onRun, { engine: 'r' }),
          makeCode: makeCodeEditor,
          runR: options => runInline({ ...options, refreshPreview: updatePreview, templateBody, expectsAudio }),
          runAboveR: options => runInlineSequence({ ...options, refreshPreview: updatePreview, templateBody, expectsAudio }),
          stopR: () => {
            inlineBatchCancelled = true
            engine.interrupt()
          },
          async restoreR({ question: q, id, source, output, isCurrent }) {
            const [saved] = await Promise.all([inlineRuns(q, id), initialLibrary])
            if (saved?.source === source && isCurrent()) {
              renderInlineResults(q, output, saved.results)
              updatePreview()
            }
          },
          savedOutputs: docMode ? savedOutputController : null,
          onSavedOutputChange: updatePreview,
          showError: showItemError,
          extensions: proseExtensions,
          insertPanel: { menu: insertMenu, photoActions, photoTray: tray },
        })
        editor = inlineEditor.view
        inlineEditors.set(questionId, inlineEditor)
        if (navigationQuestion === questionId) inlineEditor.selectInsert()
        return inlineEditor
      }).catch(error => {
        editorMountPromise = null
        showItemError(error.message)
        throw error
      })
      return editorMountPromise
    }

    let resetDraftBtn = null
    if (docMode) {
      const editToggleBtn = element('button', 'Edit notebook', {
        type: 'button',
        className: 'btn btn-sm btn-primary',
      })
      editToggleBtn.dataset.tldaNbToggle = 'edit'
      const addRBtn = element('button', '+ R cell', {
        type: 'button',
        className: 'btn btn-sm btn-outline-secondary',
      })
      addRBtn.dataset.tldaNbAction = 'add-r-cell'
      const runAllBtn = element('button', 'Run all', {
        type: 'button',
        className: 'btn btn-sm btn-outline-secondary',
        title: 'Run all R cells from top to bottom',
        hidden: true,
      })
      runAllBtn.dataset.tldaNbAction = 'run-all-r'
      resetDraftBtn = element('button', 'Reset draft', {
        type: 'button',
        className: 'btn btn-sm btn-outline-secondary',
        hidden: true,
      })
      resetDraftBtn.dataset.tldaNbAction = 'reset-draft'
      switchMode.hidden = true

      let editing = false
      const enterEditMode = async ({ showPreview = false, focusEditor = true } = {}) => {
        editing = true
        publishedWrapper.hidden = true
        templateBody.hidden = false
        switchMode.hidden = false
        runAllBtn.hidden = false
        editToggleBtn.textContent = 'Reading view'
        editToggleBtn.className = 'btn btn-sm btn-outline-secondary'
        const mountedEd = await ensureInlineEditorMounted()
        renderedAnswer.hidden = !showPreview
        answer.hidden = showPreview
        switchMode.textContent = showPreview ? 'Edit' : 'Preview'
        if (showPreview) updatePreview()
        else if (focusEditor) mountedEd?.view?.focus()
        return mountedEd
      }
      const enterReadingMode = () => {
        editing = false
        templateBody.hidden = true
        publishedWrapper.hidden = false
        switchMode.hidden = true
        runAllBtn.hidden = true
        editToggleBtn.textContent = 'Edit notebook'
        editToggleBtn.className = 'btn btn-sm btn-primary'
      }

      editToggleBtn.addEventListener('click', () => {
        if (editing) {
          void inlineDraft.then(draft => {
            if (draft.hasLocalEdits) {
              // When local edits exist, toggle Preview so edits remain visible rather than stale published HTML.
              renderedAnswer.hidden = false
              answer.hidden = true
              switchMode.textContent = 'Edit'
              updatePreview()
            } else {
              enterReadingMode()
            }
          })
        } else {
          void enterEditMode()
        }
      })
      addRBtn.addEventListener('click', () => {
        void enterEditMode({ showPreview: false, focusEditor: false }).then(mountedEd => {
          mountedEd?.insertR()
        })
      })
      runAllBtn.addEventListener('click', () => {
        void enterEditMode({ showPreview: false, focusEditor: false }).then(mountedEd => {
          void mountedEd?.runAllR(runAllBtn)
        })
      })
      resetDraftBtn.addEventListener('click', () => {
        void inlineDraft.then(async draft => {
          if (typeof draft.reset !== 'function') return
          const fresh = await draft.reset()
          inlineEditor?.replaceAnswer(fresh)
          resetDraftBtn.hidden = true
          enterReadingMode()
        })
      })

      toolbarActions.prepend(editToggleBtn, addRBtn, runAllBtn, switchMode, vimButton(), resetDraftBtn)

      // Enhance published unsupported-engine cells (e.g. `{julia}`) in Reading view
      // with "Restore saved output" / "Clear output" controls (zero engine boot).
      function enhancePublishedSavedCells(controller) {
        if (!controller || !publishedWrapper) return
        const cells = [...publishedWrapper.querySelectorAll('.cell, [data-tlda-saved-cell]')]
        const seen = new Set()
        cells.forEach((cell, idx) => {
          if (seen.has(cell)) return
          seen.add(cell)
          const rawId = (cell.dataset.tldaSavedCell || cell.id || '').replace(/^cell-/, '').trim()
          const record = controller.records.get(rawId) || controller.records.get(`chunk-${idx}`)
          if (!record) return
          if (cell.dataset.tldaSavedEnhanced === 'true') return
          cell.dataset.tldaSavedEnhanced = 'true'
          for (const existingOut of cell.querySelectorAll(':scope > .cell-output, :scope > .cell-output-display, :scope > .cell-output-stdout, :scope > .cell-output-stderr')) {
            existingOut.hidden = true
          }
          const bar = element('div', '', { className: 'tlda-nb-reading-cell-bar' })
          const badge = element('span', `${record.engine} · saved output`, { className: 'classroom-nb-engine-badge' })
          const restoreBtn = element('button', 'Restore saved output', {
            type: 'button',
            className: 'btn btn-sm btn-outline-secondary classroom-nb-restore-saved-btn',
          })
          restoreBtn.dataset.action = 'restore-saved-output'
          restoreBtn.setAttribute('aria-label', 'Restore saved output')
          const clearBtn = element('button', 'Clear output', {
            type: 'button',
            className: 'btn btn-sm btn-outline-secondary',
          })
          clearBtn.dataset.action = 'clear-saved-output'
          bar.append(badge, restoreBtn, clearBtn)
          const outputHost = element('div', '', { className: 'classroom-nb-r-output-content' })
          cell.append(bar, outputHost)
          const sync = action => {
            const state = controller.renderCell({
              id: record.id,
              engine: record.engine,
              currentSource: record.savedSource,
              upstreamHash: record.savedUpstreamHash,
              output: outputHost,
              action,
            })
            cell.dataset.savedOutputState = state.status
            clearBtn.hidden = !state.visible
          }
          restoreBtn.addEventListener('click', () => sync('restore'))
          clearBtn.addEventListener('click', () => sync('clear'))
          sync('sync')
        })
      }

      // On reload when saved local edits already exist in browser storage,
      // open directly into the live editor so edited prose and new R cells are immediately visible.
      void inlineDraft.then(draft => {
        if (!savedOutputController) {
          savedOutputController = createSavedOutputController({
            publishedDomOutputs,
            getEmbeddedSavedOutputs: () => draft.metadata?.savedOutputs || {},
            publishedQmd: draft.publishedDocument || draft.document,
          })
        }
        enhancePublishedSavedCells(savedOutputController)
        if (draft.restoredFromStorage) {
          resetDraftBtn.hidden = false
          void enterEditMode({ showPreview: false })
        }
      }).catch(() => {})
    } else {
      void ensureInlineEditorMounted()
    }

    label.addEventListener('click', () => editor?.focus())
    switchMode.addEventListener('click', () => {
      const viewing = renderedAnswer.hidden
      renderedAnswer.hidden = !viewing
      answer.hidden = viewing
      switchMode.textContent = viewing ? 'Edit' : 'Preview'
      if (viewing) updatePreview()
      else editor?.focus()
    })
    itemRetry.addEventListener('click', () => void flushLibraryQueue())
    dismiss.addEventListener('click', () => {
      feedback.classList.add('visually-hidden')
      dismiss.hidden = true
      switchMode.focus({ preventScroll: true })
    })

    function showItemError(message) {
      setAnswerStatus(message, { error: true, canRetry: retryRequired })
    }

    async function addFile(file, kind) {
      const effectiveKind = kind === 'photo' && (file.type === 'application/pdf' || /\.pdf$/i.test(file.name || ''))
        ? 'pdf'
        : kind
      const maxBytes = effectiveKind === 'pdf' ? 16 * 1024 * 1024 : 8 * 1024 * 1024
      if (file.size > maxBytes) {
        showItemError(effectiveKind === 'pdf'
          ? 'Choose a PDF under 16 MB.'
          : effectiveKind === 'plot' ? 'The rendered plot exceeds 8 MB.' : 'Choose a photo under 8 MB.')
        return
      }
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = () => reject(new Error('The file could not be read.'))
        reader.readAsDataURL(file)
      })
      queuedAttachments.push({ id: crypto.randomUUID(), data, kind: effectiveKind, name: file.name || null })
      await flushLibraryQueue()
    }

    function addFileAction(titleText, icon, { accept, kind, openCamera = false }) {
      const input = element('input', '', { type: 'file', accept, hidden: true })
      if (openCamera) input.setAttribute('capture', 'environment')
      input.addEventListener('change', event => {
        const picker = event.currentTarget
        const file = picker.files?.[0]
        if (!file) return
        picker.value = ''
        void addFile(file, kind).catch(error => showItemError(error.message))
      })
      const button = element('button', '', { type: 'button', className: 'btn classroom-nb-photo-action', title: titleText })
      button.setAttribute('aria-label', titleText)
      const glyph = element('span', '', { className: `bi bi-${icon}` })
      glyph.setAttribute('aria-hidden', 'true')
      button.append(glyph)
      button.addEventListener('click', () => input.click())
      photoActions.append(button, input)
    }

    if (phone) addFileAction('Take photo', 'camera', { accept: 'image/*', kind: 'photo', openCamera: true })
    addFileAction('Choose photo or PDF', 'image', { accept: 'image/*,application/pdf,.pdf', kind: 'photo' })

    vimControls.push(enabled => {
      editor?.dispatch({ effects: inputMode.reconfigure(enabled ? vim() : []) })
    })
    template.addEventListener('pointerdown', () => inlineEditor?.selectInsert())
    form.append(label, answer, renderedAnswer)
    templateBody.append(form)
    answerControls.set(questionId, renderLibrary)

    function addTable(markdownText) {
      if (markdownText.length > CLASSROOM_TABLE_LIMIT) {
        showItemError('This table is too large to save. Try a smaller slice.')
        return
      }
      queuedAttachments.push({ id: crypto.randomUUID(), data: markdownText, kind: 'table' })
      return flushLibraryQueue()
    }

    async function addDataUrl(dataUrl, kind, meta = null) {
      queuedAttachments.push({ id: crypto.randomUUID(), data: dataUrl, kind, ...(meta ? { meta } : {}) })
      await flushLibraryQueue()
    }

    itemLibraries.set(questionId, { addFile, addDataUrl, addTable, error: showItemError })
  }

  if (phone && !isDocumentScope) {
    const nav = element('nav', '', { className: 'classroom-nb-navigation' })
    nav.setAttribute('aria-label', 'Homework questions')
    const previous = element('button', 'Previous', { type: 'button', className: 'btn btn-outline-secondary' })
    const position = element('span')
    const next = element('button', 'Next', { type: 'button', className: 'btn btn-outline-secondary' })
    nav.append(previous, position, next)
    firstAnchor.before(nav)
    let index = 0
    const show = selected => {
      index = selected
      navigationQuestion = resolvedSections[index].id
      inlineEditors.get(navigationQuestion)?.selectInsert()
      resolvedSections.forEach(({ question, template }, i) => {
        if (question) question.hidden = i !== index
        template.hidden = i !== index
      })
      previous.disabled = index === 0
      next.disabled = index === resolvedSections.length - 1
      position.textContent = `Question ${index + 1} of ${resolvedSections.length}`
      nav.scrollIntoView({ block: 'start' })
    }
    previous.addEventListener('click', () => show(index - 1))
    next.addEventListener('click', () => show(index + 1))
    show(0)
  } else if (!isDocumentScope) {
    const transferInfo = adapter.getTransferInfo?.()
    if (transferInfo?.qrUrl) {
      const transfer = element('section', '', { className: 'classroom-nb-transfer' })
      const description = element('div')
      description.append(
        element('div', transferInfo.heading || 'Continue on your phone'),
        element('a', 'Open phone view', { href: transferInfo.phoneUrl }),
      )
      transfer.append(
        element('img', '', {
          className: 'classroom-nb-qr',
          alt: 'Scan to open question 1 on your phone',
          src: transferInfo.qrUrl,
        }),
        description,
      )
      firstAnchor.before(transfer)
    }
  }

  async function refresh() {
    try {
      const data = await adapter.listLibrary()
      tableLibraryAvailable = data.tableLibrary !== false
      libraryRemovalAvailable = data.libraryRemoval !== false
      const byQuestion = data.questions || {}
      for (const [id, render] of answerControls) render(byQuestion[id] || {})
    } catch (error) {
      /* background library poll retries on next focus/interval without breaking editing */
      console.warn(error.message)
    }
  }
  const pollIntervalMs = Number(adapter.capabilities?.pollIntervalMs) || 0
  if (pollIntervalMs > 0) {
    window.addEventListener('focus', refresh)
    setInterval(refresh, pollIntervalMs)
  }
  initialLibrary = refresh()

  return {
    adapter,
    engine,
    refresh,
    editableScope: effectiveScope,
    sections: resolvedSections,
    questions: resolvedSections,
    getSavedDataState: () => savedOutputController?.getSavedDataState?.() || { files: [], provenance: {} },
    getDraft: () => inlineDraft,
  }
}

export const mountHomeworkNotebook = mountNotebook
