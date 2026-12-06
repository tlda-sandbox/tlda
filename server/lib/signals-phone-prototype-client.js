import { Annotation, Compartment, StateEffect, StateField, Transaction } from '@codemirror/state'
import { autocompletion } from '@codemirror/autocomplete'
import { drawSelection, EditorView, keymap, showTooltip } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { defaultHighlightStyle, ensureSyntaxTree, StreamLanguage, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { r } from '@codemirror/legacy-modes/mode/r'
import { vim } from '@replit/codemirror-vim'
import MarkdownIt from 'markdown-it'
import { renderMarkdownMathWith } from '../../src/renderMarkdownMath'
import vimLogo from './signals-vim-logo.png'
import { mountSignalsNotebook } from './signals-notebook-view'
import { mountSignalsInlineQmdEditor, mountSignalsInsertPanel } from './signals-inline-qmd-editor'
import { signalsImageAttributes, signalsImageCssWidth } from './signals-image-width.mjs'
import { signalsImageLinked, signalsLinkedImageMessage } from './signals-library-links.mjs'
import { openNotebookDraft, openSignalsRunCache } from './signals-notebook-save'
import { signalsNotebookR } from './signals-notebook-r'
import { signalsTableLimit } from './signals-result-table.mjs'
import { connectSignalsRNotes, signalsRAnnotationMarkdown, signalsRPresentation, signalsRPreview } from './signals-r-presentation'
import { signalsImageMarkdown, stripSignalsAnswerPlaceholders } from './signals-qmd-chunks.mjs'

(() => {
  const base = new URL('.', document.currentScript.src)
  const phone = new URL(location.href).searchParams.has('phone')
  const mode = new URL(location.href).searchParams
  const inline = mode.get('inline')
  const notebook = !inline && mode.has('notebook')
  const questions = [...document.querySelectorAll('[id^="exr-signal-"]')]
    .map(question => ({ question, template: document.getElementById(`ans-${question.id}`) }))
    .filter(({ template }) => template?.classList.contains('callout-answer'))
  const style = document.createElement('style')
  style.textContent = `
    [data-signals-question][hidden] { display: none !important; }
    .signals-draft { position: relative; padding-block: 1rem; display: grid; gap: .65rem; }
    .signals-answer-editor { border: 1px solid var(--bs-border-color, #999); border-radius: .35rem; }
    .signals-answer-editor:focus-within { border-color: var(--bs-primary, #355b86); }
    .signals-answer-preview { border: 1px solid var(--bs-border-color, #999); border-radius: .35rem;
      min-block-size: 9rem; padding: .65rem; overflow-wrap: anywhere; }
    .signals-answer-preview .katex-display { overflow: auto hidden; }
    .callout-header:has(> .signals-answer-buttons) { align-items: center; }
    .signals-answer-buttons { display: flex; flex: none; align-items: center; gap: .35rem; margin-inline-start: auto; }
    .signals-answer-buttons .signals-quiet-control { border-color: transparent; color: var(--bs-secondary-color, #526578);
      background: transparent; }
    .signals-answer-buttons .signals-quiet-control:hover, .signals-answer-buttons .signals-quiet-control:focus-visible {
      border-color: var(--bs-border-color, #aaa); background: var(--bs-tertiary-bg, #f5f6f7); color: var(--bs-body-color, #18253d); }
    .signals-vim-toggle { display: inline-flex; align-items: center; gap: .35rem; min-block-size: 36px;
      transition-property: color, border-color, box-shadow; }
    .signals-answer-buttons .signals-vim-toggle:is(:hover, :focus, :active) { background: transparent; }
    .signals-vim-toggle img { inline-size: 20px; block-size: 20px; filter: grayscale(1); }
    .signals-vim-toggle[aria-pressed="false"] img { opacity: .7; }
    .signals-native-r[hidden], .signals-vim-r[hidden] { display: none !important; }
    .signals-vim-r { min-block-size: 8rem; }
    .signals-draft-photo { display: block; max-inline-size: 100%; max-block-size: 18rem; object-fit: contain; }
    .signals-draft-photo[hidden] { display: none; }
    .signals-preview-image { display: block; inline-size: fit-content; max-inline-size: 100%; }
    .signals-preview-image .signals-draft-photo { inline-size: 100%; }
    .signals-image-size { position: absolute; z-index: 1; inset-block-start: 2.5rem; inset-inline-start: 0;
      padding: .55rem; border: 1px solid var(--bs-border-color, #aaa); border-radius: .35rem;
      background: var(--bs-body-bg, white); color: var(--bs-body-color, #18253d); }
    .signals-image-size:not([hidden]) { display: grid; gap: .3rem; inline-size: 12rem; max-inline-size: 65vw; }
    .signals-image-tooltip { display: block; max-inline-size: min(16rem, 75vw); max-block-size: 11rem;
      object-fit: contain; background: var(--bs-body-bg, white); }
    .signals-photo-tray { display: flex; flex-wrap: wrap; gap: .75rem; }
    .signals-photo-tray figure { inline-size: 9rem; margin: 0; }
    .signals-photo-tray img { inline-size: 100%; block-size: 6rem; object-fit: contain;
      background: var(--bs-secondary-bg, #eee); border-radius: .25rem; }
    .signals-photo-tray figcaption { display: flex; justify-content: space-between; align-items: center; gap: .3rem; padding-block: .25rem; }
    .signals-media-tile { position: relative; min-inline-size: 0; }
    .signals-media-actions { position: absolute; inset-block-start: .25rem; inset-inline-end: .25rem;
      display: flex; gap: .2rem; opacity: 0; pointer-events: none; }
    .signals-media-tile:hover > .signals-media-actions,
    .signals-media-tile:focus-within > .signals-media-actions,
    .signals-media-actions:has(.signals-copy-feedback) { opacity: 1; pointer-events: auto; }
    .signals-media-actions button { min-inline-size: 2rem; min-block-size: 2rem; padding: .2rem;
      background: var(--bs-body-bg, white); color: var(--bs-body-color, #18253d); }
    .signals-media-actions .signals-copy-success { color: var(--bs-success-text-emphasis, #146340); }
    .signals-media-actions .signals-copy-error { color: var(--bs-danger-text-emphasis, #a72a38); }
    .code-copy-button-tooltip { display: none !important; }
    @media (hover: none) { .signals-media-actions { opacity: 1; pointer-events: auto; } }
    .signals-plot-output, .signals-result-table { inline-size: fit-content; max-inline-size: 100%; }
    .signals-draft .cm-focused .cm-cursorLayer:not(.cm-vimCursorLayer) .cm-cursor {
      border-left: 2px solid var(--bs-body-color, #18253d); }
    .signals-inline-r-chunk .cm-focused > .cm-scroller:not(.cm-vimMode) > .cm-cursorLayer:not(.cm-vimCursorLayer) {
      display: block; }
    .signals-table { max-inline-size: 100%; overflow-x: auto; }
    .signals-table table { border-collapse: collapse; border-block: 2px solid var(--bs-border-color, #999); }
    .signals-table th, .signals-table td { padding: .28rem .6rem; border-block-end: 1px solid var(--bs-border-color, #ddd); }
    .signals-table th { background: var(--bs-secondary-bg, #eee); }
    .signals-photo-tray .signals-table-tile { min-inline-size: 0; grid-column: 1 / -1; }
    .signals-table-tile > .signals-media-tile { inline-size: fit-content; max-inline-size: 100%; }
    .signals-table-tile .signals-table { max-block-size: 6rem; overflow: auto; font-size: .8rem; }
    .signals-table-tile table { min-inline-size: 6.65rem; }
    .signals-notebook-native[hidden] { display: none !important; }
    .signals-notebook-cell { margin-block: .75rem; }
    .signals-notebook-controls, .signals-notebook-toolbar { display: flex; flex-wrap: wrap; gap: .35rem; }
    .signals-notebook-toolbar p { flex-basis: 100%; margin: 0; }
    .signals-inline-r-chunk { display: grid; gap: .15rem; margin-block: .65rem; }
    .signals-inline-r-content { min-inline-size: 0; border-block: 1px solid var(--bs-border-color, #dfe2e6); padding-block: .3rem; }
    .signals-inline-r-actions { display: flex; justify-content: flex-end; gap: .15rem; }
    .signals-inline-r-actions > button { border-color: transparent; padding-block: 0; }
    .signals-inline-r-actions > button[hidden] { display: none !important; }
    .signals-inline-r-actions > button[aria-busy="true"] { opacity: .45; }
    .signals-inline-r-actions > button:hover, .signals-inline-r-actions > button:focus-visible {
      border-color: var(--bs-border-color, #aaa); background: var(--bs-tertiary-bg, #f5f6f7); color: var(--bs-body-color, #18253d); }
    .signals-inline-r-chunk .cm-editor { background: transparent; color: inherit; }
    .signals-inline-r-chunk .cm-gutters { background: transparent; color: var(--bs-secondary-color, #526578); border-right: 0; }
    .signals-r-output { max-block-size: min(24rem, 50vh); overflow: auto; }
    .signals-r-output-panel:has(.signals-r-output-content:empty), .signals-r-more-output[hidden] { display: none; }
    .signals-r-more-output { display: flex; align-items: center; gap: .35rem; margin: .25rem auto 0;
      color: var(--bs-secondary-color, #526578); border-color: transparent; }
    .signals-answer-feedback { position: fixed; z-index: 110; inset-inline-start: 1rem;
      inset-block-end: max(1rem, env(safe-area-inset-bottom)); display: grid; gap: .4rem;
      max-inline-size: min(calc(100vw - 5.25rem), 26rem); }
    .signals-answer-feedback-item:not(.visually-hidden) { padding: .55rem .7rem; background: var(--bs-body-bg, white);
      color: var(--bs-body-color, #18253d); border: 1px solid var(--bs-border-color, #aaa); border-radius: .4rem;
      box-shadow: 0 .15rem .6rem #0002; }
    .signals-answer-feedback-item output { display: block; }
    .signals-answer-feedback-item button:not([hidden]) { margin: .35rem .35rem 0 0; }
    .signals-insert-panel { position: fixed; inset-inline-end: max(1rem, env(safe-area-inset-right));
      inset-block-end: max(1rem, env(safe-area-inset-bottom)); z-index: 105; }
    .signals-insert-panel > summary { display: grid; place-items: center; inline-size: 2.8rem; block-size: 2.8rem;
      border: 1px solid var(--bs-border-color, #aaa); border-radius: 50%; cursor: pointer; list-style: none;
      background: var(--bs-body-bg, white); color: inherit; font-size: 1.65rem; line-height: 1;
      box-shadow: 0 .15rem .6rem #0002; }
    .signals-insert-panel > summary::-webkit-details-marker { display: none; }
    .signals-insert-panel > summary:hover, .signals-insert-panel[open] > summary {
      background: var(--bs-secondary-bg, #eee); }
    .signals-insert-drawer { position: absolute; inset-inline-end: 0; inset-block-end: calc(100% + .4rem);
      inline-size: min(15rem, calc(100vw - 2rem)); padding: .55rem; border: 1px solid var(--bs-border-color, #aaa);
      border-radius: .5rem; background: var(--bs-body-bg, white);
      box-shadow: 0 .15rem .6rem #0001; max-block-size: 65vh; overflow: auto; }
    .signals-insert-actions { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
    .signals-r-insert-logo { inline-size: 1.5rem; block-size: 1.25rem; object-fit: contain; filter: grayscale(1); opacity: .8; }
    .signals-insert-drawer .signals-photo-tray:empty { display: none; }
    .signals-insert-drawer .signals-photo-tray:not(:empty) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .4rem; }
    .signals-insert-drawer .signals-photo-tray figure { inline-size: auto; }
    .signals-insert-drawer .signals-photo-tray img { block-size: 4.5rem; }
    .signals-insert-drawer .signals-photo-tray figcaption { flex-wrap: wrap; }
    @media (min-width: 900px) {
      .signals-insert-drawer { inline-size: min(22rem, calc(100vw - 2rem)); padding: .75rem; }
      .signals-insert-drawer .signals-photo-tray:not(:empty) { grid-template-columns: repeat(3, minmax(0, 1fr)); gap: .55rem; }
      .signals-insert-drawer .signals-photo-tray img { block-size: 5.6rem; }
    }
    .signals-r-source .tok-keyword, .signals-r-preview .tok-keyword { color: #463a99; font-weight: 650; }
    .signals-r-source .tok-string, .signals-r-preview .tok-string { color: #186049; }
    .signals-r-source .tok-number, .signals-r-source .tok-atom,
    .signals-r-preview .tok-number, .signals-r-preview .tok-atom { color: #a33231; }
    .signals-r-source .tok-operator, .signals-r-preview .tok-operator { color: #704886; }
    .signals-r-source .tok-comment, .signals-r-preview .tok-comment { color: #526578; font-style: italic; }
    .signals-r-source .signals-r-call, .signals-r-preview .signals-r-call { color: #174ca1; }
    .signals-r-source .signals-r-note-comment { float: inline-end; margin-inline-start: 1em;
      background: var(--bs-warning-bg-subtle, #fef3cc); font-style: normal; }
    .signals-r-preview { border-block: 1px solid var(--bs-border-color, #dfe2e6); margin-block: .8rem; }
    .signals-r-preview pre { margin: 0; padding: .45rem 0; overflow-x: auto; }
    .signals-r-preview-output { border-block-start: 1px solid var(--bs-border-color, #dfe2e6); padding: .4rem .65rem; }
    .signals-r-preview-line { display: flex; min-inline-size: max-content; padding-inline-end: .8rem; }
    .signals-r-preview-source { flex: 1; }
    .signals-r-preview-number { display: inline-block; min-inline-size: 2.7em; padding-inline: .4em .75em;
      color: var(--bs-secondary-color, #58636c); text-align: end; user-select: none; flex: none; }
    .signals-r-note-marker { display: inline-grid; place-items: center; min-inline-size: 1.45em;
      border: 1px solid var(--bs-border-color, #aaa); border-radius: 999px; font-size: .8em; line-height: 1.35;
      background: var(--bs-secondary-bg, #eceff1); color: inherit; vertical-align: middle; }
    .signals-r-preview-notes li:has(button)::marker { content: ''; }
    .signals-r-preview-notes button { margin-inline-end: .45em; }
    .signals-r-note-marker[aria-pressed="true"], .signals-r-preview-selected { background: var(--bs-warning-bg-subtle, #fef3cc); }
    .signals-draft label { display: block; }
    .signals-photo-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
    .signals-photo-action { display: inline-grid; place-items: center; min-inline-size: 44px; min-block-size: 44px;
      padding: 0; border: 1px solid transparent; background: transparent; color: inherit; font-size: 1.2rem; }
    .signals-photo-action:hover, .signals-photo-action:focus-visible {
      background: var(--bs-secondary-bg, #eee); border-color: var(--bs-border-color, #aaa); }
    .signals-navigation { position: sticky; top: var(--quarto-header-height, 0); z-index: 100; margin-block: .75rem; padding: .65rem;
      display: flex; align-items: center; gap: .6rem; background: var(--bs-body-bg, white); border-bottom: 1px solid currentColor; }
    .signals-qr { inline-size: 150px; max-inline-size: 100%; display: block; }
    .signals-transfer { display: flex; align-items: center; gap: .75rem; margin-block: .75rem; }
    .signals-audio-result audio { max-inline-size: 100%; }
  `
  document.head.append(style)

  const fromServer = Annotation.define()
  const markdownPreview = new MarkdownIt({ html: false })
  markdownPreview.inline.ruler.before('text', 'signals_image_width', (state, silent) => {
    if (silent || state.pending || state.src[state.pos] !== '{') return false
    const image = state.tokens.at(-1)
    if (image?.type !== 'image' || !state.env.photos?.has(image.attrGet('src'))) return false
    const attributes = signalsImageAttributes(state.src.slice(state.pos, state.posMax))
    const width = signalsImageCssWidth(attributes?.width?.value)
    if (!width) return false
    image.attrSet('style', `width:${width}`)
    state.pos += attributes.text.length
    return true
  })
  markdownPreview.renderer.rules.table_open = () => '<div class="signals-table"><table>\n'
  markdownPreview.renderer.rules.table_close = () => '</table></div>\n'
  const renderFence = markdownPreview.renderer.rules.fence
  markdownPreview.renderer.rules.fence = (tokens, index, options, env, renderer) => {
    const token = tokens[index]
    if (/^\{?(?:r|webr)(?:[\s,}]|$)/.test(token.info.trim())) return signalsRPreview(token, markdownPreview.utils.escapeHtml)
    return renderFence(tokens, index, options, env, renderer)
  }
  const renderImage = markdownPreview.renderer.rules.image
  markdownPreview.renderer.rules.image = (tokens, index, options, env, renderer) => {
    const image = tokens[index]
    const path = image.attrGet('src')
    const url = env.photos?.get(path)
    if (!url) return markdownPreview.utils.escapeHtml(image.content)
    image.attrSet('src', url)
    image.attrSet('class', 'signals-draft-photo')
    image.attrSet('data-signals-image', path)
    return renderImage(tokens, index, options, env, renderer)
  }
  const vimControls = []
  let useVim = false
  try { useVim = localStorage.getItem('signals-prototype-vim') === 'true' } catch {
    // Restricted browsers can still use the in-memory Vim setting.
  }
  const runtime = [...document.querySelectorAll('script[src]')].find(script => script.src.endsWith('/live-runtime.js'))
  const quartoLive = runtime ? import(runtime.src) : Promise.reject(new Error('The Quarto Live runtime is missing.'))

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

  function element(tag, text, properties = {}) {
    const node = Object.assign(document.createElement(tag), properties)
    if (text) node.textContent = text
    return node
  }

  function mediaAction(title, label, icon, action) {
    const button = element('button', '', { type: 'button', className: 'btn btn-sm btn-outline-secondary', title })
    button.append(element('span', '', { className: `bi bi-${icon}` }))
    button.setAttribute('aria-label', label)
    button.addEventListener('click', action)
    return button
  }

  function setMediaActions(tile, ...buttons) {
    tile.classList.add('signals-media-tile')
    const actions = element('div', '', { className: 'signals-media-actions' })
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
    const button = element('button', '', { type: 'button', className: 'btn btn-sm btn-outline-secondary signals-quiet-control signals-vim-toggle', title: 'Vim mode for all answers' })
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
      try { localStorage.setItem('signals-prototype-vim', String(useVim)) } catch {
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

  void quartoLive.then(({ WebRExerciseEditor }) => {
    const render = WebRExerciseEditor.prototype.render
    WebRExerciseEditor.prototype.render = function () {
      const card = render.call(this)
      if (!['signal-sampling-r', 'signal-audio-r'].includes(this.options.exercise)) return card
      const native = this.view
      native.dom.classList.add('signals-native-r')
      const mount = element('div', '', { className: 'signals-vim-r', hidden: true })
      native.dom.before(mount)
      const vimEditor = new EditorView({
        parent: mount,
        doc: native.state.doc.toString(),
        extensions: [
          vim(), history(), keymap.of([...defaultKeymap, ...historyKeymap, {
            key: 'Mod-Enter',
            run: () => {
              this.container.dispatchEvent(new CustomEvent('input', { detail: { commit: true } }))
              return true
            },
          }]),
          StreamLanguage.define(r),
          syntaxHighlighting(defaultHighlightStyle),
          autocompletion({ override: [context => this.doCompletion(context)] }),
          EditorView.contentAttributes.of({ 'aria-label': 'R code' }),
          EditorView.updateListener.of(update => {
            if (update.docChanged && !update.transactions.every(transaction => transaction.annotation(fromServer))) {
              const text = update.state.doc.toString()
              native.dispatch({ changes: { from: 0, to: native.state.doc.length, insert: text } })
            }
          }),
        ],
      })
      const setMode = enabled => {
        if (enabled) replaceEditorText(vimEditor, native.state.doc.toString())
        mount.hidden = !enabled
        native.dom.hidden = enabled
        if (enabled) vimEditor.requestMeasure()
      }
      setMode(useVim)
      vimControls.push(setMode)
      return card
    }
  }).catch(error => console.warn('Signals could not attach Vim to R:', error.message))

  async function request(path, options) {
    const response = await fetch(new URL(path, base), options)
    if (!response.ok) {
      const message = await response.json().catch(() => null)
      throw new Error(message?.error || `Draft request failed (HTTP ${response.status}).`)
    }
    return response.json()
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

  async function addTransformedPlayback(template) {
    const player = element('audio', '', { controls: true, preload: 'metadata' })
    player.setAttribute('aria-label', 'Transformed result')
    const status = element('output', 'Run the R cell to hear the transformed result.')
    status.value = 'Run the R cell to hear the transformed result.'
    status.setAttribute('aria-live', 'polite')
    const controls = element('div', '', { className: 'signals-audio-result' })
    controls.append(element('div', 'Transformed result'), player, element('br'), status)
    template.append(controls)
    let clipUrl = null
    let generation = 0
    try {
      const { WebREvaluator } = await quartoLive
      const process = WebREvaluator.prototype.process
      WebREvaluator.prototype.process = async function (...args) {
        if (this.options.exercise !== 'signal-audio-r' || !this.context.code) return process.apply(this, args)
        const current = ++generation
        if (clipUrl) {
          player.pause()
          player.removeAttribute('src')
          player.load()
          URL.revokeObjectURL(clipUrl)
          clipUrl = null
        }
        status.value = 'Waiting for the R result…'
        const asHtml = this.asHtml.bind(this)
        this.asHtml = async (...outputArgs) => {
          const output = await asHtml(...outputArgs)
          try {
            const result = await this.envManager.get('result')
            const audio = await (await this.shelter).evalR(
              'c(as.double(get("sample_rate", envir = result)), as.double(get("playback", envir = result, inherits = FALSE)))',
              { env: { result } }
            )
            const [sampleRate, ...waveform] = await audio.toArray()
            if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 ||
                !waveform.length || !waveform.every(Number.isFinite)) throw new Error('The R result is not a playable waveform.')
            if (current === generation) {
              clipUrl = URL.createObjectURL(waveformFile(waveform, sampleRate))
              player.src = clipUrl
              status.value = ''
            }
          } catch (error) {
            if (current === generation) status.value = error.message
          }
          return output
        }
        try {
          return await process.apply(this, args)
        } finally {
          if (current === generation && status.value === 'Waiting for the R result…') {
            status.value = 'Run the audio cell to produce a waveform.'
          }
        }
      }
    } catch (error) {
      status.value = `Transformed playback unavailable: ${error.message}`
    }
  }

  const answerControls = new Map()
  const imageLibrary = new Map()
  const notebookRegions = new Map()
  const notebookSetup = new Map()
  const inlineEditors = new Map()
  const insertMenu = inline ? mountSignalsInsertPanel(document.body) : null
  let navigationQuestion
  let notebookAudio
  let notebookAudioUrl
  const inlineEngine = inline ? signalsNotebookR(notebookSetup, { showTables: true }) : null
  let tableLibraryAvailable = false
  let libraryRemovalAvailable = false
  let initialLibrary
  const libraryStatus = element('div', '', { className: 'visually-hidden' })
  libraryStatus.setAttribute('role', 'status')
  const answerFeedback = element('div', '', { className: 'signals-answer-feedback' })
  document.body.append(libraryStatus, answerFeedback)
  function copyMediaAction(title, label, markdown, confirmation) {
    let timer
    const button = mediaAction(title, label, 'copy', async () => {
      let copied = false
      libraryStatus.textContent = ''
      try {
        await navigator.clipboard.writeText(markdown)
        copied = true
      } catch { /* The icon and accessible status report clipboard failure. */ }
      clearTimeout(timer)
      const icon = button.firstElementChild
      icon.className = copied ? 'bi bi-check-lg' : 'bi bi-exclamation-circle'
      libraryStatus.textContent = copied ? confirmation : 'The browser could not copy the Markdown.'
      button.classList.remove('signals-copy-success', 'signals-copy-error')
      button.classList.add('signals-copy-feedback', copied ? 'signals-copy-success' : 'signals-copy-error')
      timer = setTimeout(() => {
        icon.className = 'bi bi-copy'
        button.classList.remove('signals-copy-feedback', 'signals-copy-success', 'signals-copy-error')
      }, 1800)
    })
    return button
  }
  let inlineRunning = false
  let inlineDraft
  let inlineRuns
  if (inline && questions.length) {
    const toolbar = element('section', '', { className: 'signals-notebook-toolbar' })
    const status = element('output')
    status.setAttribute('aria-live', 'polite')
    const retry = element('button', 'Retry save', { type: 'button', className: 'btn btn-sm btn-outline-secondary', hidden: true })
    toolbar.append(status, retry)
    questions[0].question.before(toolbar)
    const endpoint = new URL(inline === 'qa' ? 'source/qa' : 'source/draft', base)
    inlineRuns = openSignalsRunCache(endpoint)
    inlineDraft = openNotebookDraft(endpoint, (message, canRetry) => {
      status.value = message
      retry.hidden = !canRetry
    }, stripSignalsAnswerPlaceholders)
    retry.addEventListener('click', () => void inlineDraft.then(draft => draft.save()))
  }

  function playNotebookAudio(sampleRate, waveform) {
    if (notebookAudioUrl) URL.revokeObjectURL(notebookAudioUrl)
    notebookAudioUrl = URL.createObjectURL(waveformFile(waveform, sampleRate))
    notebookAudio.src = notebookAudioUrl
  }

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
        ...signalsRPresentation,
        EditorView.editorAttributes.of({ class: 'signals-r-source' }),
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

  function renderInlineResults(question, output, results) {
    output.replaceChildren()
    for (const result of results) {
      const table = result.data?.['text/markdown']
      if (table) {
        const display = element('div', '', { className: 'signals-result-table' })
        display.innerHTML = markdownPreview.render(table)
        if (tableLibraryAvailable) addSaveToLibrary(display, () => imageLibrary.get(question).addTable(table))
        output.append(display)
        continue
      }
      const png = result.data?.['image/png']
      if (!png) {
        if (result.text) output.append(element('pre', result.text))
        continue
      }
      const src = `data:image/png;base64,${png}`
      const display = element('div', '', { className: 'signals-plot-output' })
      display.append(element('img', '', { src, alt: 'R plot', className: 'img-fluid' }))
      addSaveToLibrary(display, async () => {
        const library = imageLibrary.get(question)
        try { await library.add(await (await fetch(src)).blob(), 'plot') }
        catch (error) { library.error(error.message) }
      })
      output.append(display)
    }
  }

  async function runInline({ question, id, source, output, button, split, remove, merges, refreshPreview }) {
    if (inlineRunning) return
    inlineRunning = true
    button.disabled = true
    split.disabled = true
    remove.disabled = true
    for (const merge of merges) merge.disabled = true
    button.setAttribute('aria-busy', 'true')
    button.setAttribute('aria-label', 'Running')
    output.replaceChildren()
    let results
    try {
      results = await inlineEngine.run(question, source, question === 'exr-signal-audio' ? playNotebookAudio : null)
    } catch (error) {
      results = [{ text: error.message }]
    }
    try {
      renderInlineResults(question, output, results)
      await inlineRuns(question, id, { source, results })
    } catch (error) {
      imageLibrary.get(question).error(`This browser could not save the R output for reload: ${error.message}`)
    } finally {
      button.removeAttribute('aria-busy')
      button.setAttribute('aria-label', 'Run')
      button.disabled = false
      split.disabled = false
      remove.disabled = false
      for (const merge of merges) merge.disabled = false
      inlineRunning = false
      refreshPreview()
    }
  }
  const plotQuestions = new Map([
    ['signal-sampling-r', 'exr-signal-sampling'],
    ['signal-audio-r', 'exr-signal-audio'],
  ])
  void quartoLive.then(({ WebREvaluator }) => {
    const asHtml = WebREvaluator.prototype.asHtml
    WebREvaluator.prototype.asHtml = async function (...args) {
      const result = await asHtml.apply(this, args)
      const library = this.context.code && imageLibrary.get(plotQuestions.get(this.options.exercise))
      if (!library) return result
      const plots = result.querySelectorAll('.cell-output-webr > canvas.figure-img, img.cell-output-display[src^="data:image/png"]')
      for (const plot of plots) {
        const display = element('div', '', { className: 'signals-plot-output' })
        plot.replaceWith(display)
        display.append(plot)
        addSaveToLibrary(display, async () => {
          try {
            const image = plot instanceof HTMLCanvasElement
              ? await new Promise(resolve => plot.toBlob(resolve, 'image/png'))
              : await (await fetch(plot.src)).blob()
            if (!image) throw new Error('The plot could not be saved as PNG.')
            await library.add(image, 'plot')
          } catch (error) {
            library.error(error.message)
          }
        })
      }
      return result
    }
  }).catch(error => console.warn('Signals could not attach the plot library:', error.message))

  for (const { question, template } of questions) {
    question.dataset.signalsQuestion = ''
    template.dataset.signalsQuestion = ''
    const templateBody = template.querySelector('.callout-body') || template
    const title = template.querySelector('.callout-title-container')
    if (title) title.textContent = 'Answer'
    template.removeAttribute('title')
    const placeholder = templateBody.querySelector('p')
    if (placeholder?.textContent.trim() === '(your answer here)') placeholder.remove()
    const cells = new Set([...question.querySelectorAll('.exercise-cell[id^="webr-"], script[type^="exercise-setup-"]')]
      .map(cell => cell.closest('.cell')).filter(Boolean))
    const hasNotebook = notebook && ['exr-signal-sampling', 'exr-signal-audio'].includes(question.id)
    for (const cell of cells) {
      const settings = cell.querySelector('script[type^="webr-"][type$="-contents"]')
      if (settings) {
        const bytes = Uint8Array.from(atob(settings.textContent.trim()), char => char.charCodeAt(0))
        const block = JSON.parse(new TextDecoder().decode(bytes))
        block.attr.startover = false
        settings.textContent = btoa(Array.from(new TextEncoder().encode(JSON.stringify(block)), byte => String.fromCharCode(byte)).join(''))
      }
      if (hasNotebook || inline) {
        cell.classList.add('signals-notebook-native')
        cell.hidden = true
        const setup = cell.querySelector('script[type^="exercise-setup-"]')
        if (setup) {
          const bytes = Uint8Array.from(atob(setup.textContent.trim()), char => char.charCodeAt(0))
          notebookSetup.set(question.id, JSON.parse(new TextDecoder().decode(bytes)).code)
        }
      }
      templateBody.append(cell)
    }
    if (hasNotebook) {
      const root = element('div')
      templateBody.append(root)
      notebookRegions.set(question.id, { root })
    }
    if (question.id === 'exr-signal-audio') {
      if (hasNotebook || inline) {
        notebookAudio = element('audio', '', { controls: true, preload: 'metadata' })
        notebookAudio.setAttribute('aria-label', 'Transformed result')
        templateBody.append(notebookAudio)
      } else {
        void addTransformedPlayback(templateBody)
      }
    }
    const form = element('section', '', { className: 'signals-draft' })
    const label = element('label', 'Answer', { id: `signals-draft-label-${question.id}`, className: 'visually-hidden' })
    const answer = element('div', '', { className: 'signals-answer-editor' })
    const renderedAnswer = element('div', '', { className: 'signals-answer-preview', hidden: true })
    const switchMode = element('button', 'Preview', { type: 'button', className: 'btn btn-sm btn-outline-secondary signals-quiet-control' })
    const answerButtons = element('div', '', { className: 'signals-answer-buttons' })
    answerButtons.append(switchMode, vimButton())
    const header = template.querySelector('.callout-header')
    if (header) header.append(answerButtons)
    else form.append(answerButtons)
    const photoActions = element('div', '', { className: 'signals-photo-actions' })
    const tray = element('div', '', { className: 'signals-photo-tray' })
    tray.setAttribute('aria-label', 'Library for this question')
    const status = element('output')
    status.setAttribute('aria-live', 'polite')
    const retry = element('button', 'Retry', { type: 'button', className: 'btn btn-outline-secondary', hidden: true })
    const feedback = element('div', '', { className: 'signals-answer-feedback-item visually-hidden' })
    const dismiss = element('button', 'Dismiss', { type: 'button', className: 'btn btn-sm btn-outline-secondary', hidden: true })
    feedback.append(status, retry, dismiss)
    answerFeedback.append(feedback)
    let retryRequired = false
    function setAnswerStatus(message, { error = false, canRetry = false } = {}) {
      status.value = message
      feedback.classList.toggle('visually-hidden', !error)
      retry.hidden = !canRetry
      dismiss.hidden = !error || canRetry
    }
    const pending = {}
    const queuedAttachments = []
    let photos = []
    let tables = []
    let saving = false
    let timer
    let lastRevision = 0
    let editor
    let inlineEditor
    function enableImageResizing() {
      const doc = editor.state.doc
      const tree = ensureSyntaxTree(editor.state, doc.length)
      if (!tree) return
      const positions = new Map()
      tree.iterate({ enter(node) {
        if (node.name !== 'Image') return
        const url = node.node.getChild('URL')
        if (!url) return
        const path = doc.sliceString(url.from, url.to).replace(/^<(.*)>$/, '$1')
        if (!positions.has(path)) positions.set(path, [])
        positions.get(path).push(node.to)
      } })
      const images = renderedAnswer.querySelectorAll('img[data-signals-image]')
      for (const [path, positionsInSource] of positions) {
        const rendered = [...images].filter(image => image.dataset.signalsImage === path)
        if (rendered.length !== positionsInSource.length) continue
        rendered.forEach((image, index) => mountImageResizer(image, positionsInSource[index], index, doc))
      }
    }
    function mountImageResizer(image, position, index, doc) {
      const tile = element('span', '', { className: 'signals-preview-image' })
      tile.style.width = image.style.width
      image.style.removeProperty('width')
      image.replaceWith(tile)
      tile.append(image)
      const panel = element('span', '', { className: 'signals-image-size', hidden: true })
      const label = element('label')
      const value = element('span')
      const slider = element('input', '', { type: 'range', min: '10', max: '100' })
      label.append(value, slider)
      const apply = element('button', 'Apply', { type: 'button', className: 'btn btn-sm btn-outline-secondary' })
      panel.append(label, apply)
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
        const attributes = signalsImageAttributes(remainder)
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
        const resized = [...renderedAnswer.querySelectorAll('img[data-signals-image]')]
          .filter(candidate => candidate.dataset.signalsImage === image.dataset.signalsImage)[index]
        resized?.closest('.signals-preview-image')?.querySelector('button')?.focus()
      })
    }
    function updatePreview() {
      if (!renderedAnswer.hidden) {
        const value = editor?.state.doc.toString() || ''
        const renderer = { render: source => markdownPreview.render(signalsRAnnotationMarkdown(source, markdownPreview), {
          photos: new Map(photos.map(photo => [photo.path, photo.url])),
        }) }
        if (value.trim()) {
          renderedAnswer.innerHTML = renderMarkdownMathWith(value, true, renderer)
          connectSignalsRNotes(renderedAnswer)
          if (inline) enableImageResizing()
        } else {
          renderedAnswer.textContent = 'Your answer will appear here.'
        }
        inlineEditor?.renderOutputs(renderedAnswer)
      }
    }
    function insertMarkdown(markdown, block = false) {
      if (inline) {
        try { inlineEditor?.insertMarkdown(markdown, block); updatePreview() }
        catch (error) { showImageError(error.message) }
        return
      }
      const { from } = editor.state.selection.main
      editor.dispatch({ changes: { from, insert: markdown }, selection: { anchor: from + markdown.length } })
      if (!answer.hidden) editor.focus()
    }
    function removeLibraryAction(item, kind) {
      if (!libraryRemovalAvailable || !item.id) return []
      const button = mediaAction('Remove from library', `Remove ${item.name} from library`, 'trash3', async () => {
        const focused = document.activeElement === button
        const index = [...tray.children].indexOf(button.closest('figure'))
        button.disabled = true
        try {
          if (kind === 'image') {
            const source = inline ? (await inlineDraft).document : editor.state.doc.toString()
            if (signalsImageLinked(source, item.path, base.pathname.replace(/\/$/, ''))) {
              showImageError(signalsLinkedImageMessage(item.name))
              return
            }
          }
          const draft = await request(`drafts/${question.id}/library/${kind}/${encodeURIComponent(item.id)}`, { method: 'DELETE' })
          const restoreFocus = focused && [button, document.body].includes(document.activeElement)
          render(draft)
          libraryStatus.textContent = `${item.name} removed from the library.`
          if (restoreFocus) {
            const next = tray.children[Math.min(index, tray.children.length - 1)]?.querySelector('button')
              || document.querySelector('.signals-insert-panel summary') || photoActions.querySelector('button')
            next?.focus({ preventScroll: true })
          }
        } catch (error) { showImageError(error.message) }
        finally { button.disabled = false }
      })
      return [button]
    }
    function updateLibrary(nextPhotos, nextTables) {
      if (photos.length === nextPhotos.length && photos.every((photo, index) =>
        photo.url === nextPhotos[index].url && photo.removed === nextPhotos[index].removed) &&
          tables.length === nextTables.length && tables.every((table, index) => table.id === nextTables[index].id)) return
      photos = nextPhotos
      tables = nextTables
      const images = photos.filter(photo => !photo.removed).map(photo => {
        const tile = element('figure')
        const caption = element('figcaption', photo.name)
        const thumbnail = element('div')
        const imageMarkdown = signalsImageMarkdown(photo)
        thumbnail.append(element('img', '', { src: photo.url, alt: photo.name, loading: 'lazy' }))
        setMediaActions(thumbnail,
          copyMediaAction('Copy Markdown image link', `Copy Markdown image link for ${photo.name}`, imageMarkdown, 'Image link copied'),
          mediaAction('Insert at cursor', `Insert ${photo.name}`, 'input-cursor-text', () => insertMarkdown(imageMarkdown)),
          ...removeLibraryAction(photo, 'image'),
        )
        tile.append(thumbnail, caption)
        return tile
      })
      const tableTiles = tables.map(table => {
        const tile = element('figure', '', { className: 'signals-table-tile' })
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
      tray.replaceChildren(...images, ...tableTiles)
      updatePreview()
    }
    const render = draft => {
      if ((draft.revision || 0) < lastRevision) return
      lastRevision = draft.revision || 0
      const nextText = draft.text || ''
      if (!inline && !Object.hasOwn(pending, 'text') && editor.state.doc.toString() !== nextText) {
        replaceEditorText(editor, nextText)
        updatePreview()
      }
      updateLibrary(draft.photos || [], inline ? draft.tables || [] : [])
    }
    const hasChanges = () => Object.keys(pending).length > 0 || queuedAttachments.length > 0
    async function save() {
      if (saving || !hasChanges()) return
      clearTimeout(timer)
      saving = true
      retryRequired = false
      setAnswerStatus('Saving…')
      const sent = { ...pending }
      if (queuedAttachments.length) sent.attachment = queuedAttachments[0]
      try {
        const draft = await request(`drafts/${question.id}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sent),
        })
        for (const [key, value] of Object.entries(sent)) if (pending[key] === value) delete pending[key]
        if (sent.attachment) queuedAttachments.shift()
        render(draft)
        setAnswerStatus(hasChanges() ? 'Saving…' : 'Saved')
      } catch (error) {
        retryRequired = true
        setAnswerStatus(error.message, { error: true, canRetry: true })
      } finally {
        saving = false
        if (retryRequired || !hasChanges()) return
        void save()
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
        create: () => ({ dom: element('img', '', { src: photo.url, alt: photo.name, className: 'signals-image-tooltip' }) }),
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
    if (inline) {
      void inlineDraft.then(draft => {
        inlineEditor = mountSignalsInlineQmdEditor({
          parent: answer,
          question: question.id,
          read: () => draft.document,
          change: document => draft.update(document),
          makeR: makeREditor,
          runR: options => runInline({ ...options, refreshPreview: updatePreview }),
          async restoreR({ question, id, source, output, isCurrent }) {
            const [saved] = await Promise.all([inlineRuns(question, id), initialLibrary])
            if (saved?.source === source && isCurrent()) {
              renderInlineResults(question, output, saved.results)
              updatePreview()
            }
          },
          showError: showImageError,
          extensions: proseExtensions,
          insertPanel: { menu: insertMenu, photoActions, photoTray: tray },
        })
        editor = inlineEditor.view
        inlineEditors.set(question.id, inlineEditor)
        if (navigationQuestion === question.id) inlineEditor.selectInsert()
      }).catch(error => showImageError(error.message))
    } else {
      editor = new EditorView({
        parent: answer,
        extensions: [
          ...proseExtensions,
          EditorView.updateListener.of(update => {
            if (!update.docChanged || update.transactions.every(transaction => transaction.annotation(fromServer))) return
            pending.text = update.state.doc.toString()
            updatePreview()
            setAnswerStatus('Saving…')
            clearTimeout(timer)
            timer = setTimeout(save, 350)
          }),
          EditorView.domEventHandlers({ blur: () => { void save() } }),
        ],
      })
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
    retry.addEventListener('click', () => void save())
    dismiss.addEventListener('click', () => {
      feedback.classList.add('visually-hidden')
      dismiss.hidden = true
      switchMode.focus({ preventScroll: true })
    })
    async function addImage(file, kind) {
      if (file.size > 8 * 1024 * 1024) {
        showImageError(kind === 'plot' ? 'The rendered plot exceeds 8 MB.' : 'Choose a photo under 8 MB.')
        return
      }
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result)
        reader.onerror = () => reject(new Error('The image could not be read.'))
        reader.readAsDataURL(file)
      })
      queuedAttachments.push({ id: crypto.randomUUID(), data, kind })
      await save()
    }
    function showImageError(message) {
      setAnswerStatus(message, { error: true, canRetry: retryRequired })
    }
    function selectPhoto(event) {
      const photo = event.currentTarget
      const file = photo.files?.[0]
      if (!file) return
      photo.value = ''
      void addImage(file, 'photo').catch(error => showImageError(error.message))
    }
    function addPhotoAction(title, icon, openCamera = false) {
      const input = element('input', '', { type: 'file', accept: 'image/*', hidden: true })
      if (openCamera) input.setAttribute('capture', 'environment')
      input.addEventListener('change', selectPhoto)
      const button = element('button', '', { type: 'button', className: 'btn signals-photo-action', title })
      button.setAttribute('aria-label', title)
      const glyph = element('span', '', { className: `bi bi-${icon}` })
      glyph.setAttribute('aria-hidden', 'true')
      button.append(glyph)
      button.addEventListener('click', () => input.click())
      photoActions.append(button, input)
    }
    if (phone) addPhotoAction('Take photo', 'camera', true)
    addPhotoAction('Choose photo', 'image')
    vimControls.push(enabled => {
      editor?.dispatch({ effects: inputMode.reconfigure(enabled ? vim() : []) })
    })
    if (inline) template.addEventListener('pointerdown', () => inlineEditor?.selectInsert())
    form.append(label, answer, renderedAnswer,
      ...(inline ? [] : [photoActions, tray]))
    templateBody.append(form)
    answerControls.set(question.id, render)
    function addTable(markdown) {
      if (markdown.length > signalsTableLimit) {
        showImageError('This table is too large to save. Try a smaller slice.')
        return
      }
      queuedAttachments.push({ id: crypto.randomUUID(), data: markdown, kind: 'table' })
      return save()
    }
    imageLibrary.set(question.id, { add: addImage, addTable, error: showImageError })
  }

  if (notebookRegions.size) {
    const toolbar = element('section', '', { className: 'signals-notebook-toolbar' })
    questions[0].question.before(toolbar)
    void mountSignalsNotebook({
      endpoint: new URL('notebook', base),
      regions: notebookRegions,
      toolbar,
      element,
      setupByQuestion: notebookSetup,
      addPlot: (question, file) => imageLibrary.get(question).add(file, 'plot'),
      playAudio: playNotebookAudio,
      makeEditor: makeREditor,
    }).catch(error => toolbar.append(element('p', error.message)))
  }

  if (phone && questions.length) {
    const nav = element('nav', '', { className: 'signals-navigation' })
    nav.setAttribute('aria-label', 'Homework questions')
    const previous = element('button', 'Previous', { type: 'button', className: 'btn btn-outline-secondary' })
    const position = element('span')
    const next = element('button', 'Next', { type: 'button', className: 'btn btn-outline-secondary' })
    nav.append(previous, position, next)
    questions[0].question.before(nav)
    let index = 0
    const show = selected => {
      index = selected
      navigationQuestion = questions[index].question.id
      inlineEditors.get(navigationQuestion)?.selectInsert()
      questions.forEach(({ question, template }, i) => {
        question.hidden = i !== index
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
  } else if (questions.length) {
    const transfer = element('section', '', { className: 'signals-transfer' })
    const phoneUrl = new URL(location.href)
    phoneUrl.searchParams.set('phone', '1')
    const description = element('div')
    description.append(element('div', 'Continue on your phone'), element('a', 'Open phone view', { href: phoneUrl.href }))
    transfer.append(element('img', '', { className: 'signals-qr', alt: 'Scan to open question 1 on your phone', src: new URL('qr', base).href }), description)
    questions[0].question.before(transfer)
  }

  async function refresh() {
    try {
      const drafts = await request('drafts')
      tableLibraryAvailable = drafts.tableLibrary === true
      libraryRemovalAvailable = drafts.libraryRemoval === true
      for (const [id, render] of answerControls) render(drafts[id] || {})
    } catch (error) {
      // Retain the displayed drafts and retry on the next polling interval.
      console.warn(error.message)
    }
  }
  window.addEventListener('focus', refresh)
  setInterval(refresh, 2500)
  initialLibrary = refresh()
})()
