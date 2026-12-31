import { Annotation, Compartment, StateEffect, StateField, Transaction } from '@codemirror/state'
import { drawSelection, EditorView, keymap, showTooltip } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { defaultHighlightStyle, ensureSyntaxTree, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { vim } from '@replit/codemirror-vim'
import MarkdownIt from 'markdown-it'
import { renderMarkdownMathWith } from '../../renderMarkdownMath'
import vimLogo from './vim-logo.png'
import { mountClassroomInlineQmdEditor, mountClassroomInsertPanel } from './classroom-inline-qmd-editor'
import { classroomImageAttributes, classroomImageCssWidth } from '../../../server/lib/classroom-image-width.mjs'
import { classroomAttachmentLinked, classroomLinkedAttachmentMessage } from '../../../server/lib/classroom-library-links.mjs'
import { openClassroomRunCache } from './classroom-notebook-save'
import { classroomAnswerChunkRanges, readClassroomQmdAnswer } from '../../../server/lib/classroom-qmd-chunks.mjs'
import { classroomNotebookR } from './classroom-notebook-r'
import { CLASSROOM_TABLE_LIMIT } from '../../../server/lib/classroom-result-table.mjs'
import {
  classroomRAnnotationMarkdown,
  classroomRPresentation,
  classroomRPreview,
  connectClassroomRNotes,
} from './classroom-r-presentation'
import {
  classroomImageMarkdown,
  classroomPdfMarkdown,
  stripClassroomAnswerPlaceholders,
} from '../../../server/lib/classroom-qmd-chunks.mjs'
import { formatCropProvenance } from '../../../server/lib/classroom-crop.mjs'
import { buildHandIn } from './classroom-hand-in'
import { CROP_MODAL_STYLES, openClassroomCropModal } from './classroom-crop-modal'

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
      return { id, question, template }
    })
    .filter(({ id }) => Boolean(id))
}

function element(tag, text, properties = {}) {
  const node = Object.assign(document.createElement(tag), properties)
  if (text) node.textContent = text
  return node
}

const plainPath = path => { try { return decodeURI(path) } catch { return path } }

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

function ensureNotebookStyles(targetDoc = document) {
  if (!targetDoc?.head) return
  mirrorBootstrapIcons(targetDoc)
  if (styledDocuments.has(targetDoc)) return
  styledDocuments.add(targetDoc)
  const style = targetDoc.createElement('style')
  style.textContent = `
    [data-classroom-nb-question][hidden] { display: none !important; }
    .classroom-nb-hand-in-dialog { box-sizing: border-box; inline-size: min(28rem, calc(100vw - 2rem)); padding: 1rem 1.25rem; border: 1px solid var(--bs-border-color, #999); border-radius: .5rem; }
    .classroom-nb-hand-in-dialog ul { padding-inline-start: 1.25rem; }
    .classroom-nb-hand-in-dialog form { display: flex; justify-content: flex-end; gap: .5rem; }
    .classroom-nb-not-run { margin: 0; color: var(--bs-secondary-color, #6c757d); font-style: italic; font-family: var(--bs-body-font-family, sans-serif); }
    .classroom-nb-draft { position: relative; padding-block: .65rem 1rem; display: grid; gap: .65rem; }
    .classroom-nb-answer-editor { border: 1px solid var(--bs-border-color, #999); border-radius: .35rem; }
    .classroom-nb-answer-editor:focus-within { border-color: var(--bs-primary, #355b86); }
    .classroom-nb-answer-preview { border: 1px solid var(--bs-border-color, #999); border-radius: .35rem;
      min-block-size: 9rem; padding: .65rem; overflow-wrap: anywhere; }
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
    .classroom-nb-toolbar-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: .4rem; margin-inline-start: auto; }
    .classroom-nb-worker-status { font-size: .82rem; color: var(--bs-secondary-color, #58636c); }
    .classroom-nb-worker-status[hidden] { display: none; }
    .classroom-nb-inline-r-chunk { display: grid; gap: .15rem; margin-block: .65rem; }
    .classroom-nb-inline-r-content { min-inline-size: 0; border-block: 1px solid var(--bs-border-color, #dfe2e6); padding-block: .3rem; }
    .classroom-nb-inline-r-actions { display: flex; justify-content: flex-end; gap: .15rem; }
    .classroom-nb-inline-r-actions > button { border-color: transparent; padding-block: 0; }
    .classroom-nb-inline-r-actions > button[hidden] { display: none !important; }
    .classroom-nb-inline-r-actions > button[aria-busy="true"] { opacity: .45; }
    .classroom-nb-inline-r-actions > button:hover, .classroom-nb-inline-r-actions > button:focus-visible {
      border-color: var(--bs-border-color, #aaa); background: var(--bs-tertiary-bg, #f5f6f7); color: var(--bs-body-color, #18253d); }
    .classroom-nb-inline-r-chunk .cm-editor { background: transparent; color: inherit; }
    .classroom-nb-inline-r-chunk .cm-gutters { background: transparent; color: var(--bs-secondary-color, #526578); border-right: 0; }
    .classroom-nb-r-output { max-block-size: min(24rem, 50vh); overflow: auto; }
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
    .classroom-nb-r-preview { border-block: 1px solid var(--bs-border-color, #dfe2e6); margin-block: .8rem; }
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
 * Pure homework notebook runtime with zero backend assumptions.
 *
 * Mounts inline QMD + R editors, Markdown/math/PDF preview, persistent WebR +
 * Cairo SVG plots + `furrr` browser workers, and the photo/PDF/SVG crop modal
 * into any rendered Quarto HTML page containing `[id^="ans-"].callout-answer`
 * blocks, delegating all persistence/library/export operations to `adapter`.
 */
export function mountHomeworkNotebook({
  adapter,
  questions = discoverHomeworkQuestions(document),
  phone = new URL(location.href).searchParams.has('phone')
    || Boolean(typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)')?.matches),
  pdfjsBase = '/classroom/notebook-assets/pdfjs/',
  overlayHost = resolveNotebookOverlayHost(),
} = {}) {
  if (!adapter || !questions.length) return null
  const hostEl = overlayHost || document.body
  const hostDoc = hostEl.ownerDocument || document
  ensureNotebookStyles(document)
  if (hostDoc !== document) ensureNotebookStyles(hostDoc)

  const firstAnchor = questions[0].question || questions[0].template
  const fromServer = Annotation.define()
  const markdownPreview = new MarkdownIt({ html: false })
  markdownPreview.inline.ruler.before('text', 'classroom_image_width', (state, silent) => {
    if (silent || state.pending || state.src[state.pos] !== '{') return false
    const image = state.tokens.at(-1)
    if (image?.type !== 'image' || !state.env.photos?.has(image.attrGet('src'))) return false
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
    if (/^\{?(?:r|webr)(?:[\s,}]|$)/.test(token.info.trim())) return classroomRPreview(token, markdownPreview.utils.escapeHtml)
    return renderFence(tokens, index, options, env, renderer)
  }
  const renderImage = markdownPreview.renderer.rules.image
  markdownPreview.renderer.rules.image = (tokens, index, options, env, renderer) => {
    const image = tokens[index]
    const path = image.attrGet('src')
    const url = env.photos?.get(path)
    if (!url) return markdownPreview.utils.escapeHtml(image.content)
    image.attrSet('src', url)
    image.attrSet('class', 'classroom-nb-draft-photo')
    image.attrSet('data-classroom-image', plainPath(path))
    return renderImage(tokens, index, options, env, renderer)
  }

  const vimControls = []
  let useVim = false
  try { useVim = localStorage.getItem('tlda-classroom-notebook-vim') === 'true' } catch {
    // Restricted browsers can still use the in-memory Vim setting.
  }

  const proseTheme = EditorView.theme({
    '&': { minHeight: '9rem' },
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

  function addSaveToLibrary(tile, save, saveAndCopy = null) {
    const button = mediaAction('Save to library', 'Save to library', 'bookmark-plus', async () => {
      button.disabled = true
      try { await save() }
      finally { button.disabled = false }
    })
    if (typeof saveAndCopy === 'function') {
      const copyBtn = mediaAction(
        'Save to Library & Copy Reference',
        'Save to Library & Copy Reference',
        'clipboard-plus',
        async () => {
          copyBtn.disabled = true
          try { await saveAndCopy() }
          finally { copyBtn.disabled = false }
        },
      )
      setMediaActions(tile, button, copyBtn)
      return
    }
    setMediaActions(tile, button)
  }

  function vimButton() {
    const button = element('button', '', {
      type: 'button',
      className: 'btn btn-sm btn-outline-secondary classroom-nb-quiet-control classroom-nb-vim-toggle',
      title: 'Vim mode for all answers',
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

  const answerControls = new Map()
  const answerPhotos = new Map()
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

  // Files named in code that has run or is about to: a homework can come with
  // far more data than any one answer reads.
  const namedInCode = new Set()
  function noteFiles(source) {
    for (const [, , quoted] of source.matchAll(/(["'])((?:\\.|(?!\1)[^\\\n])+)\1/g)) {
      const name = quoted.replace(/^(?:\.\/)+/, '')
      if (name.length < 3) continue
      // The start of a name covers a folder, and a name put together from parts.
      for (const path of draftMetadata.resources || []) if (path.startsWith(name)) namedInCode.add(path)
    }
  }

  async function pageReferencedResources() {
    if (adapter.resourceUrl) return [...namedInCode].map(path => ({ path, url: adapter.resourceUrl(path) }))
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

  const engine = classroomNotebookR(setupByQuestion, {
    showTables: true,
    isPhone: phone,
    getPreamble(question) {
      const chunks = draftMetadata.runContext?.chunks
      if (!chunks) return draftMetadata.setupChunks || []
      const order = questions.map(({ id }) => id)
      const past = chunks.findIndex(({ before }) => before === null || order.indexOf(before) > order.indexOf(question))
      return chunks.slice(0, past < 0 ? undefined : past).map(({ source }) => source)
    },
    getPackages: () => draftMetadata.runContext?.packages || [],
    noteFiles,
    getSharedImage: () => draftMetadata.sharedImage,
    standalone: adapter.name === 'local-standalone',
    getResources: pageReferencedResources,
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

  async function copyReferenceToClipboard(markdownText, confirmation) {
    libraryStatus.textContent = ''
    try {
      await navigator.clipboard.writeText(markdownText)
      libraryStatus.textContent = confirmation
      return true
    } catch {
      libraryStatus.textContent = 'Saved to the library, but the browser could not copy the reference.'
      return false
    }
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
  const toolbar = element('section', '', { className: 'classroom-nb-toolbar' })
  const status = element('output')
  status.setAttribute('aria-live', 'polite')
  const retry = element('button', 'Retry save', { type: 'button', className: 'btn btn-sm btn-outline-secondary', hidden: true })
  toolbar.append(status, retry, workerStatus)

  const toolbarActions = element('div', '', { className: 'classroom-nb-toolbar-actions' })
  if (typeof adapter.handIn === 'function') {
    const button = element('button', 'Hand in', { type: 'button', className: 'btn btn-sm btn-primary' })
    const receipt = element('span', '', { className: 'classroom-nb-receipt' })
    receipt.setAttribute('role', 'status')
    button.addEventListener('click', () => void handIn(button, receipt))
    toolbarActions.append(receipt, button)
    void adapter.lastHandIn().then(last => { if (last) showReceipt(receipt, last) }).catch(error => console.warn(error.message))
  }
  if (typeof adapter.downloadQmd === 'function') {
    const dlQmd = element('button', 'Download .qmd', { type: 'button', className: 'btn btn-sm btn-outline-secondary' })
    dlQmd.addEventListener('click', () => {
      void inlineDraft.then(draft => adapter.downloadQmd(draft.document))
    })
    toolbarActions.append(dlQmd)
  }
  if (typeof adapter.downloadZip === 'function') {
    const dlZip = element('button', 'Download .zip', { type: 'button', className: 'btn btn-sm btn-outline-secondary' })
    dlZip.addEventListener('click', () => {
      void inlineDraft.then(async draft => {
        await draft.settle?.()
        return adapter.downloadZip(draft.document)
      }).catch(error => {
        status.value = `Download failed. ${error.message}`
      })
    })
    toolbarActions.append(dlZip)
  }
  if (toolbarActions.childNodes.length) toolbar.append(toolbarActions)
  firstAnchor.before(toolbar)

  const localRuns = openClassroomRunCache(adapter.cacheKey || location.pathname)
  /** The last run of this cell: from this device if it was of this code, else from wherever it was run last. */
  async function lastRun(question, cell, source) {
    const here = await localRuns(question, cell)
    if (here?.source === source || !adapter.readRun) return here
    return await adapter.readRun(question, cell).catch(error => { console.warn(error.message) }) || here
  }
  const inlineDraft = adapter.openDraft((message, canRetry) => {
    status.value = message
    retry.hidden = !canRetry
  }, {
    prepare: stripClassroomAnswerPlaceholders,
    onRemote(document) {
      for (const [id, editor] of inlineEditors) {
        try { editor.replaceAnswer(document) }
        catch (error) { itemLibraries.get(id)?.error(error.message) }
      }
    },
  })

  function showReceipt(receipt, { submittedAt, contentRef, pagePath, pageUrl }) {
    const address = pageUrl || (contentRef && pagePath && `/docs/${encodeURIComponent(contentRef)}/${pagePath.split('/').map(encodeURIComponent).join('/')}`)
    receipt.replaceChildren(`Handed in ${new Date(submittedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}. `)
    if (address) receipt.append(element('a', 'See what you handed in', { href: address, target: '_blank', rel: 'noopener' }))
  }

  /** Each answer as it reads, with the results of the code as it is now. */
  async function readAnswers(source) {
    const answers = new Map()
    const look = []
    let unrun = 0, empty = 0, twice = 0
    for (const { id } of questions) {
      const text = readClassroomQmdAnswer(source, id)
      const answer = element('div')
      answer.innerHTML = renderPreviewWithPdfs(text, answerPhotos.get(id)?.() || [])
      for (const chunk of classroomAnswerChunkRanges(text, id)) {
        const place = answer.querySelector(`[data-chunk-output="${CSS.escape(chunk.id)}"]`)
        const saved = await lastRun(id, chunk.id, chunk.source)
        const output = element('div')
        if (saved?.source === chunk.source) renderInlineResults(id, output, saved.results)
        else if (chunk.source.trim()) {
          unrun++
          output.append(element('p', 'This code was not run on the website before it was handed in.', { className: 'tlda-hand-in-note' }))
        }
        place?.append(output)
      }
      if (!text.trim()) empty++
      if (text.includes('**This answer was changed in two places.')) twice++
      answers.set(id, answer)
    }
    if (empty) look.push(`${empty} of the ${questions.length} questions ${empty === 1 ? 'has' : 'have'} no answer yet.`)
    if (twice) look.push(`${twice} ${twice === 1 ? 'answer still holds' : 'answers still hold'} two versions. Keep the one you want and delete the other.`)
    if (unrun) look.push(unrun === 1 ? 'One piece of code has not been run on this device, so its result will be missing. Run it first if you want it shown.'
      : `${unrun} pieces of code have not been run on this device, so their results will be missing. Run them first if you want them shown.`)
    return { answers, look }
  }

  function askFirst(look) {
    if (!look.length) return Promise.resolve(true)
    const dialog = element('dialog', '', { className: 'classroom-nb-hand-in-dialog' })
    const list = element('ul')
    list.append(...look.map(line => element('li', line)))
    const actions = element('form', '', { method: 'dialog' })
    actions.append(element('button', 'Go back', { value: '', className: 'btn btn-sm btn-outline-secondary' }),
      element('button', 'Hand in anyway', { value: 'yes', className: 'btn btn-sm btn-primary' }))
    dialog.append(element('p', 'Before you hand in:'), list, actions)
    document.body.append(dialog)
    return new Promise(resolve => {
      dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue === 'yes') }, { once: true })
      dialog.showModal()
    })
  }

  async function handIn(button, receipt) {
    button.disabled = true
    const before = [...receipt.childNodes]
    const say = text => { receipt.textContent = text }
    let built = null
    try {
      const draft = await inlineDraft
      say('Saving…')
      await draft.settle()
      const { revision } = draft
      const { answers, look } = await readAnswers(draft.document)
      if (!await askFirst(look)) { receipt.replaceChildren(...before); return }
      say('Handing in…')
      // Refused if anything was typed since, here or on another device.
      const own = await adapter.ownFiles(revision)
      built = await buildHandIn({ answers, own })
      let sent
      try { sent = await adapter.handIn(built) }
      catch (error) {
        // An answer that got lost is not a refusal. The same hand-in again is the same hand-in.
        if (error.refused) throw error
        sent = await adapter.handIn(built)
      }
      showReceipt(receipt, sent)
    } catch (error) {
      say(built && !error.refused
        ? 'The class server did not answer, so this may not have been handed in. Your work is saved. Press Hand in again when you are online.'
        : `Not handed in. ${error.message}`)
    } finally { button.disabled = false }
  }

  void inlineDraft.then(draft => { draftMetadata = draft.metadata || {} }).catch(() => {
    /* draft open errors are surfaced per-question on editor mount */
  })
  retry.addEventListener('click', () => void inlineDraft.then(draft => draft.save()))

  function makeREditor(parent, source, onChange, onRun) {
    const inputMode = new Compartment()
    const view = new EditorView({
      parent,
      doc: source,
      extensions: [
        inputMode.of(useVim ? vim() : []),
        drawSelection(),
        history(),
        keymap.of([{ key: 'Mod-Enter', run: () => { onRun(); return true } }, ...defaultKeymap, ...historyKeymap]),
        ...classroomRPresentation,
        EditorView.editorAttributes.of({ class: 'classroom-nb-r-source' }),
        EditorView.contentAttributes.of({ 'aria-label': 'R code' }),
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
        if (tableLibraryAvailable) {
          addSaveToLibrary(
            display,
            () => itemLibraries.get(questionId).addTable(table),
            async () => {
              const saved = await itemLibraries.get(questionId).addTable(table)
              if (saved?.markdown) await copyReferenceToClipboard(saved.markdown, `${saved.name} saved to the library — Markdown copied.`)
            },
          )
        }
        output.append(display)
        continue
      }
      const svg = result.data?.['image/svg+xml']
      if (svg) {
        const src = `data:image/svg+xml;base64,${utf8ToBase64(svg)}`
        const display = element('div', '', { className: 'classroom-nb-plot-output' })
        display.append(element('img', '', { src, alt: 'R plot', className: 'img-fluid' }))
        addSaveToLibrary(
          display,
          async () => {
            const library = itemLibraries.get(questionId)
            try { await library.addDataUrl(src, 'plot') }
            catch (error) { library.error(error.message) }
          },
          async () => {
            const library = itemLibraries.get(questionId)
            try {
              const saved = await library.addDataUrl(src, 'plot')
              if (saved) await copyReferenceToClipboard(classroomImageMarkdown(saved), `${saved.name} saved to the library — reference copied.`)
            } catch (error) { library.error(error.message) }
          },
        )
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
      addSaveToLibrary(
        display,
        async () => {
          const library = itemLibraries.get(questionId)
          try { await library.addDataUrl(src, 'plot') }
          catch (error) { library.error(error.message) }
        },
        async () => {
          const library = itemLibraries.get(questionId)
          try {
            const saved = await library.addDataUrl(src, 'plot')
            if (saved) await copyReferenceToClipboard(classroomImageMarkdown(saved), `${saved.name} saved to the library — reference copied.`)
          } catch (error) { library.error(error.message) }
        },
      )
      output.append(display)
    }
  }

  async function runInline({ question, id, source, output, button, stop, split, remove, merges, refreshPreview, templateBody, expectsAudio }) {
    if (inlineRunning) return
    inlineRunning = true
    button.disabled = true
    if (stop && engine.canInterrupt()) {
      stop.hidden = false
      stop.disabled = false
    }
    split.disabled = true
    remove.disabled = true
    for (const merge of merges) merge.disabled = true
    button.setAttribute('aria-busy', 'true')
    button.setAttribute('aria-label', 'Running')
    output.replaceChildren()
    let results
    const audioHandler = expectsAudio || /\bplayback\b/.test(source)
      ? (sampleRate, samples) => playQuestionAudio(question, templateBody, sampleRate, samples)
      : null
    try {
      results = await engine.run(question, source, audioHandler)
    } catch (error) {
      results = [{ text: error.message }]
    }
    try {
      renderInlineResults(question, output, results)
      await localRuns(question, id, { source, results })
      // This device has it either way; another one will say the code has to be run there.
      void adapter.saveRun?.(question, id, { source, results }).catch(error => console.warn(error.message))
    } catch (error) {
      itemLibraries.get(question).error(`This browser could not save the R output for reload: ${error.message}`)
    } finally {
      button.removeAttribute('aria-busy')
      button.setAttribute('aria-label', 'Run')
      button.disabled = false
      if (stop) {
        stop.hidden = true
        stop.disabled = false
      }
      split.disabled = false
      remove.disabled = false
      for (const merge of merges) merge.disabled = false
      inlineRunning = false
      refreshPreview()
    }
  }

  // A picture put beside the document in an editor is in the draft, not in the page's library.
  const inFolder = path => Boolean(adapter.resourceUrl) && !/^(?:[a-z][a-z0-9+.-]*:|[/#])/i.test(path) && !path.split('/').includes('..')
  function pictures(photos) {
    const library = new Map(photos.filter(photo => photo.kind !== 'pdf').map(photo => [photo.path, photo.url]))
    return { has: path => library.has(path) || inFolder(path), get: path => library.get(path) || (inFolder(path) ? path : undefined) }
  }

  function renderPreviewWithPdfs(source, photos) {
    const pdfMap = new Map(photos.filter(item => item.kind === 'pdf' && !item.removed).map(item => [item.path, item]))
    const tokens = []
    const scrubbed = source.replace(
      /<embed\b[^>]*?\bsrc\s*=\s*(["'])([^"']+\.pdf)\1[^>]*>/gi,
      (match, _quote, path) => {
        const pdf = pdfMap.get(path) || (inFolder(path) && { path: plainPath(path), name: plainPath(path), url: path })
        if (!pdf) return match
        const token = `TLDA_PDF_EMBED_${tokens.length}_END`
        tokens.push({ token, pdf })
        return `\n\n${token}\n\n`
      },
    )
    const renderer = {
      render: text => markdownPreview.render(classroomRAnnotationMarkdown(text, markdownPreview), {
        photos: pictures(photos),
      }),
    }
    let html = renderMarkdownMathWith(scrubbed, true, renderer)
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

  for (const { id: questionId, question, template } of questions) {
    if (question) question.dataset.classroomNbQuestion = ''
    template.dataset.classroomNbQuestion = ''
    const templateBody = template.querySelector('.callout-body') || template
    const title = template.querySelector('.callout-title-container')
    if (title) title.textContent = 'Answer'
    template.removeAttribute('title')

    // Hide any native Quarto Live exercise cells & capture setup scripts.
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

    // Replace static rendered template content inside `.callout-answer` with the live editor.
    templateBody.replaceChildren()

    const expectsAudio = Boolean(question?.querySelector('audio'))
    if (expectsAudio) {
      const player = element('audio', '', { controls: true, preload: 'metadata' })
      player.setAttribute('aria-label', 'Transformed result')
      const wrap = element('div', '', { className: 'classroom-nb-audio-result' })
      wrap.append(player)
      templateBody.append(wrap)
      audioPlayers.set(questionId, { player, url: null })
    }

    const form = element('section', '', { className: 'classroom-nb-draft' })
    const label = element('label', 'Answer', { id: `classroom-nb-label-${questionId}`, className: 'visually-hidden' })
    const answer = element('div', '', { className: 'classroom-nb-answer-editor' })
    const renderedAnswer = element('div', '', { className: 'classroom-nb-answer-preview', hidden: true })
    const switchMode = element('button', 'Preview', { type: 'button', className: 'btn btn-sm btn-outline-secondary classroom-nb-quiet-control' })
    const answerButtons = element('div', '', { className: 'classroom-nb-answer-buttons' })
    answerButtons.append(switchMode, vimButton())
    const header = template.querySelector('.callout-header')
    if (header) header.append(answerButtons)
    else form.append(answerButtons)

    const photoActions = element('div', '', { className: 'classroom-nb-photo-actions' })
    const tray = element('div', '', { className: 'classroom-nb-photo-tray' })
    tray.setAttribute('aria-label', 'Library for this question')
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
          renderedAnswer.textContent = 'Your answer will appear here.'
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

    async function saveCropPayload(payload, { insert = false, copyReference = false } = {}) {
      const id = crypto.randomUUID()
      const parentId = payload.meta?.parentId || null
      const priorVersions = parentId
        ? photos
          .filter(candidate => candidate.meta?.parentId === parentId)
          .map(candidate => Number(candidate.meta?.version) || 1)
        : []
      const nextVersion = priorVersions.length ? Math.max(...priorVersions) + 1 : 1
      const meta = payload.meta
        ? { ...payload.meta, version: nextVersion }
        : null
      const updated = await adapter.addMedia(questionId, {
        id,
        kind: payload.kind,
        data: payload.data,
        meta,
      })
      renderLibrary(updated)
      const saved = updated.photos?.find(candidate => candidate.id === id)
      if (copyReference && saved) {
        await copyReferenceToClipboard(
          classroomImageMarkdown(saved),
          `${saved.name} saved to the library — reference copied.`,
        )
      } else {
        libraryStatus.textContent = saved ? `${saved.name} saved to the library.` : 'Crop saved to the library.'
      }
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
      if (!photo) return null
      return {
        pos: node.from,
        above: true,
        create: () => ({ dom: element('img', '', { src: photo.url, alt: photo.name, className: 'classroom-nb-image-tooltip' }) }),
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

    void inlineDraft.then(draft => {
      inlineEditor = mountClassroomInlineQmdEditor({
        parent: answer,
        question: questionId,
        read: () => draft.document,
        change: document => draft.update(document),
        makeR: makeREditor,
        runR: options => runInline({ ...options, refreshPreview: updatePreview, templateBody, expectsAudio }),
        stopR: () => engine.interrupt(),
        async restoreR({ question: q, id, source, output, isCurrent }) {
          const [saved] = await Promise.all([lastRun(q, id, source), initialLibrary])
          if (!isCurrent()) return
          if (saved?.source === source) renderInlineResults(q, output, saved.results)
          else if (adapter.readRun && /^\s*[^#\s]/m.test(source)) {
            output.replaceChildren(element('p', saved ? 'This code has changed since it was run. Run it again to see the result.' : 'Run this to see the result here.', { className: 'classroom-nb-not-run' }))
          } else return
          updatePreview()
        },
        showError: showItemError,
        extensions: proseExtensions,
        insertPanel: { menu: insertMenu, photoActions, photoTray: tray },
      })
      editor = inlineEditor.view
      inlineEditors.set(questionId, inlineEditor)
      if (navigationQuestion === questionId) inlineEditor.selectInsert()
    }).catch(error => showItemError(error.message))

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
    answerPhotos.set(questionId, () => photos)

    async function addTable(markdownText) {
      if (markdownText.length > CLASSROOM_TABLE_LIMIT) {
        showItemError('This table is too large to save. Try a smaller slice.')
        return null
      }
      const id = crypto.randomUUID()
      queuedAttachments.push({ id, data: markdownText, kind: 'table' })
      await flushLibraryQueue()
      return tables.find(item => item.id === id) || null
    }

    async function addDataUrl(dataUrl, kind, meta = null) {
      const id = crypto.randomUUID()
      queuedAttachments.push({ id, data: dataUrl, kind, ...(meta ? { meta } : {}) })
      await flushLibraryQueue()
      return photos.find(item => item.id === id) || null
    }

    itemLibraries.set(questionId, { addFile, addDataUrl, addTable, error: showItemError })
  }

  if (phone) {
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
      navigationQuestion = questions[index].id
      inlineEditors.get(navigationQuestion)?.selectInsert()
      questions.forEach(({ question, template }, i) => {
        if (question) question.hidden = i !== index
        template.hidden = i !== index
      })
      previous.disabled = index === 0
      next.disabled = index === questions.length - 1
      position.textContent = `Question ${index + 1} of ${questions.length}`
      nav.scrollIntoView({ block: 'start' })
    }
    previous.addEventListener('click', () => show(index - 1))
    next.addEventListener('click', () => show(index + 1))
    show(0)
  } else {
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

  // Code run on another device while this page was open.
  const runsSeen = new Map()
  async function lookForRuns() {
    const waiting = [...inlineEditors].flatMap(([id, editor]) => editor.waiting().map(cell => ({ editor, cell, key: `${id}.${cell}` })))
    if (!adapter.listRuns || !waiting.length) return
    const runs = await adapter.listRuns()
    for (const { editor, cell, key } of waiting) {
      if (!runs[key] || runs[key] === runsSeen.get(key)) continue
      runsSeen.set(key, runs[key])
      editor.lookAgain(cell)
    }
  }

  async function refresh() {
    await inlineDraft.then(draft => draft.refresh?.()).then(lookForRuns).catch(error => console.warn(error.message))
    try {
      const data = await adapter.listLibrary()
      tableLibraryAvailable = data.tableLibrary !== false
      libraryRemovalAvailable = data.libraryRemoval !== false
      const byQuestion = data.questions || {}
      for (const [id, render] of answerControls) render(byQuestion[id] || {})
    } catch (error) {
      // Retain the displayed library and retry on the next refresh.
      console.warn(error.message)
    }
  }
  const pollIntervalMs = Number(adapter.capabilities?.pollIntervalMs) || 0
  if (pollIntervalMs > 0) {
    window.addEventListener('focus', refresh)
    setInterval(refresh, pollIntervalMs)
  }
  initialLibrary = refresh()

  return { adapter, engine, refresh, questions }
}
