// The notebook: a rendered Quarto page whose pieces are edited where they
// stand. A homework is this same page with everything but the answers locked.

import { sayCorrected } from './corrected.mjs'
import { matchRevisions, parseBlocks, walkBlocks, wordsOf } from '../core/blocks.mjs'
import {
  canMergeCells, cellSource, createNotebookDocument, mergedCellSource, newChunk, splitCellSource,
} from '../core/notebook-document.mjs'
import { isWebrDocument, prepareClassroomQmdDraft, stripClassroomAnswerPlaceholders } from '../core/qmd-chunks.mjs'
import { followLines } from '../core/follow.mjs'
import { texRanges } from '../core/tex.mjs'
import { classroomImageAttributes } from '../core/image-width.mjs'
import { createCell, engineName, scrollWindow } from './cell.mjs'
import { element, icon, iconButton } from './icons.mjs'
import { buildHandIn, HAND_IN_STYLE } from './hand-in.mjs'
import { answersHere, answersIn } from './review.mjs'
import { createLibrary } from './library.mjs'
import { createRenderer, loadKatex, readInlineValues } from './render.mjs'
import { attachPage, findPageBody, markWide } from './page.mjs'
import { classroomNotebookR } from './notebook-r.mjs'
import { openClassroomRunCache } from './server-draft.mjs'
import { waveformFile } from './waveform.mjs'
import { NOTEBOOK_STYLES } from './styles.mjs'
import { joinCanvas, onCanvas, pageIsMoving, scrollPage } from './canvas.mjs'
import { copyButton } from './copy.mjs'
import { findWords, wordKeys } from '../core/drawing-words.mjs'
import { readWords, touches } from './ink-words.mjs'
import { firstDrawingPath, isDrawing, placeDrawings, placedDrawings } from '../core/drawings.mjs'
import { openPhotoView } from './photo-view.mjs'
import { trimSvg } from './trim-svg.mjs'
import { MISSING_SETUP_HINT } from '../core/quarto-static-mixin.mjs'

const CONTROLS = 'a, button, input, select, textarea, summary, label, audio, video, iframe, canvas, [role="button"], [role="tab"], '
  + '[contenteditable="true"], dt, .nb-ui, .cm-editor, .html-widget, .observablehq, .code-annotation-anchor, .nb-note, .pagedtable-wrapper'

const NO_PICTURE_YET = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%221%22 height=%221%22/%3E'
const VIM_KEY = 'tlda-classroom-notebook-vim'
const HIDDEN_KEY = 'tlda-notebook-show-hidden'
const readFlag = key => { try { return localStorage.getItem(key) === 'true' } catch { return false } }
const writeFlag = (key, value) => { try { localStorage.setItem(key, String(value)) } catch { /* kept for this visit */ } }

function overlayHost() {
  try {
    const host = window.parent !== window && window.parent.document.getElementById('classroom-notebook-overlay-host')
    if (host) return host
  } catch { /* another origin: draw over our own page */ }
  return document.body
}

export function addStyles(doc) {
  if (doc.getElementById('tlda-notebook-styles')) return
  doc.head.append(element('style', { doc, id: 'tlda-notebook-styles', textContent: NOTEBOOK_STYLES }))
}

function createNotices(host) {
  const doc = host.ownerDocument
  const said = element('div', { doc, className: 'nb-visually-hidden', role: 'status' })
  const area = element('div', { doc, className: 'nb-notices nb-ui' }, said)
  host.append(area)
  function show(message, action) {
    area.querySelector('.nb-notice')?.remove()
    const notice = element('div', { doc, className: 'nb-notice', role: 'alert' }, element('span', { doc }, message))
    if (action) {
      notice.append(element('button', { doc, type: 'button', className: 'nb-button nb-text-button', onclick: () => { notice.remove(); action.run() } }, action.label))
    }
    notice.append(iconButton('close', 'Dismiss', () => notice.remove(), { doc }))
    area.append(notice)
    return notice
  }
  return {
    say(message) { said.textContent = ''; said.textContent = message },
    tell: message => show(message),
    error: (message, { retry = null, label = 'Retry' } = {}) => show(message, retry && { label, run: retry }),
    destroy: () => area.remove(),
  }
}

export async function mountNotebook({
  adapter, loadEditor, body = findPageBody(), lockedByDefault = false, phone = false, pdfjsBase = '', notice = '', host = overlayHost(),
  floatingBar = false, quietRun = false, missingSetupHint = false,
}) {
  addStyles(document)
  addStyles(host.ownerDocument)
  body.classList.add('nb-page')
  if (quietRun) body.classList.add('nb-quiet-run')
  markWide(body, '.katex-display, .nb-tex-preview, .nb-table')
  const coarse = window.matchMedia?.('(pointer: coarse)').matches || false
  const notices = createNotices(host)

  // The screen this page is on. In the app the page is a tall frame the canvas scales.
  const screenWindow = host.ownerDocument.defaultView
  const onPhone = () => screenWindow.innerWidth <= 600

  // ---- Bar: how the work is saved, and the few things that act on all of it.
  const status = element('output', { className: 'nb-status', 'aria-live': 'polite' })
  const endStatus = element('span', { className: 'nb-status' })
  const retry = element('button', { type: 'button', className: 'nb-button nb-text-button', hidden: true }, 'Retry save')
  const working = element('span', { className: 'nb-status nb-working', hidden: true })
  const tools = element('div', { className: 'nb-bar-tools' })
  const bar = element('div', { className: floatingBar ? 'nb-bar nb-ui nb-floating-bar' : 'nb-bar nb-ui' }, notice ? element('span', { className: 'nb-status' }, notice) : status, retry, working, tools)
  if (floatingBar) bar.hidden = true

  // Work from another device that comes in before the page is ready is read with the rest below.
  let receive = null
  // A page that is open shows the homework as it was when it opened. It is never
  // reloaded by itself, and only offers to once what was typed is on the server.
  let opened = null
  const onPosted = version => {
    if (opened && version && version !== opened) void offerReload()
    opened = version || opened
  }
  async function offerReload() {
    const say = (rest, action) => notices.error(`This homework was corrected. ${rest}`, action)
    const settled = () => Promise.resolve(draft.settle?.()).then(() => true, () => false)
    for (let said = say('Saving your work…'); said.isConnected;) {
      if (await settled()) {
        if (said.isConnected) say('Your work is saved.', { label: 'Reload', retry: () => void settled().then(saved => saved ? window.top.location.reload() : offerReload()) })
        return
      }
      if (!said.isConnected) return
      said = say(status.value)
      await new Promise(resolve => setTimeout(resolve, 3000))
    }
  }
  const draft = await adapter.openDraft((message, failed) => {
    status.value = endStatus.textContent = message
    retry.hidden = !failed
    for (const shown of [status, endStatus]) shown.classList.toggle('nb-failed', Boolean(failed))
  }, { prepare: lockedByDefault ? stripClassroomAnswerPlaceholders : text => text, onRemote: text => { receive?.(text); if (receive) inkArrived(text); if (receive && review && !review.sent) void openReview() }, onPosted })
  retry.addEventListener('click', () => void draft.save())

  const published = draft.publishedDocument ?? draft.document
  const textLocked = adapter.capabilities?.text === false
  body.classList.toggle('nb-text-locked', textLocked)
  const doc = createNotebookDocument(published, { lockedByDefault, textLocked })
  const webr = isWebrDocument(published)
  const katexReady = loadKatex()
  const renderer = createRenderer({
    body, html: !lockedByDefault, katex: window.katex || null,
    macros: () => window.__tldaKatexMacros || {},
    resolveImage: path => /-drawing-new\.svg$/.test(path) ? NO_PICTURE_YET : library?.find(path)?.url || adapter.pictureUrl?.(path) || null,
  })

  // ---- Pieces: each block of the source and what stands for it on the page.
  const pieces = new Map()
  const pieceOf = new WeakMap()
  const containers = new Map()
  const drawn = new Map()
  const retired = new Map()
  let active = null
  let last = null
  let handInPressed = false, handingIn = false
  const handInButtons = [], handInReceipts = [], reviewButtons = []
  let review = null
  // Which look at the hand-in is the newest: one that took longer does not take its place.
  let looks = 0
  let library = null
  let vimOn = adapter.name !== 'note' && readFlag(VIM_KEY)
  let showHidden = !lockedByDefault && readFlag(HIDDEN_KEY)
  let editorModule = null
  const vimButtons = []

  /** On the canvas an answer's strokes are written on the canvas itself, and not as text. */
  const isInk = block => onCanvas && block?.kind !== 'cell' && typeof block?.raw === 'string' && isDrawing(block.raw)
  const scopeOf = block => {
    for (const [div, container] of containers) {
      if (container.answer && block.start >= div.start && block.end <= div.end) return container.answer
    }
    return 'notebook'
  }

  function register(block, node, { cell = null, hidden = false } = {}) {
    const locked = doc.isLocked(block)
    const piece = { block, element: node, cell, locked, hidden }
    pieces.set(block, piece)
    pieceOf.set(node, piece)
    if (!locked && !cell && !hidden) node.classList.add('nb-piece')
    if (!hidden && !cell && !drawn.has(block.raw)) drawn.set(block.raw, node)
    return piece
  }

  function makeCell(block, existing) {
    const cell = createCell({ block, existing, locked: doc.isLocked(block), actions: cellActions, still: textLocked })
    return register(block, cell.element, { cell })
  }

  /** A row for something the page does not show: setup code, a comment, an include. */
  function makeHidden(block) {
    const what = block.kind === 'cell' ? `${engineName(block.engine)} chunk${block.label ? ` · ${block.label}` : ''}` : { comment: 'comment', shortcode: 'include', front: 'settings' }[block.kind] || block.kind
    const first = (block.code ?? block.raw).split('\n').find(line => line.trim()) || ''
    const row = element('div', { className: 'nb-hidden-row' }, element('span', { className: 'nb-hidden-kind' }, `Hidden ${what}`), element('code', {}, first.trim()))
    return register(block, row, { hidden: true })
  }

  const drawable = block => !(block.kind === 'cell' && !block.include) && !['comment', 'shortcode', 'front', 'definition', 'footnote'].includes(block.kind)

  function makePiece(block, previous = null) {
    if (!drawable(block)) return makeHidden(block)
    if (block.kind === 'cell') {
      const kept = retired.get(block.raw)
      if (!kept || kept.element.isConnected) return makeCell(block, null)
      retired.delete(block.raw)
      pieces.set(block, kept)
      kept.block = block
      kept.cell.update(block)
      return kept
    }
    if (block.kind === 'run') {
      const root = element('div', { className: 'nb-run' })
      containers.set(block, { element: root, body: root })
      for (const child of block.children) root.append(makePiece(child).element)
      return { element: root }
    }
    const known = drawn.get(block.raw)
    if (known && !known.isConnected && !known.querySelector('[data-nb-image]')) return register(block, known)
    const node = renderer.draw(block, previous)
    const piece = register(block, node)
    addResizers(piece)
    return piece
  }

  // Quarto nests each heading in its own section, so what is already on the
  // page is never moved; only something new needs a place.
  function place(node, before, home) {
    if (node.isConnected) return
    if (before) before.after(node)
    else {
      const next = [...home.children].find(child => child !== node && (pieceOf.has(child) || [...containers.values()].some(({ element: own }) => own === child)))
      if (next) next.before(node)
      else home.append(node)
    }
  }

  /** In a note, what comes after the end of a fold is after the fold, and not in it. */
  function past(block, before) {
    const ended = adapter.name === 'note' && before && /^\s*<\/([a-z]+)>\s*$/i.exec(block.raw || '')?.[1]
    const fold = ended && before.closest(ended)
    return fold && body.contains(fold) && fold !== body ? fold : before
  }

  const container = block => containers.get(block)
  const nodeOf = block => container(block)?.element || pieces.get(block)?.element || null

  /** Lay `blocks` out in order after the page has been matched to them. */
  function settle(blocks, home) {
    const panes = home.matches('.panel-tabset') ? [...home.querySelectorAll(':scope > .tab-content > .tab-pane')] : null
    let before = null
    for (const block of blocks) {
      if (block.kind === 'front') continue
      const owned = container(block)
      const pane = block.kind === 'heading' && !pieces.has(block) && panes?.shift()
      if (owned) settle(block.children, owned.body)
      else if (pane) {
        // The heading of a tab is its button, and what follows is in its pane.
        const piece = makeHidden(block)
        piece.tab = [...home.querySelectorAll('[data-bs-target]')].find(button => button.dataset.bsTarget === `#${pane.id}`)
        pane.prepend(piece.element)
      } else if (!pieces.has(block)) {
        // Unmatched text in a page Quarto rendered is usually conditional or
        // generated; it stays reachable without being drawn a second time.
        const piece = (home !== body && containerOpen(home)) ? makePiece(block) : makeHidden(block)
        place(piece.element, before, home)
      }
      before = past(block, nodeOf(block) || before)
    }
  }
  const containerOpen = home => [...containers.values()].some(entry => entry.body === home && entry.answer)

  function reconcile(old, next, home) {
    const matches = matchRevisions(old, next)
    const kept = new Set(matches.values())
    const dropped = old.filter(block => !kept.has(block))
    let before = null
    let replaced = 0
    for (const block of next) {
      if (block.kind === 'front') continue
      const from = matches.get(block)
      const owned = from && container(from)
      if (owned) {
        containers.delete(from)
        containers.set(block, owned)
        reconcile(from.children, block.children, owned.body)
      } else {
        let piece = from && pieces.get(from)
        if (piece && (piece.cell || from.raw === block.raw)) {
          pieces.delete(from)
          pieces.set(block, piece)
          piece.block = block
          piece.locked = doc.isLocked(block)
          if (piece.cell) piece.cell.update(block)
        } else {
          const stand = from || dropped[replaced++]
          const was = stand && pieces.get(stand)
          const tab = block.kind === 'heading' && was?.tab
          piece = tab ? makeHidden(block) : makePiece(block, was?.element)
          if (tab) {
            piece.tab = tab
            tab.innerHTML = renderer.inline(block.raw.replace(/^#+\s*/, '').replace(/\s*\{[^{}]*\}\s*$/, ''))
          }
          // In the place of what it replaces, which can be in a tab or beside another figure.
          const after = next.slice(next.indexOf(block) + 1).map(later => matches.has(later) && nodeOf(matches.get(later))).find(Boolean)
          const inOrder = (one, other) => !one || !other || Boolean(one.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING)
          if (was?.element.isConnected && !piece.element.isConnected && home.contains(was.element) && inOrder(before, was.element) && inOrder(was.element, after)) was.element.before(piece.element)
          if (from) dropped.push(from)
        }
        place(piece.element, before, home)
      }
      before = past(block, nodeOf(block) || before)
    }
    const forget = block => {
      pieces.delete(block)
      containers.delete(block)
      block.children?.forEach(forget)
    }
    for (const block of dropped) {
      const node = nodeOf(block)
      forget(block)
      if (!node) continue
      if (block.kind === 'cell') retired.set(block.raw, pieceOf.get(node))
      // Quarto Live keeps its data in the cell it drew; hide it, don't lose it.
      if (node.querySelector?.('script')) node.classList.add('nb-gone')
      else node.remove()
    }
  }

  /** Change the document, then move the page to match. */
  function apply(next, options) {
    // A chunk written out by hand gets the name its result is kept under.
    if (lockedByDefault) try { next = prepareClassroomQmdDraft(next) } catch { /* half-typed: named when it is whole */ }
    const old = doc.blocks
    if (!doc.set(next, options)) return false
    afterChange(old)
    return true
  }
  function afterChange(old) {
    reconcile(old, doc.blocks, body)
    draft.update(doc.text)
    refresh()
  }

  function refresh() {
    for (const piece of pieces.values()) piece.cell?.redraw()
    connectNotes()
    for (const [block, entry] of containers) {
      if (!entry.answer) continue
      const visible = block.children.some(child => { const node = nodeOf(child); return node && !pieces.get(child)?.hidden && !isInk(child) })
      entry.empty.hidden = visible || active?.home === entry.body
      // Words go above the strokes, which keep to their own place.
      const ink = nodeOf(block.children.find(isInk))
      if (ink ? entry.empty.nextElementSibling !== ink : !entry.empty.isConnected) ink ? ink.before(entry.empty) : entry.body.append(entry.empty)
    }
    undoButton.disabled = !doc.canUndo
    window.tldaNotebook?.drawing?.onLayout?.()
  }

  // ---- Chunk controls.
  const pieceForCell = cell => pieceOf.get(cell.element)
  const siblings = piece => {
    const scan = list => {
      const at = list.indexOf(piece.block)
      if (at >= 0) return [list[at - 1], list[at + 1]]
      for (const block of list) { const found = block.children && scan(block.children); if (found) return found }
      return null
    }
    return scan(doc.blocks) || []
  }
  const labelFor = scope => scope === 'notebook' ? null : `cell-${crypto.randomUUID()}`
  function openAt(start, caret = 0) {
    const block = doc.all().find(other => pieces.has(other) && other.start >= start)
    if (!block) return
    const piece = pieces.get(block)
    open(piece, caret)
    show(piece.element)
  }
  const cellActions = {
    stop() {
      stopped = true
      if (engine.canInterrupt()) { engine.interrupt(); return }
      engine.restart()
      started = false
      ran = new WeakSet()
    },
    run: cell => {
      const piece = pieceForCell(cell)
      last = piece
      void runMany([piece])
    },
    runAbove(cell) {
      const piece = pieceForCell(cell)
      void runMany(cells().filter(other => other.block.start <= piece.block.start && (other === piece || !ran.has(other))))
    },
    merges(cell) {
      const piece = pieceForCell(cell)
      if (!piece) return {}
      const [previous, next] = siblings(piece)
      return { above: canMergeCells(previous, piece.block), below: canMergeCells(piece.block, next) }
    },
    split(cell) {
      const piece = pieceForCell(cell)
      if (active?.piece !== piece) return
      const caret = active.editor.caret
      close()
      const { block } = piece
      const { start, end } = block
      const [head, tail] = splitCellSource(block, caret, labelFor(scopeOf(block)))
      apply(doc.splice(start, end, `${head}\n\n${tail}`))
      openAt(start + head.split('\n').length + 1)
    },
    merge(cell, direction) {
      const piece = pieceForCell(cell)
      close()
      const [previous, next] = siblings(piece)
      const [first, second] = direction < 0 ? [previous, piece.block] : [piece.block, next]
      if (!canMergeCells(first, second)) return
      const seam = first.code.length + 1
      const { start } = first
      apply(doc.splice(first.start, second.end, mergedCellSource(first, second)))
      openAt(start, seam)
    },
    remove(cell) {
      const piece = pieceForCell(cell)
      close()
      const [before, home] = [cell.element.previousElementSibling, cell.element.parentElement]
      apply(doc.splice(piece.block.start, piece.block.end, ''))
      offerUndo(before, home)
    },
  }

  function lightLine(cell, note, lit) {
    cell.code.querySelectorAll('[data-code-note]').forEach(row => row.classList.toggle('nb-noted', lit && row.dataset.codeNote === note))
  }
  // Quarto's own annotations: its list stays, and points at the redrawn code.
  body.addEventListener('click', event => {
    const term = event.target.closest?.('dt[data-target-annotation]')
    const piece = term && [...pieces.values()].find(({ cell, element: node }) => cell && (node.contains(term) || node.nextElementSibling?.contains(term)))
    if (piece) lightLine(piece.cell, term.dataset.targetAnnotation, !piece.cell.code.querySelector(`.nb-noted[data-code-note="${term.dataset.targetAnnotation}"]`))
  })

  /** Number the notes under a chunk so each one can light up its line. */
  function connectNotes() {
    for (const piece of pieces.values()) {
      if (!piece.cell || !/#\s*<\d+>\s*$/m.test(piece.block.code)) continue
      const [, below] = siblings(piece)
      const list = below && nodeOf(below)
      if (list?.tagName !== 'OL') continue
      let number = Number(list.getAttribute('start') || 1)
      list.classList.add('nb-notes')
      for (const item of list.children) {
        const own = String(number++)
        if (item.querySelector(':scope > .nb-note') || !piece.cell.code.querySelector(`[data-code-note="${own}"]`)) continue
        const mark = element('button', { type: 'button', className: 'nb-note', 'aria-pressed': 'false', 'aria-label': `Highlight the line for note ${own}` }, own)
        mark.addEventListener('click', () => {
          const lit = mark.getAttribute('aria-pressed') !== 'true'
          list.querySelectorAll('.nb-note').forEach(other => other.setAttribute('aria-pressed', String(lit && other === mark)))
          lightLine(piece.cell, own, lit)
        })
        item.prepend(mark)
      }
    }
  }

  // ---- Match the page.
  const unmatched = new Set()
  const items = attachPage(doc.blocks, body, (block, item) => {
    if (block.children && item.body) containers.set(block, { element: item.element, body: item.body, title: item.title })
    else if (block.kind === 'cell') makeCell(block, item.element)
    else {
      const node = item.element
      for (const [expression, value] of readInlineValues(block.raw, node.textContent)) renderer.state.inlineValues.set(expression, value)
      register(block, node)
    }
  }, {
    // The page has the answers' starting text, which resembles what the writer
    // made of it. Without the text it was made from, answers are drawn afresh.
    skip: block => draft.publishedDocument === undefined && block.classes?.includes('callout-answer'),
  })
  for (const [block, entry] of containers) {
    if (!block.classes?.includes('callout-answer')) continue
    entry.answer = (block.id || '').replace(/^ans-/, '') || 'answer'
    entry.element.classList.add('nb-answer')
    entry.element.removeAttribute('title')
    if (entry.title) entry.title.textContent = 'Answer'
    entry.empty = element('div', { className: 'nb-empty', tabIndex: 0, role: 'button', 'aria-label': 'Write an answer' })
    // An answer belongs to its writer: the template Quarto printed there goes.
    for (const child of [...entry.body.children]) if (![...pieces.values()].some(piece => child === piece.element)) unmatched.add(child)
  }
  for (const node of unmatched) if (!node.querySelector('script')) node.remove()
  settle(doc.blocks, body)
  // Quarto prints `#<1> …` lines as they are typed; here they are a chunk's notes.
  for (const [block, piece] of [...pieces]) {
    if (block.kind !== 'paragraph' || piece.hidden || !block.raw.split('\n').every(line => /^\s*#\s*<\d+>\s+\S/.test(line))) continue
    const node = renderer.draw(block)
    piece.element.replaceWith(node)
    drawn.set(block.raw, node)
    register(block, node)
  }

  // ---- Bar tools.
  joinCanvas(body)
  function vimButton() {
    const state = element('span', { className: 'nb-vim-state' })
    const button = element('button', { type: 'button', className: 'nb-button nb-vim', title: 'Vim keys', 'aria-label': 'Vim keys' },
      element('span', { className: 'nb-vim-mark', 'aria-hidden': 'true' }), state)
    button.addEventListener('mousedown', event => event.preventDefault())
    const show = () => { button.setAttribute('aria-pressed', String(vimOn)); state.textContent = vimOn ? 'On' : 'Off' }
    vimButtons.push(show)
    show()
    button.addEventListener('click', () => {
      vimOn = !vimOn
      writeFlag(VIM_KEY, vimOn)
      editorModule?.setVim(vimOn)
      vimButtons.forEach(update => update())
    })
    return button
  }
  const undoButton = iconButton('restore', 'Undo', () => undo())
  undoButton.classList.add('nb-undo')
  const menu = (name, label) => {
    const items = element('div', { className: 'nb-menu-items' })
    const root = element('details', { className: 'nb-menu' }, element('summary', { className: 'nb-button', title: label, 'aria-label': label }, icon(name)), items)
    return {
      root, items,
      add: (text, run) => items.append(element('button', { type: 'button', className: 'nb-button nb-text-button', onclick: () => { root.open = false; run() } }, text)),
    }
  }
  const hiddenButton = iconButton('code', 'Show hidden code', () => {
    showHidden = !showHidden
    writeFlag(HIDDEN_KEY, showHidden)
    syncHidden()
  })
  const syncHidden = () => {
    body.classList.toggle('nb-show-hidden', showHidden)
    hiddenButton.setAttribute('aria-pressed', String(showHidden))
    hiddenButton.title = showHidden ? 'Hide setup code' : 'Show hidden code'
  }
  const download = menu('download', 'Download')
  for (const [method, label] of [['downloadQmd', 'Download .qmd'], ['downloadZip', 'Download .zip']]) {
    if (typeof adapter[method] !== 'function') continue
    download.add(label, () => void Promise.resolve((draft.settle?.())).then(() => adapter[method](currentText())).catch(error => notices.error(`Download failed. ${error.message}`)))
  }
  if (!lockedByDefault) tools.append(iconButton('playAll', 'Run all chunks', () => void runMany(cells())), hiddenButton)
  tools.append(undoButton)
  // Without a keyboard Vim has no use, unless it is on and has to be turned off.
  if (adapter.name !== 'note' && (!onPhone() || vimOn)) tools.append(vimButton())
  if (download.items.childNodes.length) tools.append(download.root)
  if (adapter.repository !== undefined) {
    const get = () => void adapter.downloadZip(currentText()).catch(error => notices.error(`Download failed. ${error.message}`))
    tools.append(copyButton({ named: adapter.repository, edited: () => currentText() !== draft.publishedDocument, download: get, notices, bar }))
  }
  if (typeof adapter.handIn === 'function') {
    const receipt = element('span', { className: 'nb-status nb-receipt', role: 'status' })
    const button = element('button', { type: 'button', className: 'nb-button nb-text-button nb-hand-in', onclick: () => void handIn() }, 'Hand in')
    tools.append(reviewButton(), button)
    bar.append(receipt)
    handInButtons.push(button)
    handInReceipts.push(receipt)
    // Unless the button has been pressed since: what came of that is newer.
    void adapter.lastHandIn().then(sent => { if (sent && !handInPressed) showReceipt(handInReceipts, sent) }).catch(error => console.warn(error.message))
  }
  syncHidden()
  // The plain page is the same homework, so it looks like the one on the canvas.
  if (!onCanvas && adapter.hasDrawing) document.documentElement.classList.add('nb-plain')
  if (!onCanvas && adapter.hasDrawing) {
    void adapter.hasDrawing().then(drawn => {
      if (drawn) bar.append(element('span', { className: 'nb-status nb-drawing', role: 'status' }, 'You have a drawing on this homework. It’s saved, but it can’t be shown right now.'))
    }).catch(error => console.warn(error.message))
  }

  const answers = [...containers].filter(([, entry]) => entry.answer)
  const questions = answers.map(([block, entry]) => {
    const own = doc.all().find(other => other.kind === 'div' && other.id === entry.answer)
    let question = own && container(own)?.element
    if (!question) {
      let cursor = entry.element.previousElementSibling
      while (cursor && !cursor.matches('.callout-answer, .callout-exercise')) cursor = cursor.previousElementSibling
      question = cursor?.matches('.callout-exercise') ? cursor : null
    }
    return { id: entry.answer, block, entry, question }
  })
  const revealBar = () => {
    if (floatingBar && bar.hidden && (!textLocked || adapter.capabilities?.keeps !== false)) bar.hidden = false
  }
  if (floatingBar) {
    host.append(bar)
  } else if (questions.length && lockedByDefault) (questions[0].question || questions[0].entry.element).before(bar)
  else {
    const title = body.querySelector('#title-block-header')
    if (title) title.after(bar)
    else body.prepend(bar)
  }
  if (handInButtons.length) handInElsewhere(questions.at(-1)?.entry.element)

  for (const [label, saved] of Object.entries(draft.metadata?.savedOutputs || {})) {
    const piece = [...pieces.values()].find(({ cell, block }) => cell && block.label === label && !cell.hasOutput)
    if (!piece) continue
    const output = saved.outputImage ? element('div', { className: 'nb-result nb-result-plot' }, element('img', { src: saved.outputImage, alt: `Saved output of ${label}` }))
      : saved.outputHtml ? element('div', { innerHTML: saved.outputHtml })
        : saved.outputText ? scrollWindow(element('pre', { className: 'nb-text' }, saved.outputText)) : null
    if (output) piece.cell.publish([output, ...(saved.provenance ? [element('div', { className: 'nb-output-note' }, saved.provenance)] : [])])
  }

  // ---- Running.
  const setups = new Map()
  for (const { id, question, entry } of questions) {
    for (const script of (question || entry.element).querySelectorAll('script[type^="exercise-setup-"]')) {
      setups.set(id, JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(script.textContent.trim()), char => char.charCodeAt(0)))).code)
      script.closest('.cell')?.classList.add('nb-gone')
    }
    for (const live of (question || entry.element).querySelectorAll('.exercise-cell[id^="webr-"]')) live.closest('.cell')?.classList.add('nb-gone')
  }
  const metadata = draft.metadata || {}
  // Files named in code that has run or is about to: a homework can come with
  // far more data than any one answer reads.
  const namedInCode = new Set()
  function noteFiles(source) {
    for (const [, , quoted] of source.matchAll(/(["'])((?:\\.|(?!\1)[^\\\n])+)\1/g)) {
      const name = quoted.replace(/^(?:\.\/)+/, '')
      if (name.length < 3) continue
      // The start of a name covers a folder, and a name put together from parts.
      for (const path of metadata.resources || []) if (path.startsWith(name)) namedInCode.add(path)
    }
  }
  /** The document's own code above the first answer box after `line`. */
  function codeAbove(line) {
    const chunks = metadata.runContext?.chunks
    if (!chunks) return metadata.setupChunks || []
    const boxes = [...containers].filter(([, entry]) => entry.answer).sort(([a], [b]) => a.start - b.start)
    const next = boxes.findIndex(([box]) => box.end > line)
    const past = next < 0 ? -1 : chunks.findIndex(({ before }) => before === null || boxes.findIndex(([, { answer }]) => answer === before) > next)
    return chunks.slice(0, past < 0 ? undefined : past).map(({ source }) => source)
  }
  async function resources() {
    if (adapter.resourceUrl) return [...namedInCode].map(path => ({ path, url: adapter.resourceUrl(path) }))
    const found = new Set(metadata.resources || [])
    for (const node of document.querySelectorAll('audio[src], source[src], a[href]')) {
      const ref = (node.getAttribute('src') || node.getAttribute('href') || '').split(/[?#]/)[0].trim()
      if (ref && !/^(?:[a-z][\w+.-]*:|\/)/i.test(ref) && !ref.includes('..') && /\.(?:wav|csv|tsv|rds|rdata|json)$/i.test(ref)) found.add(ref)
    }
    const handout = await metadata.handoutData?.() || []
    for (const { path } of handout) found.delete(path)
    return [...found, ...handout]
  }
  let workerText = ''
  const engine = classroomNotebookR(setups, {
    showTables: true, isPhone: phone || coarse,
    getPreamble: () => codeAbove(runningAt),
    noteFiles,
    getSharedImage: () => metadata.sharedImage,
    standalone: adapter.name === 'local-standalone',
    unreachable: adapter.name === 'note' ? 'R didn’t load. Running code needs a connection.' : '',
    getResources: resources,
    getSavedDataState: () => ({ files: Object.values(metadata.savedOutputs || {}).flatMap(saved => saved.dataFiles || []), provenance: {} }),
    onInstall(names) {
      runningText = names.length ? `Installing ${names.join(', ')}…` : 'Running…'
      showWorking()
    },
    onWorkerChange(info) {
      workerText = !info?.workers ? '' : info.phase === 'starting' ? `Starting ${info.workers} R workers…`
        : info.busy > 0 ? `Running on ${info.workers} R workers…` : `${info.workers} R workers ready`
      showWorking()
    },
  })
  const inThisTab = new Map()
  const runs = adapter.capabilities?.keeps === false
    ? async (scope, key, run) => { if (run) inThisTab.set(`${scope}:${key}`, run); return inThisTab.get(`${scope}:${key}`) }
    : openClassroomRunCache(adapter.cacheKey || location.pathname)
  /** The last run of this chunk: from this device if it was of this code, else from wherever it was run last. */
  async function lastRun(scope, key, code) {
    const here = await runs(scope, key).catch(() => null)
    if (here?.source === code || !adapter.readRun || scope === 'notebook') return here
    return await adapter.readRun(scope, key).catch(error => { console.warn(error.message) }) || here
  }
  const runKeyOf = code => `code-${code.trim().length}-${hash(code.trim())}`
  const runKey = piece => piece.block.label || runKeyOf(piece.cell.text)
  let ran = new WeakSet()
  let line = Promise.resolve()
  let started = false
  let runningText = ''
  let runningAt = 0
  function showWorking() {
    working.textContent = [runningText, workerText].filter(Boolean).join(' · ')
    working.hidden = !working.textContent
  }

  const cells = () => doc.all().filter(block => block.kind === 'cell').map(block => pieces.get(block)).filter(piece => piece && piece.block.runnable && piece.block.evaluates)
  const codeOf = piece => piece.cell ? piece.cell.text : piece.block.code

  async function execute(piece) {
    revealBar()
    const scope = scopeOf(piece.block)
    const code = codeOf(piece)
    const audio = /\bplayback\b/.test(code) || Boolean(questions.find(({ id }) => id === scope)?.question?.querySelector('audio'))
    let sound = null
    piece.cell?.setRunning('running')
    piece.runs = (piece.runs || 0) + 1
    if (piece.cell?.waiting) piece.cell.clear()
    runningAt = piece.block.start
    runningText = started ? 'Running…' : 'Starting R…'
    showWorking()
    let results
    let halted = false
    try {
      results = await engine.run(scope, code, audio ? (rate, samples) => { sound = waveformFile(samples, rate) } : null)
      started = true
      ran.add(piece)
    } catch (error) {
      halted = Boolean(error.stopped)
      results = [{ name: 'stderr', text: error.message }]
    }
    runningText = ''
    showWorking()
    piece.cell?.setRunning(null)
    const problem = results.find(result => result.name === 'stderr')?.text || ''
    if (!piece.cell) return problem
    if (halted) {
      // What was there before is still the best answer to show.
      if (!piece.cell.hasOutput) piece.cell.showResults(drawResults(scope, results, { whole: inPaper(piece) }), code)
      notices.error(problem)
      return problem
    }
    const missingBinding = /object '.+' not found|could not find function|there is no package called/.test(problem)
    const missing = missingBinding
      && cells().some(other => other !== piece && other.block.start < piece.block.start && !ran.has(other))
    const nodes = drawResults(scope, results, { whole: inPaper(piece) })
    if (missingSetupHint && missingBinding) {
      nodes.push(element('p', { className: 'nb-output-note nb-keep-source-hint' }, MISSING_SETUP_HINT))
    }
    if (sound) nodes.push(element('audio', { controls: true, src: URL.createObjectURL(sound), 'aria-label': 'Transformed result' }))
    piece.cell.showResults(nodes, code, { needsAbove: missing })
    const failed = Boolean(problem) && (/^Error/m.test(problem) || !problem.startsWith('Warning') && results.length === 1)
    // An error is not kept over output the page came with; a reload shows that again.
    if (failed && piece.cell.fromPage) return problem
    try { await runs(scope, runKey(piece), { source: code, results }) }
    catch (error) { notices.error(`This browser could not save the output for next time: ${error.message}`) }
    // This device has it either way; another one will say the code has to be run there.
    if (scope !== 'notebook') void adapter.saveRun?.(scope, runKey(piece), { source: code, results }).catch(error => console.warn(error.message))
    return failed ? problem : ''
  }

  // One R session, one chunk at a time, in the order asked for.
  function runMany(list) {
    const waiting = list.filter(piece => !piece.cell?.element.hasAttribute('data-running') && !piece.cell?.element.hasAttribute('data-queued'))
    for (const piece of waiting) piece.cell?.setRunning('queued')
    stopped = false
    for (const piece of waiting) {
      line = line.then(async () => {
        if (stopped) { piece.cell?.setRunning(null); return }
        await prepareSession(piece)
        await execute(piece)
      })
    }
    return line
  }
  let stopped = false
  // Setup nobody can see has to run before anything that depends on it. A page
  // that brings its own setup (a posted homework) has already said what to run.
  async function prepareSession(piece) {
    if ((metadata.setupChunks || []).length || lockedByDefault) return
    for (const other of cells()) {
      if (other.block.start >= piece.block.start || !other.hidden || ran.has(other)) continue
      const problem = await execute(other)
      if (problem) notices.error(`Setup chunk ${other.block.label || ''} did not run: ${problem.split('\n')[0]}`)
    }
  }

  /** In a paper, a plot has the size and the margins of the one Quarto put there. */
  const inPaper = piece => !lockedByDefault && adapter.name !== 'note' && piece.cell.fromPage

  function drawResults(scope, results, { buttons: withButtons = true, whole = false } = {}) {
    // R sends printed text a line at a time; a run of it is one thing to read.
    const joined = []
    for (const result of results) {
      const before = joined.at(-1)
      if (result.text && before?.lines) before.lines.push(result)
      else joined.push(result.text ? { lines: [result] } : result)
    }
    return joined.map(result => {
      const table = result.data?.['text/markdown']
      const svg = result.data?.['image/svg+xml']
      const png = result.data?.['image/png']
      if (table) {
        const holder = element('div', { className: 'nb-result nb-result-table', innerHTML: renderer.drawText(table) })
        const buttons = withButtons && library.saveButtons(scope, 'table', table)
        if (buttons) holder.append(buttons)
        return holder
      }
      if (svg || png) {
        const src = svg ? `data:image/svg+xml;base64,${toBase64(whole ? svg : trimSvg(svg))}` : `data:image/png;base64,${png}`
        return element('div', { className: 'nb-result nb-result-plot' }, element('img', { src, alt: 'R plot' }), withButtons ? library.saveButtons(scope, 'plot', src) : null)
      }
      if (!result.lines) return null
      const text = element('pre', { className: 'nb-text' })
      result.lines.forEach((line, index) => {
        if (index) text.append('\n')
        text.append(line.name === 'stderr' ? element('span', { className: 'nb-stderr' }, line.text) : line.text)
      })
      return withButtons ? scrollWindow(text) : text
    }).filter(Boolean)
  }

  /** Bring back what this chunk printed, or say that it has to be run. */
  async function restore(piece) {
    const { cell, runs: before } = piece
    const code = cell.text
    const scope = scopeOf(piece.block)
    const saved = await lastRun(scope, runKey(piece), code)
    if (pieces.get(piece.block) !== piece || piece.runs !== before || cell.text !== code) return
    if (saved?.source === code) cell.showResults(drawResults(scope, saved.results, { whole: inPaper(piece) }), code)
    else if (adapter.readRun && !piece.locked && !cell.hasOutput && piece.block.runnable && /^\s*[^#\s]/m.test(code)) {
      cell.wait(saved ? 'This code has changed since it was run. Run it again to see the result.' : 'Run this to see the result here.')
    }
  }

  // Code run on another device while this page was open.
  const runsSeen = new Map()
  async function lookForRuns() {
    const waiting = [...pieces.values()].filter(({ cell }) => cell?.waiting)
    if (!adapter.listRuns || !waiting.length) return
    const listed = await adapter.listRuns()
    for (const piece of waiting) {
      const key = `${scopeOf(piece.block)}.${runKey(piece)}`
      if (!listed[key] || listed[key] === runsSeen.get(key)) continue
      runsSeen.set(key, listed[key])
      void restore(piece)
    }
  }

  // ---- Work from another device.

  /** Move the page to `next`, a document that already holds everything written here. */
  receive = next => {
    next = next.replaceAll('\r\n', '\n')
    const codes = new Map([...pieces.values()].filter(({ cell }) => cell).map(piece => [piece, piece.cell.text]))
    const anchor = active && (active.piece?.cell ? active.piece.cell.code : active.editor.view.dom)
    const top = anchor?.getBoundingClientRect().top
    if (!active || !receiveAround(next)) {
      const session = active
      if (session) { active = null; session.dispose() }
      const old = doc.blocks
      if (doc.receive(next)) reconcile(old, doc.blocks, body)
    }
    refresh()
    for (const piece of pieces.values()) {
      if (!piece.cell || codes.get(piece) === piece.cell.text) continue
      if (codes.has(piece)) piece.cell.clear()
      void restore(piece)
    }
    const now = anchor?.isConnected ? anchor.getBoundingClientRect().top : top
    if (top !== undefined && Math.abs(now - top) > 1) scrollPage(now - top)
  }

  /** The same with something open: its editor, caret and keyboard stay as they are. */
  function receiveAround(next) {
    const { piece, editor } = active
    const before = doc.source.split('\n')
    const current = doc.splice(active.start, active.end, active.toSource(editor.text)).split('\n')
    let start = active.start
    let end = current.length - (before.length - active.end)
    while (start < end && !current[start].trim()) start++
    while (end > start && !current[end - 1].trim()) end--
    const after = next.split('\n')
    // Look in the same answer only: blank lines and `:::` are everywhere.
    const boxOf = (text, find) => [...walkBlocks(parseBlocks(text).children)].find(block => block.kind === 'div' && block.classes.includes('callout-answer') && find(block))
    const from = boxOf(current.join('\n'), block => block.start < start + 1 && block.end >= end)
    const to = from && boxOf(next, block => block.id === from.id)
    const [first, until_, base, until] = from && to ? [from.start + 1, from.end - 1, to.start + 1, to.end - 1] : [0, current.length, 0, after.length]
    const found = followLines(current.slice(first, until_), after.slice(base, until), start - first, end - first)
    let place = { start: base + found.start, end: base + found.end }
    let text = null
    let original = before.slice(active.start, active.end)
    if (piece?.cell) {
      const cells = [...walkBlocks(parseBlocks(next).children)].filter(block => block.kind === 'cell')
      const label = parseBlocks(active.toSource('')).children[0]?.label
      const cell = cells.find(block => found.kept ? block.start === place.start : label ? block.label === label : block.start >= place.start && block.end <= place.end)
      if (!cell || cell.engine !== piece.block.engine) return false
      place = { start: cell.start, end: cell.end }
      if (!found.kept) text = cell.code
      original = cellSource(cell, active.original).split('\n')
    } else if (!found.kept) text = after.slice(place.start, place.end).join('\n')

    const old = doc.blocks
    const kept = piece?.element
    if (doc.receive([...after.slice(0, place.start), ...original, ...after.slice(place.end)].join('\n'))) reconcile(old, doc.blocks, body)
    if (piece && (pieces.get(piece.block) !== piece || !kept.isConnected)) return false
    active.start = place.start
    active.end = place.start + original.length
    if (text !== null) {
      editor.follow(text)
      piece?.cell?.changed(text)
    }
    if (!piece?.cell) arrangeAround(active.holder)
    return true
  }

  /** Put what came in above or below an open piece on its own side, without moving the piece. */
  function arrangeAround(holder) {
    const beside = doc.all().map(block => ({ block, node: nodeOf(block) })).filter(({ node }) => node && node.parentElement === holder.parentElement && node !== active.piece?.element)
    const above = beside.filter(({ block }) => block.start < active.start).map(({ node }) => node)
    const below = beside.filter(({ block }) => block.start >= active.end).map(({ node }) => node)
    const follows = node => Boolean(holder.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)
    if (above.some(follows)) (active.piece?.element || holder).before(...above)
    if (below.some(node => !follows(node))) holder.after(...below)
  }

  // ---- Handing in.

  // The bar is at the top, and a student is done at the end: it is there again
  // after the last answer. Where there is room beside the page, Hand in also
  // stays in the corner while neither bar is on the screen.
  function handInElsewhere(lastAnswer) {
    const press = { type: 'button', className: 'nb-button nb-text-button nb-hand-in', onclick: () => void handIn() }
    const seen = new Map([[handInButtons[0], false]])
    if (lastAnswer) {
      const button = element('button', press, 'Hand in'), receipt = element('span', { className: 'nb-status nb-receipt', role: 'status' })
      lastAnswer.after(element('div', { className: 'nb-bar nb-ui nb-end-bar' }, endStatus, element('div', { className: 'nb-bar-tools' }, reviewButton(), button), receipt))
      handInButtons.push(button)
      handInReceipts.push(receipt)
      seen.set(button, false)
    }
    body.classList.add('nb-corner-room')
    const own = { doc: host.ownerDocument }
    const said = element('span', { ...own, className: 'nb-status nb-receipt' })
    const button = element('button', { ...own, ...press }, 'Hand in')
    const corner = element('div', { ...own, className: 'nb-ui nb-hand-in-corner', hidden: true }, said, button)
    host.append(corner)
    handInButtons.push(button)
    handInReceipts.push(said)
    const observer = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) seen.set(target, isIntersecting)
      corner.hidden = [...seen.values()].some(Boolean)
      // What was said here is in the bars too, and old news the next time.
      if (corner.hidden) said.replaceChildren()
    }, { threshold: 1 })
    for (const shown of seen.keys()) observer.observe(shown)
    window.addEventListener('pagehide', () => corner.remove(), { once: true })
  }

  function showReceipt(receipts, { submittedAt, contentRef, pagePath, pageUrl }) {
    const address = pageUrl || (contentRef && pagePath && `/docs/${encodeURIComponent(contentRef)}/${pagePath.split('/').map(encodeURIComponent).join('/')}`)
    for (const receipt of receipts) {
      receipt.replaceChildren(`Handed in ${new Date(submittedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}. `)
      if (address) receipt.append(element('a', { doc: receipt.ownerDocument, href: address, target: '_blank', rel: 'noopener' }, 'See what you handed in'))
    }
  }

  /** Each answer as the homework came, and the code in all of it, without what the website adds or blank lines. */
  const bare = text => text.split('\n').filter(line => line.trim() && !/^\s*#\|\s*(?:label:\s*cell-|autorun:)/.test(line)).map(line => line.trim()).join('\n')
  let came = null
  function asItCame() {
    if (came) return came
    const source = draft.metadata?.handedOut, blocks = source ? [...walkBlocks(parseBlocks((lockedByDefault ? stripClassroomAnswerPlaceholders(source) : source).replaceAll('\r\n', '\n')).children)] : []
    return came = { answers: new Map(blocks.filter(({ kind, id }) => kind === 'div' && id).map(box => [box.id, bare(box.children.map(({ raw }) => raw).join('\n'))])),
      code: new Set(blocks.filter(({ kind }) => kind === 'cell').map(({ code }) => bare(code))) }
  }

  /** The homework as it goes in, with the handwriting the class server does not have yet. */
  const withLate = (source, late) => placeDrawings(source.replaceAll('\r\n', '\n'), new Map([...late].map(([id, made]) => [id, made && made.path])))

  /** Each answer as it reads, with the results of the code as it is now. `undrawn` have strokes that are in no picture. */
  async function readAnswers(source, undrawn = []) {
    const found = new Map()
    const given = asItCame(), ran = new Set()
    const unrun = new Set(), empty = new Set(), twice = new Set()
    const footnotes = []
    async function draw(children, scope) {
      const nodes = []
      for (const block of children) {
        if (block.kind === 'cell') {
          nodes.push(renderer.draw(block))
          const saved = await lastRun(scope, block.label || runKeyOf(block.code), block.code)
          if (saved?.source === block.code) { ran.add(scope); nodes.push(...drawResults(scope, saved.results, { buttons: false })) }
          else if (block.code.trim()) {
            // What came with the homework is not the student's to have run.
            if (!given.code.has(bare(block.code))) unrun.add(scope)
            nodes.push(element('p', { className: 'tlda-hand-in-note' }, 'This code was not run on the website before it was handed in.'))
          }
        } else if (block.kind === 'footnote') {
          const [, label, text] = /^\[\^([^\]]+)\]:\s*([\s\S]*)$/.exec(block.raw)
          footnotes.push({ number: renderer.state.noteNumber(label), text })
        } else if (block.kind === 'div' && [...walkBlocks(block.children)].some(({ kind }) => kind === 'cell' || kind === 'footnote')) nodes.push(...await draw(block.children, scope))
        else nodes.push(renderer.draw(block))
      }
      return nodes
    }
    const boxes = [...walkBlocks(parseBlocks(source).children)].filter(block => block.kind === 'div' && block.classes.includes('callout-answer'))
    for (const { id } of questions) {
      const box = boxes.find(block => block.id === `ans-${id}`)
      if (!box) throw new Error(`The homework has no answer box for ${id}. Reload the page and try again.`)
      const answer = element('div', {}, ...await draw(box.children, id))
      for (const { number, text } of footnotes.splice(0)) answer.append(element('p', { innerHTML: `<sup>${number}</sup> ${renderer.inline(text.replace(/\s*\n\s*/g, ' '))}` }))
      const written = bare(box.children.map(({ raw }) => raw).join('\n'))
      if (!written || (written === given.answers.get(box.id) && !ran.has(id))) empty.add(id)
      if (box.raw.includes('**This answer was changed in two places.')) twice.add(id)
      found.set(id, answer)
    }
    const look = [
      [empty, 'without an answer'],
      [unrun, 'not run'],
      [twice, 'with two versions'],
      [new Set(undrawn), 'with handwriting left out'],
    ].filter(([ids]) => ids.size).map(([ids, words]) => ({ words, ids: [...ids] }))
    return { answers: found, look }
  }

  // ---- Review: the page with what goes in where the answers are written.
  function reviewButton() {
    const button = element('button', { type: 'button', className: 'nb-button nb-text-button nb-review', onclick: () => void openReview() }, 'Review')
    reviewButtons.push(button)
    return button
  }
  /** How far down the screen a question begins. */
  const topOf = id => {
    const { question, entry } = questions.find(other => other.id === id) || { entry: { element: body } }
    return (question || entry.element).getBoundingClientRect().top - visiblePart().top
  }

  const titleOf = ({ question } = {}) => (question?.querySelector('.theorem-title') || question?.querySelector('.callout-title-container'))?.textContent.trim() || ''
  /** What a question is called in the homework, by its number where it has one. */
  function numberOf(id) {
    const index = questions.findIndex(other => other.id === id)
    const title = titleOf(questions[index])
    return /\d+(?:\.\d+)*[a-z]?$/.exec(title)?.[0] || title || `question ${index + 1}`
  }
  /** The exercise the reader is at. */
  const reading = () => { const { top } = visiblePart(); return (questions.find(({ entry }) => entry.element.getBoundingClientRect().bottom > top + 60) || questions.at(-1))?.id }
  /** Change something above what is being looked at, and leave that where it is. */
  function still(change) {
    if (!review) return change()
    const here = reading(), top = topOf(here)
    change()
    scrollPage(topOf(here) - top)
  }

  /** Show `view` in place of the answers as they are written, with the reader at the same exercise. */
  function showReview(view, look) {
    const here = reading(), top = topOf(here)
    const old = review?.urls || []
    if (!review) {
      close()
      library.close()
      const own = { doc: host.ownerDocument }
      const title = element('span', { ...own, className: 'nb-status nb-receipt', role: 'status' }, 'What you’ll hand in')
      const press = element('button', { ...own, type: 'button', className: 'nb-button nb-text-button nb-hand-in', onclick: () => void handIn(), disabled: handingIn }, 'Hand in')
      const back = element('button', { ...own, type: 'button', className: 'nb-button nb-text-button', onclick: closeReview }, 'Back')
      const notes = element('details', { ...own, className: 'nb-review-notes' })
      review = { here, top, title, press, notes, urls: [], bar: element('div', { ...own, className: 'nb-ui nb-review-bar' }, back, title, press, notes) }
      const link = body.querySelector('.callout-exercise a[href], p a[href]')
      if (link) review.bar.style.setProperty('--nb-link', getComputedStyle(link).color)
      host.append(review.bar)
      handInButtons.push(press)
      handInReceipts.push(title)
      // A page that gets shorter would not stay where it is.
      if (!onCanvas) document.body.style.minHeight = `${document.documentElement.scrollHeight}px`
      for (const place of new Set([document.documentElement, host])) place.classList.add('nb-reviewing')
      if (!document.getElementById('nb-hand-in-style')) document.head.append(element('style', { id: 'nb-hand-in-style' }, HAND_IN_STYLE))
      drawing.review?.(true)
    }
    for (const { id, entry } of questions) {
      entry.body.querySelectorAll(':scope > .nb-reviewed').forEach(node => node.remove())
      const answer = view.answers.get(id)
      if (!answer.textContent.trim() && !answer.querySelector('img, embed, svg, video, audio, iframe')) answer.append(element('p', { className: 'nb-no-answer' }, 'No answer'))
      entry.body.append(answer)
    }
    const own = { doc: host.ownerDocument }
    // A phone has room for the counts, and has the numbers at a tap.
    const small = screenWindow.innerWidth <= 600, go = id => event => {
      event.preventDefault()
      if (small) review.notes.open = false
      scrollPage(topOf(id) - (review.bar.offsetHeight + 12) / drawnAt())
    }
    review.notes.hidden = !look.length
    review.notes.open = !small
    review.notes.replaceChildren(element('summary', own, look.map(({ words, ids }) => `${ids.length} ${words}`).join(' · ')),
      ...look.map(({ words, ids }) => element('p', own, `${ids.length} ${words}: `, ...ids.flatMap((id, at) => [...(at ? [', '] : []), element('a', { ...own, href: `#${id}`, onclick: go(id) }, numberOf(id))]))))
    review.urls = view.urls
    old.forEach(url => view.urls.includes(url) || URL.revokeObjectURL(url))
    scrollPage(topOf(here) - top)
  }

  function closeReview() {
    if (!review) return
    looks++
    const { here, top, title, press, bar: reviewBar, urls } = review
    review = null
    handInButtons.splice(handInButtons.indexOf(press), 1)
    handInReceipts.splice(handInReceipts.indexOf(title), 1)
    reviewBar.remove()
    for (const place of new Set([document.documentElement, host])) place.classList.remove('nb-reviewing')
    body.querySelectorAll('.nb-reviewed').forEach(node => node.remove())
    urls.forEach(url => URL.revokeObjectURL(url))
    drawing.review?.(false)
    scrollPage(topOf(here) - top)
    document.body.style.minHeight = ''
  }
  // There is nothing to write on in what goes in.
  for (const type of ['mousedown', 'click', 'dblclick', 'keydown', 'paste', 'drop']) {
    window.addEventListener(type, event => {
      if (review && event.target.closest?.('.nb-answer, .nb-cell') && !event.target.closest('a[href]')) event.stopImmediatePropagation()
    }, true)
  }

  async function openReview() {
    const mine = ++looks
    for (const button of reviewButtons) button.disabled = true
    try {
      close()
      const ids = questions.map(({ id }) => id)
      let view, look, words = 'What you’ll hand in'
      try {
        await draft.settle()
        const { late, failed } = await lateDrawings(), { revision } = draft
        const { answers: found, look: seen } = await readAnswers(withLate(draft.document, late), failed)
        view = answersIn(await buildHandIn({ answers: found, own: await adapter.ownFiles(revision), late, answersOnly: true }), ids)
        look = seen
      } catch (error) {
        // Out of reach of the class server it is what this device has, and says where that is.
        console.warn(`The review is from this device: ${error.message}`)
        const made = [...drawing.drawn?.() || []], drawn = made.filter(([, { path }]) => path)
        const source = placeDrawings(currentText().replaceAll('\r\n', '\n'), new Map([...[...drawing.changed].map(id => [id, null]), ...made.map(([id, { path }]) => [id, path])].filter(([, path]) => path !== undefined)))
        const read = await readAnswers(source, made.filter(([, { error }]) => error).map(([id]) => id))
        look = read.look
        view = answersHere(read.answers, new Map(drawn.map(([, { path, svg }]) => [path, svg])))
        words = `What you’ll hand in. Saved on this ${onPhone() ? 'phone' : 'device'}.`
      }
      // Somebody went back to work, handed in, or looked again while this was read.
      if (mine !== looks) { view.urls.forEach(url => URL.revokeObjectURL(url)); return }
      showReview(view, look)
      review.title.textContent = words
      review.press.textContent = 'Hand in'
      review.sent = false
    } finally { for (const button of reviewButtons) button.disabled = false }
  }

  async function handIn() {
    // One at a time, whichever button it is.
    if (handingIn) return
    handingIn = true
    const buttons = handInButtons, receipts = handInReceipts
    handInPressed = true
    const busy = is => buttons.forEach(button => { button.disabled = is })
    busy(true)
    const say = text => still(() => receipts.forEach(receipt => { receipt.textContent = text }))
    let built = null, lost = false
    try {
      close()
      say('Saving…')
      await draft.settle()
      const { late, failed } = await lateDrawings()
      const { revision } = draft
      const { answers: found, look } = await readAnswers(withLate(draft.document, late), failed)
      say('Handing in…')
      // Refused if anything was typed since, here or on another device.
      const own = await adapter.ownFiles(revision)
      built = { ...await buildHandIn({ answers: found, own, late }), press: [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('') }
      let sent
      try { sent = await adapter.handIn(built) }
      catch (error) {
        // An answer that got lost is not a refusal. The same hand-in again is the same hand-in.
        if (error.refused) throw error
        lost = true
        sent = await adapter.handIn(built)
      }
      // What went in is there to see, in the same place.
      looks++
      // It is in, whether or not it can be shown.
      try { showReview(answersIn(built, questions.map(({ id }) => id)), look) }
      catch (error) { console.error('What was handed in could not be shown here.', error); closeReview() }
      still(() => showReceipt(receipts, sent))
      if (!review) return
      const at = new Date(sent.submittedAt), today = at.toDateString() === new Date().toDateString()
      review.sent = true
      review.title.textContent = `Handed in ${at.toLocaleString([], { ...(today ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' })}`
      review.press.textContent = 'Hand in again'
    } catch (error) {
      say(built && (lost || !error.refused)
        ? 'The class server did not answer, so this may not have been handed in. Your work is saved. Press Hand in again when you are online.'
        : error.unreachable ? 'Not handed in. The class server isn’t answering. Your work is saved; press Hand in again when it’s back.'
          : `Not handed in. ${error.message}`)
    } finally { handingIn = false; busy(false) }
  }

  // ---- Opening and closing pieces.
  async function editor() {
    if (!editorModule) {
      editorModule = await loadEditor()
      editorModule.setVim(vimOn)
    }
    return editorModule
  }

  function liveUpdate(text) {
    const { start, end } = active
    active.dirty = true
    draft.update(doc.toText(doc.splice(start, end, active.toSource(text))))
  }
  const currentText = () => active ? doc.toText(doc.splice(active.start, active.end, active.toSource(active.editor.text))) : doc.text

  function close({ focus = false } = {}) {
    if (!active) return null
    const session = active
    active = null
    const { text } = session.editor
    const changed = text !== session.original
    session.dispose()
    if (changed) apply(doc.splice(session.start, session.end, session.toSource(text)))
    else if (session.dirty) draft.update(doc.text)
    else refresh()
    // The piece the caret was in, so the next insertion lands beside it.
    const at = doc.all().filter(block => pieces.has(block) && block.start >= session.start && block.start <= session.start + Math.max(1, text.split('\n').length))
    last = (at.length && pieces.get(at.at(-1))) || session.piece
    if (focus) last?.element?.focus?.({ preventScroll: true })
    return last
  }

  const options = piece => ({
    onChange(text) { liveUpdate(text); piece?.cell?.changed(text); showCaret() },
    onCaret: showCaret,
    onLeave: () => close(),
    onExit: direction => step(direction),
    onUndo: () => undo(),
    onRedo: () => redo(),
    onJoin: () => join(),
  })

  function openWith(module, piece, caret) {
    revealBar()
    const { block, cell } = piece
    if (cell) {
      active = {
        piece, start: block.start, end: block.end, original: block.code, home: piece.element.parentElement,
        toSource: code => cellSource(piece.block, code), dispose: () => { library.dock(null); cell.closeEditor() },
      }
      const foot = onPhone() ? spareLine() : null
      active.editor = cell.openEditor(parent => module.createCodeEditor(parent, block.code, {
        ...options(piece), caret, language: block.engine,
        onRun: () => cellActions.run(cell), onRunNext: () => { cellActions.run(cell); step(1, { wrap: false }) },
      }), foot)
    } else {
      const hiddenCode = piece.hidden && block.kind === 'cell'
      openProse(module, { start: block.start, end: block.end, text: hiddenCode ? block.raw : block.raw, piece, caret, after: piece.element })
    }
    active.editor.focus()
    refresh()
    showCaret()
  }

  function openProse(module, { start, end, text, piece = null, caret, after = null, home = null }) {
    revealBar()
    const holder = element('div', { className: 'nb-editing' })
    const model = piece && !piece.hidden ? piece.element : null
    if (model) {
      const look = getComputedStyle(/^(?:UL|OL|DIV|BLOCKQUOTE|FIGURE)$/.test(model.tagName) ? model.querySelector('p, li') || model : model)
      if (piece.block.kind === 'heading' || piece.block.kind === 'paragraph') {
        for (const name of ['fontSize', 'lineHeight', 'fontWeight', 'fontFamily', 'letterSpacing']) holder.style[name] = look[name]
      }
      const box = getComputedStyle(model)
      holder.style.marginTop = box.marginTop
      holder.style.marginBottom = box.marginBottom
    }
    const preview = element('div', { className: 'nb-tex-preview nb-blank', 'aria-hidden': 'true' })
    const foot = spareLine(preview)
    foot.style.setProperty('--nb-tall', `${Math.max(0, ...[...model?.querySelectorAll('.katex-display, .katex') || []].map(node => node.offsetHeight + 4))}px`)
    const entry = [...containers.values()].find(({ body: inside }) => inside === home)
    if (after) after.after(holder)
    else if (entry?.answer && inkIn(entry.answer) && onCanvas) inkIn(entry.answer).closest('.nb-piece').before(holder)
    else home.append(holder)
    holder.append(foot)
    if (piece) piece.element.classList.add('nb-away')
    active = {
      piece, start, end, original: text, holder, home: holder.parentElement, toSource: value => value,
      dispose() { active = null; library.dock(null); this.editor.destroy(); holder.remove(); piece?.element.classList.remove('nb-away') },
    }
    active.editor = module.createProseEditor(holder, text, {
      ...options(piece), caret, drawTex: source => renderer.inline(source), previewSlot: preview, findImage: path => library.find(path),
      label: piece ? 'Text' : 'New text',
    })
    foot.before(active.editor.view.dom)
    // The line takes the place of the space that was under the piece.
    // Unless it lies over what is below, and takes no room.
    if (getComputedStyle(foot).position !== 'absolute') holder.style.marginBottom = `${Math.max(0, parseFloat(getComputedStyle(holder).marginBottom) - foot.offsetHeight)}px`
    active.editor.focus()
  }

  const drawnAt = () => (screenWindow !== window && window.frameElement?.getBoundingClientRect().width / window.innerWidth) || 1

  /** A button's size in this page's pixels that is still a finger wide on screen. */
  const finger = () => `${Math.round(36 / between(0.4, drawnAt(), 1))}px`

  /** The part of this page on screen and above the keyboard, in the page's own pixels. */
  function visiblePart() {
    const view = screenWindow.visualViewport
    const [top, height] = view ? [view.offsetTop, view.height] : [0, screenWindow.innerHeight]
    const start = screenWindow === window ? 0 : window.frameElement.getBoundingClientRect().top
    return { top: (top - start) / drawnAt(), bottom: (top + height - start) / drawnAt() }
  }

  /** Bring a stretch of the page on screen, moving it no further than that takes. */
  function reveal(top, bottom, { start = false } = {}) {
    const seen = visiblePart()
    const room = 24 / drawnAt()
    const by = start || top < seen.top + room ? top - seen.top - room
      : bottom > seen.bottom - room ? Math.min(bottom - seen.bottom + room, top - seen.top - room) : 0
    if (Math.abs(by) < 1) return false
    scrollPage(by)
    return true
  }
  function show(node, options) {
    if (!onCanvas) { node.scrollIntoView({ block: options?.start ? 'start' : 'nearest' }); return }
    const box = node.getBoundingClientRect()
    reveal(box.top, box.bottom, options)
  }
  // The canvas does not know about the caret, so what is being typed keeps
  // itself on screen. The canvas moves a moment after it is asked to, and not
  // while somebody types very fast, so the next look waits for that: asked twice
  // it would move twice. Where it could not move yet, as when it does not know
  // how long the page has become, it is asked again.
  let looking = false
  let lookAgain = false
  let wroteAt = -Infinity
  function showCaret() {
    if (!onCanvas || !active) return
    wroteAt = performance.now()
    lookAgain = true
    if (looking) return
    looking = true
    let tries = 0
    const placed = () => window.frameElement.getBoundingClientRect().top
    const look = () => {
      lookAgain = false
      const view = active?.editor.view
      const at = view?.hasFocus && view.coordsAtPos(view.state.selection.main.head)
      const before = placed()
      // On a phone, with the line under the piece that holds the +, when both fit.
      const foot = at && body.querySelector('.nb-foot-phone')?.getBoundingClientRect().bottom
      const seen = visiblePart()
      const asked = at && reveal(at.top, foot && foot - at.top < (seen.bottom - seen.top) * 0.6 ? Math.max(foot, at.bottom) : at.bottom)
      const since = performance.now()
      const wait = () => {
        if (!asked) { if (lookAgain) requestAnimationFrame(look); else looking = false; return }
        if (placed() !== before) { tries = 0; requestAnimationFrame(look) }
        else if (pageIsMoving()) setTimeout(wait, performance.now() - since < 500 ? 16 : 100)
        else if (tries++ < 20) setTimeout(look, 100)
        else looking = false
      }
      requestAnimationFrame(wait)
    }
    requestAnimationFrame(look)
  }
  if (onCanvas) {
    // Until the canvas has made room for new lines, the browser scrolls inside
    // this frame to show them. Once it has, the caret is where it belongs, and
    // that can be off the screen.
    window.addEventListener('resize', () => { if (performance.now() - wroteAt < 3000) { const at = wroteAt; showCaret(); wroteAt = at } })
    screenWindow.visualViewport?.addEventListener('resize', showCaret)
    window.addEventListener('pagehide', () => screenWindow.visualViewport?.removeEventListener('resize', showCaret), { once: true })
  }

  /**
   * The open piece's own line at the bottom, there from the moment it opens:
   * the typeset math at its left and, on a phone, + at its right.
   */
  function spareLine(...content) {
    const foot = element('div', { className: 'nb-foot nb-ui' }, ...content)
    foot.addEventListener('mousedown', event => event.preventDefault())
    if (onPhone()) {
      foot.classList.add('nb-foot-phone')
      foot.style.setProperty('--nb-finger', finger())
      library.dock(foot, { visible: visiblePart, scale: drawnAt() })
    }
    // It may grow for a taller formula, but never shrinks back under the reader.
    new ResizeObserver(() => { foot.style.setProperty('--nb-tall', `${Math.max(foot.offsetHeight, parseFloat(foot.style.getPropertyValue('--nb-tall')) || 0)}px`) }).observe(foot)
    return foot
  }

  function open(piece, caret, anchor = null) {
    if (!piece || piece.locked) return
    if (active?.piece === piece) return
    const go = module => {
      const top = anchor?.getBoundingClientRect().top
      close()
      if (!pieces.has(piece.block)) return
      openWith(module, piece, caret)
      // Closing the piece above may have changed its height; hold still what was clicked.
      const now = (piece.cell ? piece.cell.code : active.editor.view.dom).getBoundingClientRect().top
      if (top !== undefined && Math.abs(now - top) > 1) scrollPage(now - top)
    }
    if (editorModule) go(editorModule)
    else void editor().then(go)
  }

  /** Start a new paragraph at a line of the source. */
  function write(at, { after = null, home = null, text = '' } = {}) {
    const go = module => {
      close()
      openProse(module, { start: at, end: at, text, after, home })
      active.original = ''
      refresh()
      showCaret()
    }
    if (editorModule) go(editorModule)
    else void editor().then(go)
  }

  const editable = () => doc.all().map(block => pieces.get(block)).filter(piece => piece && !piece.locked && !isInk(piece.block) && (!piece.hidden || showHidden))
  function step(direction, { wrap = true } = {}) {
    const from = active
    const list = editable()
    let next
    if (from.piece) next = list[list.indexOf(from.piece) + direction]
    else next = direction < 0 ? list.filter(piece => piece.block.end <= from.start).at(-1) : list.find(piece => piece.block.start >= from.end)
    if (!next || scopeOf(next.block) !== scopeOf(from.piece?.block || { start: from.start, end: from.end })) return !wrap
    const text = next.cell ? next.block.code : next.block.raw
    open(next, direction > 0 ? 0 : text.length)
    return true
  }

  function join() {
    if (!active?.piece || active.piece.cell) return false
    const list = editable()
    const previous = list[list.indexOf(active.piece) - 1]
    if (!previous || previous.cell || previous.hidden || previous.block.kind === 'math' || active.piece.block.kind === 'math' || previous.block.children || scopeOf(previous.block) !== scopeOf(active.piece.block)) return false
    const { text } = active.editor
    const { block } = previous
    const { end } = active
    active.editor.destroy()
    library.dock(null)
    const session = active
    active = null
    session.dispose = () => {}
    session.piece.element.classList.remove('nb-away')
    body.querySelector('.nb-editing')?.remove()
    apply(doc.splice(block.start, end, block.raw + text))
    const merged = doc.all().find(other => other.start === block.start && pieces.has(other))
    if (merged) open(pieces.get(merged), block.raw.length)
    return true
  }

  /** Undo within reach where a chunk was deleted, when the bar is off the screen. */
  let undoHere = null
  function offerUndo(before, home) {
    undoHere?.remove()
    const bar = undoButton.getBoundingClientRect()
    const { top, bottom } = visiblePart()
    if (bar.top >= top && bar.bottom <= bottom) return
    const button = iconButton('restore', 'Undo', () => undo(), { className: 'nb-plus' })
    const here = element('div', { className: 'nb-undo-here nb-ui' }, button)
    here.style.setProperty('--nb-finger', finger())
    if (before?.isConnected) before.after(here)
    else home.prepend(here)
    undoHere = here
    setTimeout(() => here.remove(), 8000)
  }

  function undo() {
    undoHere?.remove()
    if (active) close()
    const old = doc.blocks
    if (!doc.undo()) return false
    afterChange(old)
    return true
  }
  function redo() {
    if (active) return false
    const old = doc.blocks
    if (!doc.redo()) return false
    afterChange(old)
    return true
  }

  // ---- Inserting. Where: at the caret, else after the piece last touched.
  function insertionPoint() {
    if (last && pieces.get(last.block) === last && !last.locked) return { at: last.block.end, after: last.element }
    const answer = [...containers].find(([, entry]) => entry.answer)
    if (answer) return { at: answer[0].end - 1, home: answer[1].body, after: nodeOf(answer[0].children.at(-1)) }
    const end = editable().at(-1)
    return end ? { at: end.block.end, after: end.element } : { at: doc.source.split('\n').length, home: body }
  }
  const insertScope = () => scopeOf(active ? { start: active.start, end: active.end } : last && pieces.get(last.block) === last ? last.block : { start: insertionPoint().at, end: insertionPoint().at })

  function insertChunk() {
    const scope = insertScope()
    const chunk = newChunk('', { webr, label: labelFor(scope) })
    if (active && !active.piece?.cell) {
      const { start, end } = active
      const { text, caret } = active.editor
      const before = text.slice(0, caret).trimEnd()
      const parts = [before, chunk, text.slice(caret).trim()].filter(Boolean)
      const session = active
      active = null
      session.dispose()
      apply(doc.splice(start, end, parts.join('\n\n')))
      openAt(start + (before ? before.split('\n').length : 0))
      return
    }
    if (active) close()
    const { at } = insertionPoint()
    apply(doc.splice(at, at, chunk))
    openAt(at)
  }

  function insertMarkdown(text, { block = false } = {}) {
    if (active && !active.piece?.cell) { active.editor.insert(!block && /\S$/.test(active.editor.text.slice(0, active.editor.caret)) ? ` ${text}` : text, { block }); return }
    if (active) close()
    const { at } = insertionPoint()
    apply(doc.splice(at, at, text))
    const added = doc.all().find(other => pieces.has(other) && other.start >= at)
    if (added) last = pieces.get(added)
  }

  /** Another picture in place of `path`, everywhere it is shown: one step to undo. */
  function replaceMarkdown(path, next) {
    close()
    const text = adapter.inPlace(currentText(), path, next)
    return text !== currentText() && apply(text)
  }

  // A photo goes in after what was being written, as a picture and a step of its own to undo.
  function addToAnswer(scope, text, name) {
    const there = Boolean(active || (last && pieces.get(last.block) === last)) && insertScope() === scope
    close()
    const answer = [...containers].find(([, entry]) => entry.answer === scope)
    const at = last && pieces.get(last.block) === last && !last.locked && scopeOf(last.block) === scope ? last.block.end
      : answer ? answer[0].end - 1 : insertionPoint().at
    apply(doc.splice(at, at, text))
    const added = doc.all().find(other => pieces.has(other) && other.start >= at)
    if (added) last = pieces.get(added)
    const index = questions.findIndex(({ id }) => id === scope)
    const title = titleOf(questions[index])
    const where = index < 0 ? `${name} is on the page.` : `${name} is in your answer to ${title || `question ${index + 1}`}.`
    if (there) notices.say(where)
    else notices.tell(where)
  }

  // ---- Handwriting. The canvas around the page has the strokes, and asks here
  // which answer they are in and where that is; here they have a place of their
  // own among the words, which the picture of them fills wherever the page is read.
  const rooms = element('style')
  document.head.append(rooms)
  const answerAt = (x, y) => {
    const under = document.elementFromPoint(x, y)
    return under && [...containers.values()].find(({ answer, element: box }) => answer && box.contains(under)) || null
  }
  const inkIn = id => [...containers.values()].find(({ answer }) => answer === id)?.element.querySelector('.nb-image > img[data-nb-image*="-drawing-"]')
  /** The answer a point is beside: between the top of its question and its own end, or nearest to that. */
  function nearestAnswer(y) {
    const away = ({ question, entry }) => Math.max((question || entry.element).getBoundingClientRect().top - y, y - entry.element.getBoundingClientRect().bottom, 0)
    return questions.reduce((best, next) => away(next) < away(best) ? next : best).id
  }
  /** Take in a change the strokes make to the text, around whatever is being typed. */
  function takeIn(paths) {
    const now = currentText().replaceAll('\r\n', '\n'), next = placeDrawings(now, paths)
    if (next === now) return
    if (active) receive(next)
    else {
      const old = doc.blocks
      if (doc.set(next, { undoable: false })) reconcile(old, doc.blocks, body)
    }
    draft.update(currentText())
    refresh()
  }
  /** An answer's paragraphs and plots as they stand on the page, without its code and its ink. */
  function paragraphs(id) {
    const [box] = [...containers].find(([, { answer }]) => answer === id) || []
    let waiting = false
    const found = (box?.children || []).filter(child => !isInk(child) && !pieces.get(child)?.hidden).flatMap(block => {
      const node = nodeOf(block)
      if (!node?.isConnected) return []
      if (block.kind !== 'cell') return [{ said: block.raw, node }]
      const plots = [...node.querySelectorAll('.nb-result-plot')]
      waiting ||= !plots.length
      return plots.map((plot, index) => ({ said: `${block.code}\nplot ${index}`, node: plot }))
    })
    return { nodes: found.map(({ node }) => node), keys: wordKeys(found.map(({ said }) => said)), waiting }
  }
  const pinned = new Set(), inPicture = new Map()
  const drawing = {
    /** Set by the canvas: each answer's strokes as a picture, as they are now, and what to do when the page has moved about. */
    drawn: null,
    /** And the answers whose strokes changed on this device, until the class server has them that way. */
    changed: new Set(),
    onLayout: null,
    /** Set by the canvas too: take the ink and the pens away while what goes in is looked at, and bring them back. */
    review: null,
    answerAt: (x, y) => answerAt(x, y)?.answer || null,
    /** Show which answer something held over the page would go into, if any. */
    over(id = null) { for (const { answer, element: box } of containers.values()) box.classList.toggle('nb-drop', Boolean(answer) && answer === id) },
    /** Where an answer's strokes are laid out from; with `make`, an answer without any gets a place for them. */
    place(id, make = false) {
      if (make && !inkIn(id)) takeIn(new Map([[id, firstDrawingPath(id)]]))
      const box = inkIn(id)?.parentElement.getBoundingClientRect()
      return box ? { x: box.left, y: box.top } : null
    },
    /** The typed words that ink at `box` is on, if any, for a stroke from `start` to carry with it. */
    words(id, box, start, scale) {
      if (active) close()
      const { nodes, keys } = paragraphs(id)
      const on = nodes.flatMap((node, index) => touches(box, node) ? [index] : [])
      if (!on.length) return null
      const [first, end] = [on[0], on.at(-1) + 1], corner = nodes[first].getBoundingClientRect()
      return { key: keys[first], n: first, all: keys, x: (start.x - corner.left) * scale, y: (start.y - corner.top) * scale,
        at: Date.now(), words: readWords(nodes.slice(first, end), keys.slice(first, end), scale) }
    },
    /**
     * Where the words a stroke is on are now: `{ x, y }`, with `on` when they
     * read differently since; null when they are gone, and undefined while
     * somebody is writing in them.
     */
    follow(id, on, scale) {
      const { nodes, keys, waiting } = paragraphs(id)
      const said = on.words.runs.map(({ t = '' }) => t).join(' ')
      const index = findWords(on.all, on.all.indexOf(on.key), keys, said, nodes.map(node => node.matches('.nb-result-plot') ? '' : node.textContent))
      // A plot is not there before its result has been brought back.
      if (index < 0) return waiting && on.words.runs.some(({ a }) => a) ? undefined : null
      const span = Math.min(on.words.keys.length, nodes.length - index)
      if (nodes.slice(index, index + span).some(node => node.classList.contains('nb-away'))) return undefined
      // Wider than there is room for here.
      if (on.words.w / scale > nodes[index].parentElement.clientWidth + 8) return { wide: true }
      // The same width as where it was drawn, so that the lines break in the same places.
      for (const node of nodes.slice(index, index + span)) {
        const width = `${on.words.w / scale}px`
        if (!node.style.width && Math.abs(node.offsetWidth - on.words.w / scale) < 1) continue
        if (node.style.width !== width) node.style.width = width
        pinned.add(node)
      }
      const { left, top } = nodes[index].getBoundingClientRect()
      const same = on.words.keys.every(([key], at) => keys[index + at] === key)
      return { x: left, y: top, nodes: nodes.slice(index, index + span), ...(same ? {} : { on: { ...on, key: keys[index], n: index, all: keys, at: Date.now(),
        words: readWords(nodes.slice(index, index + span), keys.slice(index, index + span), scale) } }) }
    },
    /**
     * Answers whose ink is wider than this screen show its picture instead, made
     * to fit. Returns the strokes that are in the pictures shown.
     */
    pictures(wide) {
      const shown = []
      const placed = wide.length ? placedDrawings(currentText()) : null, made = wide.length ? drawing.drawn() : null
      for (const { answer, element: box } of containers.values()) {
        if (!answer) continue
        const path = wide.includes(answer) ? placed.get(answer) : null
        const ready = Boolean(path) && path !== firstDrawingPath(answer)
        box.classList.toggle('nb-ink-picture', ready)
        // One that was drawn since stays as it is until the picture has it.
        if (ready && made.get(answer)?.path === path) inPicture.set(answer, made.get(answer).shapes)
        if (ready) shown.push(...inPicture.get(answer) || [])
      }
      return shown
    },
    /** Words nothing is written on any more go back to the page's own width. */
    unpin(held) { for (const node of pinned) if (!held.has(node)) { node.style.width = ''; pinned.delete(node) } },
    /** How tall each answer's strokes are. An answer that is not named has none, and a place nobody has drawn in goes. */
    room(heights) {
      const css = Object.entries(heights).map(([id, height]) => `#${CSS.escape(`ans-${id}`)} .nb-image { --nb-ink: ${Math.ceil(height)}px; }`).join('\n')
      if (rooms.textContent !== css) rooms.textContent = css
      const unused = [...placedDrawings(currentText())].filter(([id, path]) => !(id in heights) && path === firstDrawingPath(id))
      if (unused.length) takeIn(new Map(unused.map(([id]) => [id, null])))
    },
    /**
     * Keep a drawing from outside the answers in the Library. The same strokes
     * saved before, or some of them, are the same drawing: the new picture takes
     * the old one's place wherever it is used.
     */
    async save({ svg, shapes, y }) {
      const drawings = library.drawings()
      const earlier = drawings.find(({ meta }) => meta.ink.shapes.some(id => shapes.includes(id)))
      const number = earlier?.meta.ink.number ?? Math.max(0, ...drawings.map(({ meta }) => meta.ink.number)) + 1
      const data = `data:image/svg+xml;base64,${btoa(Array.from(new TextEncoder().encode(svg), byte => String.fromCharCode(byte)).join(''))}`
      const saved = await library.addDrawing(earlier?.scope || nearestAnswer(y), data, { number, shapes })
      if (!saved) return false
      if (earlier && currentText().includes(`](${earlier.path})`)) {
        close()
        apply(doc.text.replaceAll(`](${earlier.path})`, `](${saved.path})`))
      }
      notices.tell(earlier ? `${saved.name} is saved again.` : `${saved.name} is in the Library, under +.`)
      if (earlier) void Promise.resolve(draft.settle?.()).then(() => library.retire(earlier)).catch(error => console.warn(error.message))
      return true
    },
  }
  if (onCanvas && adapter.hasDrawing) document.documentElement.classList.add('nb-canvas')
  new ResizeObserver(() => drawing.onLayout?.()).observe(body)

  /** Answers that `text`, from the class server, has with the strokes this device shows are no longer waited for. */
  function inkArrived(text) {
    if (!drawing.changed.size) return
    const wanted = drawing.drawn(), held = placedDrawings(text)
    for (const id of drawing.changed) if (!wanted.get(id)?.error && wanted.get(id)?.path === held.get(id)) drawing.changed.delete(id)
  }

  /**
   * Wait until the homework on the server has the strokes that were drawn and
   * erased on this device, and answer with what it still lacks: `late` has the
   * picture for each of those answers, or null where the last stroke is gone.
   * What another device drew is the server's to know, which may be ahead of this
   * canvas. `failed` are the answers whose strokes no picture could be made of.
   */
  async function lateDrawings() {
    // Another device may have saved since this page last asked.
    await draft.refresh()
    await draft.settle()
    if (!drawing.drawn) return { late: new Map(), failed: [] }
    for (const end = Date.now() + 8000; ;) {
      inkArrived(draft.document)
      const wanted = drawing.drawn()
      const failed = [...wanted].filter(([, { error }]) => error).map(([id]) => id)
      const late = new Map([...drawing.changed].filter(id => !failed.includes(id)).map(id => [id, wanted.get(id) || null]))
      if (!late.size || Date.now() > end) return { late, failed }
      await new Promise(resolve => setTimeout(resolve, 250))
      await draft.refresh()
      await draft.settle()
    }
  }

  library = createLibrary({
    adapter, host, renderer, notices, pdfjsBase, camera: phone || coarse,
    isHomework: lockedByDefault || adapter.name === 'classroom',
    getScope: insertScope, getSource: currentText, insertChunk, insertMarkdown, replaceMarkdown, addToAnswer,
    onChange: redrawImages,
    onOpen(open) {
      body.querySelector('.nb-insert-here')?.classList.remove('nb-insert-here')
      if (open && !active) insertionPoint().after?.classList.add('nb-insert-here')
    },
  })

  function redrawImages() {
    for (const piece of [...pieces.values()]) {
      for (const image of piece.element?.querySelectorAll?.('[data-nb-image]') || []) {
        const found = library.find(image.dataset.nbImage)
        if (found && image.getAttribute('src') !== found.url) image.src = found.url
      }
    }
  }

  // Until the writer picks a size, a photo leaves room for what is around it.
  const fitPhotos = () => body.style.setProperty('--nb-photo-height', `${Math.round(screenWindow.innerHeight * 0.45 / drawnAt())}px`)
  let screenWidth = 0
  function fitScreen() {
    // A phone's bars change its height while it scrolls; only a turn or a new window counts.
    if (screenWindow.innerWidth === screenWidth) return
    screenWidth = screenWindow.innerWidth
    fitPhotos()
  }
  fitScreen()
  screenWindow.addEventListener('resize', fitScreen)
  window.addEventListener('pagehide', () => screenWindow.removeEventListener('resize', fitScreen), { once: true })

  // ---- Images: drag the corner, and the width goes into the source.
  function addResizers(piece) {
    if (piece.locked) return
    piece.element.querySelectorAll('img[data-nb-image]').forEach((image, index) => {
      const frame = element('span', { className: 'nb-image' })
      frame.style.width = image.style.width
      image.style.width = ''
      image.replaceWith(frame)
      const grip = iconButton('resize', 'Drag to resize', null, { className: 'nb-grip nb-ui' })
      frame.append(image, grip)
      const width = () => Math.round(100 * frame.getBoundingClientRect().width / Math.max(1, frame.parentElement.clientWidth))
      const store = percent => {
        const { block } = piece
        const matches = [...block.raw.matchAll(/!\[(?:\\.|[^\]\\])*\]\([^)]*\)/g)]
        const at = matches[index].index + matches[index][0].length
        const rest = block.raw.slice(at)
        const attributes = classroomImageAttributes(rest)
        const next = attributes?.width ? rest.slice(0, attributes.width.from) + `${percent}%` + rest.slice(attributes.width.to)
          : attributes ? rest.slice(0, attributes.text.length - 1) + ` width=${percent}%` + rest.slice(attributes.text.length - 1)
            : `{width=${percent}%}${rest}`
        close()
        apply(doc.splice(block.start, block.end, block.raw.slice(0, at) + next))
      }
      grip.addEventListener('pointerdown', event => {
        event.preventDefault()
        grip.setPointerCapture(event.pointerId)
        const left = frame.getBoundingClientRect().left
        const full = frame.parentElement.clientWidth
        const before = frame.style.width
        const move = moved => { frame.style.width = `${Math.max(10, Math.min(100, Math.round(100 * (moved.clientX - left) / full)))}%` }
        const end = ended => {
          grip.removeEventListener('pointermove', move)
          grip.removeEventListener('pointerup', end)
          grip.removeEventListener('pointercancel', end)
          if (ended.type === 'pointerup' && frame.style.width !== before) store(width())
          else frame.style.width = before
        }
        grip.addEventListener('pointermove', move)
        grip.addEventListener('pointerup', end)
        grip.addEventListener('pointercancel', end)
      })
      grip.addEventListener('keydown', event => {
        const change = { ArrowLeft: -5, ArrowRight: 5 }[event.key]
        if (!change) return
        event.preventDefault()
        store(Math.max(10, Math.min(100, width() + change)))
      })
    })
  }

  // ---- Clicks. Reading comes first: selecting text, following a link and
  // clearing a selection never open anything.
  let press = null
  let selecting = false
  document.addEventListener('pointerdown', event => {
    if (!editorModule) void editor()
    selecting = !getSelection().isCollapsed && !event.target.closest?.('.cm-editor')
    // On the screen: the page itself may be moving under the finger.
    press = { x: event.screenX, y: event.screenY, at: event.timeStamp, touch: event.pointerType !== 'mouse' }
  }, true)
  if ('requestIdleCallback' in window) requestIdleCallback(() => { if (coarse) void editor() })
  document.addEventListener('pointerover', () => { if (!editorModule) void editor() }, { once: true })

  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : event.target.parentElement
    if (!target || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (!download.root.contains(target)) download.root.open = false
    if (target.closest('.nb-empty')) { openEmpty(target.closest('.nb-empty')); return }
    // Beside a chunk's controls is the gap above it.
    const beside = target.matches('.nb-cell-bar')
    if (target.closest(CONTROLS) && !beside) return
    const photo = target.closest('.nb-image > img')
    if (selecting || !getSelection().isCollapsed) return
    if (press && event.detail && Math.hypot(event.screenX - press.x, event.screenY - press.y) > 6) return
    // A held finger is asking for a selection, whether or not it got one.
    if (press?.touch && event.detail && event.timeStamp - press.at > 400) return
    library.close()
    // An empty answer is one thing to tap, edge to edge.
    const blank = target.closest('.nb-answer')?.querySelector('.nb-empty:not([hidden])')
    if (blank) { openEmpty(blank); return }
    let node = target
    while (node && node !== body && !pieceOf.has(node)) node = node.parentElement
    const piece = node && node !== body && !beside ? pieceOf.get(node) : null
    if (piece && isInk(piece.block)) {
      close()
      const above = siblings(piece)[0]
      if (pieces.has(above)) open(pieces.get(above), above.raw.length)
      return
    }
    if (piece && photo) { close(); showPhoto(piece, photo); return }
    if (piece && pieces.get(piece.block) === piece && !piece.locked) {
      if (piece.cell && !target.closest('.nb-code')) { close(); touch(piece); return }
      open(piece, caretFrom(event, piece), piece.cell ? piece.cell.code : piece.element)
      return
    }
    const wasOpen = Boolean(active)
    const activeScope = active ? scopeOf({ start: active.start, end: active.end }) : null
    const activeWasCell = Boolean(active?.piece?.cell)
    const clickedAnswer = [...containers].find(([, entry]) => entry.answer && entry.element.contains(target))
    close()
    body.querySelector('.nb-current')?.classList.remove('nb-current')
    // The homework's own code cannot be changed, but it can be run.
    if (piece?.cell) { piece.element.classList.add('nb-current'); return }
    if ((!wasOpen || (clickedAnswer && (clickedAnswer[1].answer !== activeScope || activeWasCell))) && body.contains(target)) writeInGap(event)
  })
  document.addEventListener('keydown', event => {
    const mod = event.metaKey || event.ctrlKey
    if (event.target.closest?.('.cm-editor, input, textarea')) return
    if (event.target.classList?.contains('nb-empty') && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); openEmpty(event.target); return }
    if (mod && event.key.toLowerCase() === 'z' && (event.shiftKey ? redo() : undo())) event.preventDefault()
  })

  /** A photo opens at full size; its Markdown is one more tap away. */
  function showPhoto(piece, image) {
    const index = [...piece.element.querySelectorAll('.nb-image > img')].indexOf(image)
    const { raw } = piece.block
    openPhotoView({
      host, src: image.currentSrc || image.src, alt: image.alt,
      onEdit: () => {
        const at = [...raw.matchAll(/!\[(?:\\.|[^\]\\])*\]\([^)]*\)/g)][index]
        open(piece, at ? at.index + at[0].length : raw.length)
      },
    })
  }

  /** On a touch screen, tapping a figure is how its chunk's controls appear. */
  function touch(piece) {
    body.querySelector('.nb-current')?.classList.remove('nb-current')
    piece.element.classList.add('nb-current')
    last = piece
  }

  function openEmpty(node) {
    const found = [...containers].find(([, entry]) => entry.empty === node)
    if (!found) return
    node.hidden = true
    write(found[0].children.find(isInk)?.start ?? found[0].end - 1, { home: found[1].body })
  }

  /** Below the last piece of an answer, or beside a chunk, a click starts new text. */
  function writeInGap(event) {
    if (textLocked) return
    const target = event.target instanceof Element ? event.target : event.target?.parentElement
    const answer = target ? [...containers].find(([, entry]) => entry.answer && entry.element.contains(target)) : null
    const list = editable().filter(piece => !piece.hidden)
    let above = null
    let below = null
    for (const piece of list) {
      const box = piece.element.getBoundingClientRect()
      if (!box.width) continue
      if (!answer && (event.clientX < box.left || event.clientX > box.right)) continue
      if (answer && scopeOf(piece.block) !== answer[1].answer) continue
      if (box.bottom <= event.clientY) above = piece
      else if (box.top >= event.clientY) { below = piece; break }
    }
    const near = piece => piece && Math.min(Math.abs(piece.element.getBoundingClientRect().bottom - event.clientY), Math.abs(piece.element.getBoundingClientRect().top - event.clientY)) < 48
    if (above && ((answer && !below) || (near(above) && (above.cell || below?.cell)))) {
      if (!editorModule) last = above
      write(above.block.end, { after: above.element })
      return
    }
    if (answer) {
      const inAnswer = list.filter(piece => scopeOf(piece.block) === answer[1].answer)
      const tail = above || inAnswer.at(-1)
      if (tail) {
        if (!editorModule) last = tail
        write(tail.block.end, { after: tail.element })
      } else {
        write(answer[0].children.find(isInk)?.start ?? answer[0].end - 1, { home: answer[1].body })
      }
    }
  }

  function caretFrom(event, piece) {
    const spot = document.caretPositionFromPoint?.(event.clientX, event.clientY)
    const range = !spot && document.caretRangeFromPoint?.(event.clientX, event.clientY)
    const node = spot ? spot.offsetNode : range?.startContainer
    const offset = spot ? spot.offset : range?.startOffset
    if (!node || !piece.element.contains(node)) return undefined
    if (piece.cell) {
      const lineNode = (node.nodeType === 1 ? node : node.parentElement).closest('.nb-line')
      if (!lineNode) return piece.block.code.length
      const lines = piece.block.code.split('\n')
      const number = [...lineNode.parentElement.children].indexOf(lineNode)
      const part = lineNode.querySelector('.nb-line-code')
      const before = lines.slice(0, number).join('\n').length + (number ? 1 : 0)
      if (!part.contains(node)) return before + (event.clientX > part.getBoundingClientRect().left ? lines[number].length : 0)
      const reach = document.createRange()
      reach.setStart(part, 0)
      reach.setEnd(node, offset)
      return before + Math.min(lines[number].length, reach.toString().replace('\u200b', '').length)
    }
    return sourceCaret(piece, node, offset)
  }

  function sourceCaret(piece, node, offset) {
    const { raw } = piece.block
    const tex = texRanges(raw)
    const own = node.nodeType === 1 ? node : node.parentElement
    const inMath = own.closest('.math, .katex')
    if (inMath) {
      const outer = inMath.closest('.math') || inMath
      const all = [...piece.element.querySelectorAll('.math')]
      const at = tex[all.indexOf(outer)]
      return at ? at.from + (at.display ? /^\$\$\s*/.exec(raw.slice(at.from))[0].length : 1) : 0
    }
    const reach = document.createRange()
    reach.setStart(piece.element, 0)
    reach.setEnd(node, offset)
    const holder = document.createElement('div')
    holder.append(reach.cloneContents())
    holder.querySelectorAll('.math, .katex, .theorem-title, .header-section-number, .nb-ui').forEach(drop => drop.remove())
    const count = wordsOf(holder.textContent).join('').length
    const skip = new Uint8Array(raw.length)
    const cover = (from, to) => skip.fill(1, from, to)
    tex.forEach(({ from, to }) => cover(from, to))
    for (const match of raw.matchAll(/\]\([^)]*\)|\{[^{}\n]*\}|`r [^`]*`|^#{1,6}\s|^\s*\d+[.)]\s/gm)) cover(match.index, match.index + match[0].length)
    let seen = 0
    let at = 0
    while (at < raw.length && (seen < count || skip[at])) {
      if (!skip[at]) seen += wordsOf(raw[at]).join('').length
      if (seen >= count && !skip[at]) { at++; break }
      at++
    }
    // Just before a word, not just after the last one.
    if (/\s$/.test(holder.textContent)) while (at < raw.length && (skip[at] || !wordsOf(raw[at]).length) && raw[at] !== '\n') at++
    return at
  }

  // ---- Questions one at a time on a phone; a code to get there otherwise.
  if (phone && questions.length) {
    const position = element('span')
    const previous = element('button', { type: 'button', className: 'nb-button nb-text-button', onclick: () => turn(index - 1) }, 'Previous')
    const next = element('button', { type: 'button', className: 'nb-button nb-text-button', onclick: () => turn(index + 1) }, 'Next')
    const nav = element('nav', { className: 'nb-questions nb-ui', 'aria-label': 'Homework questions' }, previous, position, next)
    bar.before(nav)
    let index = 0
    const turn = to => {
      close()
      index = to
      questions.forEach(({ question, entry }, at) => {
        question?.classList.toggle('nb-gone', at !== index)
        entry.element.classList.toggle('nb-gone', at !== index)
      })
      last = pieces.get(questions[index].block.children.at(-1)) || null
      previous.disabled = index === 0
      next.disabled = index === questions.length - 1
      position.textContent = `Question ${index + 1} of ${questions.length}`
      show(nav, { start: true })
    }
    turn(0)
  } else {
    const transfer = adapter.getTransferInfo?.()
    if (transfer?.qrUrl && !onPhone()) {
      bar.before(element('section', { className: 'nb-transfer nb-ui' },
        element('img', { src: transfer.qrUrl, alt: 'Scan to open question 1 on your phone' }),
        element('div', {}, element('div', {}, transfer.heading || 'Continue on your phone'), element('a', { href: transfer.phoneUrl }, 'Open phone view'))))
    }
  }

  // ---- Bring back this reader's own work, pictures first so none is drawn missing.
  await library.refresh()
  if (draft.document !== published) {
    const old = doc.blocks
    if (doc.set(draft.document, { undoable: false })) reconcile(old, doc.blocks, body)
  }
  refresh()
  sayCorrected({ corrected: draft.metadata?.corrected, body, bar, remember: adapter.cacheKey, show })
  const poll = Number(adapter.capabilities?.pollIntervalMs) || 0
  if (poll) {
    const look = async () => {
      await Promise.resolve(draft.refresh?.()).then(lookForRuns).catch(error => console.warn(error.message))
      await library.refresh()
    }
    window.addEventListener('focus', look)
    document.addEventListener('visibilitychange', () => { if (!document.hidden) void look() })
    setInterval(look, poll)
  }
  void Promise.all(cells().filter(piece => piece.cell).map(restore))
  void katexReady.then(katex => {
    if (!katex || renderer.state.katex) return
    renderer.state.katex = katex
    for (const [block, piece] of pieces) {
      if (piece.element?.querySelector?.('.math') && !piece.element.querySelector('.katex') && drawn.get(block.raw) !== piece.element) {
        const node = renderer.draw(block, piece.element)
        piece.element.replaceWith(node)
        register(block, node)
      }
    }
  })
  if (host !== document.body) window.addEventListener('pagehide', () => { library.destroy(); notices.destroy() }, { once: true })

  return { adapter, engine, doc, pieces, items, close, undo, redo, library, drawing, bar, tools, get active() { return active }, currentText,
    /** Another text for the whole document, which Undo takes back. */
    replace(text) { close(); apply(text) } }
}

const between = (low, value, high) => Math.max(low, Math.min(high, value))

function hash(text) {
  let value = 0x811c9dc5
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 0x01000193) >>> 0
  return value.toString(36)
}

function toBase64(text) {
  let binary = ''
  const bytes = new TextEncoder().encode(text)
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}
