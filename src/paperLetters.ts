/**
 * The letters printed on a paper's pages, in the order TeX set them, and where
 * a highlight's words are among them.
 *
 * A highlight remembers the letters it was drawn over. Finding those letters on
 * a rebuilt page is exact. Working from the source is not: SyncTeX places a
 * line, and a word's place along it can only be guessed.
 */
import { pageFontsLoaded, scopeSvgPageFonts } from './svgPageSurface'

type Rect = { x: number; y: number; w: number; h: number }
/** Text TeX placed at one point: `node` is its place among the children of the `text`th <text>. */
type Run = { page: number; text: number; node: number; x: number; y: number; size: number }
export type Letter = { c: string; run: Run; at: number }
export type PaperPage = { index: number; svg: SVGSVGElement; texts: Element[]; letters: Letter[] }

/** A highlight's letters, and enough of the ones around them to tell two copies apart. */
export type HighlightLetters = { before: string; ink: string; after: string }

const AROUND = 200
/** Close enough, on the canvas, to be the same place: about a letter. */
const HERE = 12
/** Matching letters around it that make a place plainly the same. On two real papers, fewer let 1 in 50 deleted highlights land on a similar phrase; this lets 1 in 300. */
const SAME = 40

/** Letters to compare: no spaces, ligatures taken apart, and no hyphens, which come and go with line breaks. */
export const lettersOf = (text: string) => Array.from(text, c => c.normalize('NFKC')).join('').replace(/[\s\u00ad\u2010-]+/g, '')

export function readPaperPage(svgText: string, index: number): PaperPage | null {
  const svg = new DOMParser().parseFromString(svgText, 'image/svg+xml').documentElement as unknown as SVGSVGElement
  if (svg.localName !== 'svg') return null
  const sizes = new Map<string, number>()
  for (const [, name, size] of (svg.querySelector('style')?.textContent || '').matchAll(/text\.([\w-]+)\s*\{[^}]*font-size:\s*([\d.]+)px/g)) sizes.set(name, Number(size))
  const texts = Array.from(svg.querySelectorAll('text')).filter(text => !text.closest('defs'))
  const letters: Letter[] = []
  texts.forEach((element, text) => {
    const size = sizes.get(element.getAttribute('class') || '') ?? 10
    let x = Number(element.getAttribute('x')) || 0
    let y = Number(element.getAttribute('y')) || 0
    element.childNodes.forEach((child, node) => {
      if (child.nodeType === 1) {
        const piece = child as Element
        if (piece.getAttribute('x')) x = parseFloat(piece.getAttribute('x')!)
        if (piece.getAttribute('y')) y = parseFloat(piece.getAttribute('y')!)
      }
      const run: Run = { page: index, text, node, x, y, size }
      Array.from({ length: child.textContent?.length ?? 0 }, (_, at) => {
        for (const c of lettersOf(child.textContent![at]).split('')) letters.push({ c, run, at })
      })
    })
  })
  return { index, svg, texts, letters }
}

const sharedStart = (a: string, b: string) => { let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n }
const sharedEnd = (a: string, b: string) => { let n = 0; while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++; return n }

/** Every place `ink` is. In mathematics the highlighter reads letters across the page and TeX sets them in its own order, so the same letters in another order will do. */
function placesOf(all: string, ink: string): number[] {
  const places: number[] = []
  for (let at = all.indexOf(ink); at >= 0; at = all.indexOf(ink, at + 1)) places.push(at)
  if (places.length || ink.length < 6 || all.length < ink.length) return places
  const owed = new Map<string, number>()
  let wrong = 0
  const change = (c: string, by: number) => {
    const was = owed.get(c) ?? 0
    owed.set(c, was + by)
    wrong += Math.abs(was + by) - Math.abs(was)
  }
  for (const c of ink.split('')) change(c, 1)
  for (let i = 0; i < all.length; i++) {
    change(all[i], -1)
    if (i >= ink.length) change(all[i - ink.length], 1)
    if (i >= ink.length - 1 && wrong === 0) places.push(i - ink.length + 1)
  }
  return places
}

/** The text between two pieces of context that are both still there, if it is the same but for a number: TeX renumbers things. */
function between(all: string, { before, ink, after }: HighlightLetters): [number, number] | null {
  const head = before.slice(-12), tail = after.slice(0, 12)
  if (head.length < 6 || tail.length < 6) return null
  const numbered = (text: string) => text.replace(/\d+/g, '#')
  const alike = (text: string) => (sharedStart(numbered(text), numbered(ink)) + sharedEnd(numbered(text), numbered(ink))) * 2 >= numbered(ink).length
  let best: [number, number] | null = null
  for (let at = all.indexOf(head); at >= 0; at = all.indexOf(head, at + 1)) {
    const start = at + head.length, end = all.indexOf(tail, start + 1)
    if (end < 0) break
    const off = (range: [number, number]) => Math.abs(range[1] - range[0] - ink.length)
    if (off([start, end]) <= ink.length / 2 + 6 && alike(all.slice(start, end)) && (!best || off([start, end]) < off(best))) best = [start, end]
  }
  return best
}

/**
 * Finds a highlight's letters among a paper's. `inSource` is whether its words
 * are still in the source. If they aren't, only a place that is plainly the
 * same one counts: the same words elsewhere are not the ones that were marked.
 * Of several copies with nothing around them to go by, none is picked unless
 * it is where the highlight already is.
 */
export function findLetters(
  letters: Letter[],
  wanted: HighlightLetters,
  { inSource, distance }: { inSource: boolean; distance: (letter: Letter) => number },
): Letter[] | null {
  if (!wanted.ink) return null
  const all = letters.map(letter => letter.c).join('')
  const known = wanted.before.length + wanted.after.length > 0
  const found = placesOf(all, wanted.ink).map(at => ({
    at,
    around: sharedEnd(wanted.before, all.slice(Math.max(0, at - AROUND), at)) + sharedStart(wanted.after, all.slice(at + wanted.ink.length, at + wanted.ink.length + AROUND)),
    far: distance(letters[at]),
  })).sort((a, b) => b.around - a.around || a.far - b.far)
  const best = found[0], only = found.length === 1
  if (best && (best.far < HERE || best.around >= SAME || (inSource ? only || best.around >= 4 : only && !known && wanted.ink.length >= 12))) {
    return letters.slice(best.at, best.at + wanted.ink.length)
  }
  const range = !best && inSource ? between(all, wanted) : null
  return range && letters.slice(...range)
}

/** What to remember about letters just found. */
export function rememberLetters(letters: Letter[], found: Letter[]): HighlightLetters {
  const at = letters.indexOf(found[0])
  const text = (from: number, to: number) => letters.slice(Math.max(0, from), to).map(letter => letter.c).join('')
  return { before: text(at - AROUND, at), ink: text(at, at + found.length), after: text(at + found.length, at + found.length + AROUND) }
}

/** Where a letter is without measuring it: good enough to tell which copy of some words is nearer. */
export const roughly = ({ run, at }: Letter): Rect => ({ x: run.x + at * run.size * 0.45, y: run.y - run.size * 0.275, w: 0, h: 0 })
export const farFrom = (box: Rect, point: Rect) => Math.abs(point.x - box.x) + Math.abs(point.y - (box.y + box.h / 2))

/** What to remember about a highlight just drawn: `lines` is the text under it, one string and one box for each baseline. */
export function lettersUnder(svgText: string, lines: string[], boxes: Rect[]): HighlightLetters[] | null {
  const letters = readPaperPage(svgText, 0)?.letters ?? []
  const find = (text: string, box: Rect) => findLetters(letters, { before: '', ink: lettersOf(text), after: '' }, { inSource: true, distance: letter => farFrom(box, roughly(letter)) })
  const whole = find(lines.join(''), boxes[0])
  const found = whole ? [whole] : lines.map((line, i) => find(line, boxes[i]))
  return found.every(part => part !== null) ? found.map(part => rememberLetters(letters, part)) : null
}

/** The left and right edge of each of some letters, in the page's own units. */
export type MeasureLetters = (page: PaperPage, letters: Letter[]) => Promise<Array<[number, number]>>

/** Sets just the pieces of text these letters are in, out of sight, and asks the browser. Laying out a whole page of mathematics takes a quarter of a second. */
export const measureLetters: MeasureLetters = async (page, letters) => {
  const svg = document.importNode(page.svg.cloneNode(false), true) as SVGSVGElement
  const style = page.svg.querySelector('style')
  if (style) svg.append(document.importNode(style, true))
  const pieces = new Map<number, Node[]>()
  for (const { run } of letters) {
    if (pieces.has(run.text)) continue
    const text = document.importNode(page.texts[run.text], true)
    pieces.set(run.text, Array.from(text.childNodes).map(child => {
      if (child.nodeType === 1) return child
      const piece = document.createElementNS('http://www.w3.org/2000/svg', 'tspan')
      child.replaceWith(piece)
      piece.append(child)
      return piece
    }))
    svg.append(text)
  }
  scopeSvgPageFonts(svg)
  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none'
  host.append(svg)
  document.body.append(host)
  try {
    await pageFontsLoaded(svg)
    return letters.map(({ run, at }) => {
      const piece = pieces.get(run.text)![run.node] as SVGTextContentElement
      return [piece.getStartPositionOfChar(at).x, piece.getEndPositionOfChar(at).x]
    })
  } finally {
    host.remove()
  }
}

/** One box for each baseline the letters are on, as the highlighter makes them (highlighterSnap.ts). */
export function letterBoxes(letters: Letter[], edges: Array<[number, number]>): Rect[] {
  const rows = new Map<number, { left: number; right: number; size: number }>()
  letters.forEach(({ run }, i) => {
    const [left, right] = edges[i], key = Math.round(run.y * 2) / 2, row = rows.get(key)
    if (!row) { rows.set(key, { left, right, size: run.size }); return }
    if (left < row.left) row.size = run.size
    row.left = Math.min(row.left, left)
    row.right = Math.max(row.right, right)
  })
  return [...rows].sort(([a], [b]) => a - b).map(([y, { left, right, size }]) => ({ x: left, y: y - size * 0.85, w: right - left, h: size * 1.15 }))
}
