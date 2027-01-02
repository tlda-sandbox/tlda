// The editors a piece turns into. A separate bundle: a reader who never clicks
// never downloads CodeMirror.

import { Annotation, Compartment, EditorSelection, StateEffect, StateField, Transaction } from '@codemirror/state'
import { Decoration, drawSelection, EditorView, keymap, lineNumbers, showTooltip, ViewPlugin } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, undoDepth } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { HighlightStyle, StreamLanguage, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { r } from '@codemirror/legacy-modes/mode/r'
import { julia } from '@codemirror/legacy-modes/mode/julia'
import { python } from '@codemirror/legacy-modes/mode/python'
import { getCM, vim, Vim } from '@replit/codemirror-vim'
import { highlightRanges } from '../core/highlight.mjs'
import { texRanges } from '../core/tex.mjs'
import { icon } from './icons.mjs'

const vimSlots = new Map()
let vimOn = false

export function setVim(enabled) {
  vimOn = enabled
  for (const [view, slot] of vimSlots) view.dispatch({ effects: slot.reconfigure(enabled ? vimKeys : []) })
}

const leaveByView = new WeakMap()
for (const [name, short] of [['write', 'w'], ['quit', 'q'], ['wq', 'wq'], ['xit', 'x']]) {
  Vim.defineEx(name, short, cm => setTimeout(() => leaveByView.get(cm.cm6)?.()))
}

const proseMarks = HighlightStyle.define([
  { tag: tags.strong, fontWeight: '700' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.monospace, class: 'nb-src-code' },
  { tag: [tags.processingInstruction, tags.url, tags.labelName, tags.contentSeparator], class: 'nb-src-mark' },
])

/** Dim TeX source the way Markdown's own punctuation is dimmed. */
const texMarks = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.find(view) }
  update(update) { if (update.docChanged || update.viewportChanged) this.decorations = this.find(update.view) }
  find(view) {
    return Decoration.set(texRanges(view.state.doc.toString()).map(({ from, to }) => Decoration.mark({ class: 'nb-src-tex' }).range(from, to)))
  }
}, { decorations: plugin => plugin.decorations })

/** The photo or PDF written on the caret's line: the one it is in or just after. */
function attachmentAt(state, head, findImage) {
  const line = state.doc.lineAt(head)
  let near = null
  for (const match of line.text.matchAll(/!\[(?:\\.|[^\]\\])*\]\(<?([^)>\s]+)>?\)|<embed\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    if (near && line.from + match.index > head) break
    near = match
  }
  return near && findImage(near[1] || near[2])
}

/**
 * What the caret is on, shown in the spare line under the piece: math typeset,
 * else the photo on that line, which its Markdown alone would leave in doubt.
 */
const preview = (drawTex, findImage, slot) => ViewPlugin.fromClass(class {
  constructor(view) {
    this.shown = ''
    this.show(view.state)
  }
  update(update) {
    if (update.docChanged || update.selectionSet) this.show(update.state)
  }
  show(state) {
    const { head, empty } = state.selection.main
    const at = empty && texRanges(state.doc.toString()).find(range => head > range.from && head < range.to)
    const file = !at && attachmentAt(state, head, findImage)
    slot.classList.toggle('nb-blank', !at && !file)
    if (!at && !file) return
    const source = at ? state.sliceDoc(at.from, at.to) : file.url
    if (source === this.shown) return
    this.shown = source
    if (at) slot.innerHTML = drawTex(source)
    else if (file.kind === 'pdf') slot.replaceChildren(icon('pdf'), ` ${file.name}`)
    else slot.replaceChildren(Object.assign(document.createElement('img'), { src: file.url, alt: file.name || '' }))
  }
})

const showImage = StateEffect.define()
const imagePreview = findImage => {
  const field = StateField.define({
    create: () => null,
    update(tooltip, transaction) {
      const effect = transaction.effects.find(item => item.is(showImage))
      return effect ? effect.value : transaction.docChanged ? null : tooltip
    },
    provide: self => showTooltip.from(self),
  })
  let timer
  let shown = null
  const tooltipAt = (view, target) => {
    if (!(target instanceof HTMLElement) || !view.contentDOM.contains(target)) return null
    let node = syntaxTree(view.state).resolveInner(view.posAtDOM(target), 1)
    while (node && node.name !== 'Image' && node.name !== 'Link') node = node.parent
    const url = node?.getChild('URL')
    const image = url && findImage(view.state.sliceDoc(url.from, url.to).replace(/^<(.*)>$/, '$1'))
    if (!image) return null
    return {
      pos: node.from, above: true,
      create: () => ({ dom: Object.assign(document.createElement('img'), { src: image.url, alt: image.name || '', className: 'nb-image-preview' }) }),
    }
  }
  const clear = view => {
    clearTimeout(timer)
    shown = null
    if (view.state.field(field)) view.dispatch({ effects: showImage.of(null) })
  }
  return [field, EditorView.domEventObservers({
    pointerover(event, view) {
      if (event.pointerType === 'touch') return
      const tooltip = tooltipAt(view, event.target)
      if (tooltip?.pos === shown) return
      clear(view)
      if (!tooltip) return
      shown = tooltip.pos
      const { doc } = view.state
      timer = setTimeout(() => { if (view.state.doc === doc) view.dispatch({ effects: showImage.of(tooltip) }) }, 300)
    },
    pointerleave: (_event, view) => clear(view),
  })]
}

const STREAMS = { r, webr: r, julia, python }

// Vim's block needs a caret drawn here; otherwise it is the browser's own, which
// Safari can blink without drawing the page again. The editor's own blink is an
// animation, and has Safari draw the page sixty times a second.
const blink = ViewPlugin.fromClass(class {
  constructor(view) { this.view = view; this.restart() }
  restart() {
    clearInterval(this.timer)
    this.view.dom.classList.remove('nb-caret-off')
    this.timer = setInterval(() => this.view.dom.classList.toggle('nb-caret-off', this.view.hasFocus && !this.view.dom.classList.contains('nb-caret-off')), 600)
  }
  update(update) { if (update.selectionSet || update.docChanged || update.focusChanged) queueMicrotask(() => this.timer && this.restart()) }
  destroy() { clearInterval(this.timer); this.timer = null }
})

const vimKeys = [vim(), drawSelection({ cursorBlinkRate: 0 }), blink]

const codeColours = language => ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.find(view.state) }
  update(update) { if (update.docChanged) this.decorations = this.find(update.state) }
  find(state) {
    return Decoration.set(highlightRanges(state.doc.toString(), language)
      .map(({ from, to, style }) => Decoration.mark({ class: `nb-tok-${style}` }).range(from, to)), true)
  }
}, { decorations: plugin => plugin.decorations })

const fromElsewhere = Annotation.define()

function mount(parent, text, { caret, extensions, onChange, onCaret, onLeave, onExit, onUndo, onRedo, onJoin, keys = [] }) {
  const slot = new Compartment()
  const inNormalMode = view => vimOn && getCM(view)?.state.vim
  const edge = direction => view => {
    const { head, empty } = view.state.selection.main
    if (!empty || !onExit) return false
    const line = view.state.doc.lineAt(head)
    if (line.number !== (direction < 0 ? 1 : view.state.doc.lines)) return false
    // A wrapped line has rows of its own; leave only from the outermost one.
    const from = view.state.selection.main
    const moved = view.moveVertically(from, direction > 0)
    const row = range => view.coordsAtPos(range.head, range.assoc || 1)?.top ?? 0
    if (moved.head !== head && Math.abs(row(moved) - row(from)) > 3) return false
    return onExit(direction)
  }
  const view = new EditorView({
    parent,
    doc: text,
    selection: { anchor: Math.max(0, Math.min(caret ?? text.length, text.length)) },
    extensions: [
      slot.of(vimOn ? vimKeys : []),
      history(),
      keymap.of([
        ...keys,
        { key: 'Escape', run: editor => { if (inNormalMode(editor)) return false; onLeave?.(); return true } },
        { key: 'ArrowUp', run: edge(-1) },
        { key: 'ArrowDown', run: edge(1) },
        { key: 'Backspace', run: editor => { const { main } = editor.state.selection; return main.empty && main.head === 0 ? Boolean(onJoin?.()) : false } },
        { key: 'Mod-z', run: editor => undoDepth(editor.state) === 0 && Boolean(onUndo?.()) },
        ...defaultKeymap, ...historyKeymap,
        { key: 'Mod-Shift-z', run: () => Boolean(onRedo?.()) },
      ]),
      EditorView.lineWrapping,
      ...extensions,
      EditorView.updateListener.of(update => {
        if (update.docChanged && !update.transactions.some(transaction => transaction.annotation(fromElsewhere))) onChange(update.state.doc.toString())
        else if (update.selectionSet && !update.transactions.some(transaction => transaction.isUserEvent('select.pointer'))) onCaret?.()
      }),
    ],
  })
  vimSlots.set(view, slot)
  leaveByView.set(view, () => onLeave?.())
  return {
    view,
    get text() { return view.state.doc.toString() },
    get caret() { return view.state.selection.main.head },
    focus: () => view.focus(),
    /** Take in text from another device. The caret stays in the words it is in. */
    follow(next) {
      const current = view.state.doc.toString()
      if (next === current) return
      const start = current.length - current.trimStart().length
      const end = current.trimEnd().length
      const at = end > start ? next.indexOf(current.slice(start, end)) : -1
      let changes
      if (at >= 0) {
        changes = [
          { from: 0, to: start, insert: next.slice(0, at) },
          { from: end, to: current.length, insert: next.slice(at + end - start) },
        ]
      } else {
        let from = 0
        while (from < current.length && from < next.length && current[from] === next[from]) from++
        let to = current.length
        let nextTo = next.length
        while (to > from && nextTo > from && current[to - 1] === next[nextTo - 1]) { to--; nextTo-- }
        changes = { from, to, insert: next.slice(from, nextTo) }
      }
      view.dispatch({ changes, annotations: [fromElsewhere.of(true), Transaction.addToHistory.of(false)] })
    },
    insert(content, { block = false } = {}) {
      const { from, to } = view.state.selection.main
      const before = view.state.sliceDoc(0, from)
      const after = view.state.sliceDoc(to)
      const lead = !block || !before.trim() ? '' : before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
      const trail = !block || !after.trim() ? '' : after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n'
      view.dispatch({
        changes: { from, to, insert: lead + content + trail },
        selection: EditorSelection.cursor(from + lead.length + content.length),
        annotations: Transaction.userEvent.of('input.paste'),
      })
      view.focus()
    },
    destroy() {
      vimSlots.delete(view)
      view.destroy()
    },
  }
}

export function createProseEditor(parent, text, { drawTex, previewSlot, findImage = () => null, label = 'Text', placeholder = '', ...options }) {
  return mount(parent, text, {
    ...options,
    keys: [{ key: 'Mod-Enter', run: () => { options.onLeave?.(); return true } }],
    extensions: [
      markdown(), syntaxHighlighting(proseMarks), texMarks, preview(drawTex, findImage, previewSlot), imagePreview(findImage),
      EditorView.contentAttributes.of({ 'aria-label': label, spellcheck: 'true', autocapitalize: 'sentences', ...(placeholder ? { 'data-placeholder': placeholder } : {}) }),
    ],
  })
}

export function createCodeEditor(parent, code, { language = 'r', onRun, onRunNext, ...options }) {
  const stream = STREAMS[language]
  return mount(parent, code, {
    ...options,
    keys: [
      { key: 'Mod-Enter', run: () => { onRun?.(); return true } },
      { key: 'Shift-Enter', run: () => { onRunNext?.(); return true } },
    ],
    extensions: [
      ...(stream ? [StreamLanguage.define(stream)] : []), codeColours(language), lineNumbers(),
      EditorView.contentAttributes.of({ 'aria-label': `${language === 'webr' ? 'R' : language.length < 3 ? language.toUpperCase() : language[0].toUpperCase() + language.slice(1)} code` }),
    ],
  })
}
