/**
 * Hover for type in the Paper ⇄ Lean column: resting the pointer on Lean code
 * shows the type Lean elaborated for the smallest term under it and tints that
 * term, as the Lean extension's hover does in VS Code (Skip, 2026-12-12: "This
 * tool should not be shittier than VS Code"). On `row` that is `row`; on the
 * space in `row n` it is `row n`.
 *
 * The types are Lean's: each code block names the terms Lean elaborated on
 * its lines, placed where the block draws them (`data-lean-terms="t3"`), and
 * its page holds each distinct set once (`<template data-lean-terms-of="t3">`),
 * written by server/lib/paper-lean.mjs from the companion's recorded terms.
 *
 * It is one line of text, not a card. It takes no pointer events and is drawn
 * above the term (below it where there is no room), never under the pointer,
 * so it cannot take a click; a press hides it. Clicks and the preview eye are
 * untouched, and nothing on the page moves.
 */

/** Terms placed in a code block: `[line, start, endLine, end, textIndex]`,
 *  lines 0-based, columns in UTF-16 units of the drawn line, end exclusive. */
export type LeanTermRow = [number, number, number, number, number]
export type LeanTerms = { texts: string[]; at: LeanTermRow[] }

/** How long the pointer rests on a term before its type shows. */
export const LEAN_TYPE_HOVER_REST_MS = 350
/** A term written longer than this is shown as `⋯`. */
const WRITTEN_LIMIT = 60

const before = (lineA: number, colA: number, lineB: number, colB: number) => lineA < lineB || (lineA === lineB && colA < colB)

/** The smallest term holding the character at `line`, `column`, or null. */
export function leanTermAt(terms: LeanTerms, line: number, column: number): LeanTermRow | null {
  let best: LeanTermRow | null = null
  for (const row of terms.at) {
    if (before(line, column, row[0], row[1]) || !before(line, column, row[2], row[3])) continue
    // Terms nest: the inner one starts later, or ends sooner.
    if (!best || before(best[0], best[1], row[0], row[1]) ||
        (best[0] === row[0] && best[1] === row[1] && before(row[2], row[3], best[2], best[3]))) best = row
  }
  return best
}

/**
 * The line a hover shows. Lean's own hover prints the term only for a name or
 * a literal, so an application arrives as `⋯ : T`: where the term is written
 * short and on one line, it is shown as written, with Lean's type.
 */
export function leanHoverText(text: string, written: string | null): string {
  if (!text.startsWith('⋯ : ') || written === null) return text
  const shown = written.replace(/\s+/g, ' ').trim()
  return shown && shown.length <= WRITTEN_LIMIT ? shown + text.slice(1) : text
}

type Excerpt = { terms: LeanTerms; lines: HTMLElement[] }
const excerpts = new WeakMap<HTMLElement, Excerpt | null>()
const tables = new WeakMap<Document, Map<string, LeanTerms | null>>()

/** The terms a page holds under a key, read once. */
function termsOf(doc: Document, key: string): LeanTerms | null {
  let known = tables.get(doc)
  if (!known) tables.set(doc, known = new Map())
  if (known.has(key)) return known.get(key) ?? null
  let terms: LeanTerms | null = null
  const holder = Array.from(doc.querySelectorAll<HTMLTemplateElement>('template[data-lean-terms-of]')).find(el => el.dataset.leanTermsOf === key)
  try {
    const parsed = JSON.parse(holder?.content.textContent || '') as LeanTerms
    if (Array.isArray(parsed?.texts) && Array.isArray(parsed?.at)) terms = parsed
  } catch { /* a set that does not parse gives its blocks no hover */ }
  known.set(key, terms)
  return terms
}

function excerptOf(pre: HTMLElement): Excerpt | null {
  if (excerpts.has(pre)) return excerpts.get(pre) ?? null
  const terms = pre.dataset.leanTerms ? termsOf(pre.ownerDocument, pre.dataset.leanTerms) : null
  const excerpt = terms ? { terms, lines: Array.from(pre.querySelectorAll<HTMLElement>('.line')) } : null
  excerpts.set(pre, excerpt)
  return excerpt
}

/** The character whose box holds the point, as a text node and offset. */
function characterAt(doc: Document, x: number, y: number): { node: Text; offset: number } | null {
  type Caret = { offsetNode: Node; offset: number }
  const position = (doc as Document & { caretPositionFromPoint?: (x: number, y: number) => Caret | null }).caretPositionFromPoint?.(x, y)
  const range = position ? null : doc.caretRangeFromPoint?.(x, y)
  const node = position?.offsetNode ?? range?.startContainer
  const offset = position?.offset ?? range?.startOffset ?? 0
  if (!node || node.nodeType !== 3) return null
  const text = node as Text
  // A caret is between two characters: take the one the point is inside.
  for (let start of [offset, offset - 1]) {
    if (start < 0 || start >= text.length) continue
    // Both halves of a surrogate pair (`𝔼`) are one character.
    if (start > 0 && (text.data.charCodeAt(start) & 0xfc00) === 0xdc00) start--
    const end = (text.data.charCodeAt(start) & 0xfc00) === 0xd800 ? start + 2 : start + 1
    const box = doc.createRange()
    box.setStart(text, start)
    box.setEnd(text, Math.min(end, text.length))
    for (const rect of Array.from(box.getClientRects())) {
      if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) return { node: text, offset: start }
    }
  }
  return null
}

/** Where a column of a drawn line is in its text nodes. */
function pointInLine(line: HTMLElement, column: number): { node: Text; offset: number } | null {
  const walker = line.ownerDocument.createTreeWalker(line, 4 /* NodeFilter.SHOW_TEXT */)
  let left = column
  let last: Text | null = null
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (left <= node.length) return { node, offset: left }
    left -= node.length
    last = node
  }
  return last && left === 0 ? { node: last, offset: last.length } : null
}

/**
 * Show types on hover for the Lean code blocks under `root` (a section's
 * document, or an element holding a copy of one). Returns the detach.
 */
export function attachLeanTypeHover(root: Document | HTMLElement): () => void {
  const doc = (root as HTMLElement).ownerDocument ?? (root as Document)
  const view = doc.defaultView
  if (!view) return () => {}
  let pending: LeanTermRow | null = null
  let shown: LeanTermRow | null = null
  // A press hides the type; it stays hidden until the pointer is on another term.
  let dismissed: LeanTermRow | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let layer: HTMLElement | null = null

  const hide = () => {
    if (timer) { clearTimeout(timer); timer = null }
    pending = null
    shown = null
    layer?.remove()
    layer = null
  }

  const show = (excerpt: Excerpt, row: LeanTermRow) => {
    const start = excerpt.lines[row[0]] && pointInLine(excerpt.lines[row[0]], row[1])
    const end = excerpt.lines[row[2]] && pointInLine(excerpt.lines[row[2]], row[3])
    if (!start || !end || !doc.body) return
    const term = doc.createRange()
    term.setStart(start.node, start.offset)
    term.setEnd(end.node, end.offset)
    // One box per drawn line: a range reports a styled name's span and its
    // text separately, and two tints over one name would draw it darker.
    const rects: { left: number; top: number; right: number; bottom: number; width: number; height: number }[] = []
    for (const rect of Array.from(term.getClientRects())) {
      if (rect.width <= 0 || rect.height <= 0) continue
      const middle = (rect.top + rect.bottom) / 2
      const row = rects.find(box => middle > box.top && middle < box.bottom)
      if (!row) { rects.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height }); continue }
      row.left = Math.min(row.left, rect.left)
      row.right = Math.max(row.right, rect.right)
      row.top = Math.min(row.top, rect.top)
      row.bottom = Math.max(row.bottom, rect.bottom)
      row.width = row.right - row.left
      row.height = row.bottom - row.top
    }
    if (!rects.length) return
    layer = doc.createElement('div')
    layer.className = 'tlda-lean-type-hover'
    layer.setAttribute('aria-hidden', 'true')
    layer.style.cssText = 'position: absolute; left: 0; top: 0; width: 0; height: 0; pointer-events: none; z-index: 2147483000;'
    doc.body.appendChild(layer)
    // Wherever the layer's own corner is drawn, its children are placed from it.
    const origin = layer.getBoundingClientRect()
    for (const rect of rects) {
      const tint = doc.createElement('div')
      tint.style.cssText = `position: absolute; left: ${rect.left - origin.left}px; top: ${rect.top - origin.top}px; width: ${rect.width}px; height: ${rect.height}px; background: rgba(8, 145, 178, 0.16); border-radius: 2px; pointer-events: none;`
      layer.appendChild(tint)
    }
    const tip = doc.createElement('div')
    tip.textContent = leanHoverText(excerpt.terms.texts[row[4]] ?? '', row[0] === row[2] ? term.toString() : null)
    const width = doc.documentElement.clientWidth
    tip.style.cssText = `position: absolute; left: 0; top: 0; box-sizing: border-box; max-width: ${Math.max(160, Math.min(620, width - 8))}px; padding: 4px 8px; font: 12px/1.45 'SF Mono', 'Fira Mono', monospace; white-space: pre-wrap; overflow-wrap: anywhere; color: #24292f; background: #ffffff; border: 1px solid rgba(100, 116, 139, 0.4); border-radius: 5px; box-shadow: 0 3px 12px rgba(15, 23, 42, 0.16); pointer-events: none; width: max-content;`
    layer.appendChild(tip)
    // The part of this document on screen: a section's frame is as tall as
    // the section, so most of it is usually outside the window.
    let top = 0
    const frame = view.frameElement as HTMLElement | null
    if (frame?.offsetWidth) {
      const outer = frame.getBoundingClientRect()
      top = Math.max(0, -outer.top / (outer.width / frame.offsetWidth))
    }
    const size = tip.getBoundingClientRect()
    const first = rects[0], last = rects[rects.length - 1]
    // Above the term's first line, else below its last: never under the pointer, which is on the term.
    const above = first.top - size.height - 5
    const y = above >= top ? above : last.bottom + 5
    const x = Math.max(4, Math.min(first.left, width - size.width - 4))
    tip.style.left = `${x - origin.left}px`
    tip.style.top = `${y - origin.top}px`
    shown = row
  }

  const onMove = (event: Event) => {
    const pointer = event as PointerEvent
    if (pointer.pointerType && pointer.pointerType !== 'mouse') return
    const target = pointer.target as Element | null
    const line = pointer.buttons === 0 ? target?.closest?.<HTMLElement>('.line') : null
    const pre = line?.closest<HTMLElement>('pre[data-lean-terms]')
    const excerpt = pre ? excerptOf(pre) : null
    const index = excerpt && line ? excerpt.lines.indexOf(line) : -1
    const character = excerpt && index >= 0 ? characterAt(doc, pointer.clientX, pointer.clientY) : null
    let row: LeanTermRow | null = null
    if (excerpt && line && character && line.contains(character.node)) {
      const upTo = doc.createRange()
      upTo.setStart(line, 0)
      upTo.setEnd(character.node, character.offset)
      row = leanTermAt(excerpt.terms, index, upTo.toString().length)
    }
    if (row !== dismissed) dismissed = null
    if (!row || !excerpt || row === dismissed) { hide(); return }
    if (row === shown || row === pending) return
    hide()
    pending = row
    timer = setTimeout(() => {
      timer = null
      pending = null
      show(excerpt, row)
    }, LEAN_TYPE_HOVER_REST_MS)
  }
  const onDown = () => { dismissed = shown ?? pending; hide() }
  const onKey = (event: Event) => { if ((event as KeyboardEvent).key === 'Escape') onDown() }
  const onLeave = (event: Event) => { if (!(event as MouseEvent).relatedTarget) hide() }

  root.addEventListener('pointermove', onMove)
  root.addEventListener('pointerdown', onDown, true)
  root.addEventListener('pointerout', onLeave)
  root.addEventListener('wheel', hide, { passive: true })
  doc.addEventListener('scroll', hide, true)
  doc.addEventListener('keydown', onKey, true)
  return () => {
    hide()
    root.removeEventListener('pointermove', onMove)
    root.removeEventListener('pointerdown', onDown, true)
    root.removeEventListener('pointerout', onLeave)
    root.removeEventListener('wheel', hide)
    doc.removeEventListener('scroll', hide, true)
    doc.removeEventListener('keydown', onKey, true)
  }
}
