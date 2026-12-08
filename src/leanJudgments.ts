import type { Editor, TLShape } from 'tldraw'
import { htmlIframeElements, onHtmlIframeLoaded } from './htmlIframeRegistry'
import { linkOf, type LeanLink } from './leanLinks'

// Your highlighter judgments, shown where the Paper ⇄ Lean column tells a
// mapping. A pair (leanLinks.ts) whose Lean end is inside an item's block
// and whose paper end is inside a paper item's TeX range judges that item's
// mapping: on the item itself when the paper end is the item, else on the
// row of the item's mapping table that names the paper end's item. A mark
// fills a box the column reserved for it, so nothing moves when it appears.
// Everything else in the column is what agents wrote.

type RecordRow = { key: string; target: string; label: string; kind: string; file: string | null; line: number | null; endLine: number | null; repeat?: boolean }
type Judgment = { item: string; paper: RecordRow | null; judged: LeanLink['judged']; lapsed: boolean; number: number }

const MARK: Record<LeanLink['judged'], { glyph: string; color: string; says: string }> = {
  match: { glyph: '✓ yours', color: '#1a7f37', says: 'you matched these' },
  'not-quite': { glyph: '◐ yours', color: '#9a6700', says: 'you marked these not quite' },
  mismatch: { glyph: '✗ yours', color: '#cf222e', says: 'you marked these a mismatch' },
}

type Attributed = { file?: string; line?: number; highlighted?: boolean }
function lines(shape: TLShape): Attributed[] {
  const all = ((shape.meta || {}) as { sourceLines?: Attributed[] }).sourceLines || []
  return all.some(line => line.highlighted) ? all.filter(line => line.highlighted) : all
}

/** The record of the column a frame shows: `<primary>-paper-lean.json` beside its sections. */
function recordUrl(frame: HTMLIFrameElement): string | null {
  try {
    const path = new URL(frame.contentDocument?.location.href || frame.src, window.location.href).pathname
    const match = /^(.*)-paper-lean\/[^/]+\.html$/.exec(path)
    return match ? `${match[1]}-paper-lean.json` : null
  } catch { return null }
}

const records = new Map<string, Promise<RecordRow[]>>()
// Set when a column frame loads (a new build may have written a new record):
// the next pass reads the records again, once, however many frames loaded.
let stale = false
function recordRows(url: string): Promise<RecordRow[]> {
  if (!records.has(url)) {
    records.set(url, fetch(url, { cache: 'no-store' })
      .then(response => response.ok ? response.json() : { rows: [] })
      .then(record => ((record?.rows || []) as RecordRow[]).filter(row => !row.repeat))
      .catch(() => []))
  }
  return records.get(url)!
}

/** The column item a Lean end sits in: the block around its first line, in its own frame. */
function itemOf(shape: TLShape): { frame: HTMLIFrameElement; key: string } | null {
  const page = (shape.meta as { htmlPageShapeId?: string } | undefined)?.htmlPageShapeId
  const frame = page ? htmlIframeElements.get(page) : undefined
  const doc = frame?.contentDocument
  if (!frame || !doc) return null
  for (const line of lines(shape)) {
    const block = doc.querySelector(`[data-source-line="${Number(line.line)}"]`)?.closest('.lean-item')
    const anchor = block?.querySelector('[data-lean-label]')
    if (anchor) return { frame, key: `${anchor.getAttribute('data-lean-target')}\u0000${anchor.getAttribute('data-lean-label')}` }
  }
  return null
}

/** The paper item a paper end sits in: the innermost labelled range holding its first attributed line. */
function paperItemOf(shape: TLShape, rows: RecordRow[]): RecordRow | null {
  for (const line of lines(shape)) {
    if (!line.file || !Number.isSafeInteger(line.line)) continue
    const holding = rows.filter(row => row.kind !== 'section' && row.file === line.file && row.line !== null && row.endLine !== null
      && line.line! >= row.line && line.line! <= row.endLine)
    if (holding.length) return holding.sort((a, b) => (a.endLine! - a.line!) - (b.endLine! - b.line!))[0]
  }
  return null
}

function mark(box: Element, judgment: Judgment) {
  const { glyph, color, says } = MARK[judgment.judged]
  box.textContent = judgment.lapsed ? '○ yours' : glyph
  ;(box as HTMLElement).style.color = judgment.lapsed ? '#6a737d' : color
  box.setAttribute('title', `Pair ${judgment.number}: ${judgment.lapsed ? 'lapsed — an end no longer reads as it did; recolour it to confirm' : says}`)
}

/** Fill each column frame's reserved boxes from the pairs on the current page. */
export async function showLeanJudgments(editor: Editor) {
  if (stale) { stale = false; records.clear() }
  const shapes = editor.getCurrentPageShapes().filter(shape => (shape.type as string) === 'highlight' && linkOf(shape))
  const byFrame = new Map<HTMLIFrameElement, Judgment[]>()
  for (const shape of shapes) {
    const link = linkOf(shape)!
    if (link.side !== 'lean') continue
    const at = itemOf(shape)
    const partner = editor.getShape(link.partner)
    const url = at && recordUrl(at.frame)
    if (!at || !partner || !url) continue
    const paper = paperItemOf(partner, await recordRows(url))
    if (!byFrame.has(at.frame)) byFrame.set(at.frame, [])
    byFrame.get(at.frame)!.push({ item: at.key, paper, judged: link.judged, lapsed: !!link.lapsed, number: link.number })
  }
  for (const frame of new Set([...htmlIframeElements.values()])) {
    const doc = frame.contentDocument
    if (!doc || !recordUrl(frame)) continue
    for (const box of doc.querySelectorAll('.lean-accept')) { box.textContent = ''; box.removeAttribute('title') }
    for (const judgment of byFrame.get(frame) || []) {
      const [target, label] = judgment.item.split('\u0000')
      const block = doc.querySelector(`[data-lean-label="${CSS.escape(label)}"][data-lean-target="${CSS.escape(target)}"]`)?.closest('.lean-item')
      if (!block) continue
      const own = !judgment.paper || judgment.paper.key === judgment.item
      const row = !own && [...block.querySelectorAll('.lean-map tr')].find(tr => tr.querySelector(`td:first-child [data-lean-jump-label="${CSS.escape(judgment.paper!.label)}"]`))
      const box = (row || block).querySelector('.lean-accept')
      if (box) mark(box, judgment)
    }
  }
}

/** Keep the marks current: on any change to a linked highlight, and whenever a column frame loads. */
export function installLeanJudgments(editor: Editor) {
  let scheduled = false
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => { scheduled = false; void showLeanJudgments(editor) })
  }
  const linked = (shape: TLShape) => (shape.type as string) === 'highlight' && !!linkOf(shape)
  const stops = [
    editor.store.sideEffects.registerAfterCreateHandler('shape', shape => { if (linked(shape)) schedule() }),
    editor.store.sideEffects.registerAfterChangeHandler('shape', (before, after) => { if (linked(before) || linked(after)) schedule() }),
    editor.store.sideEffects.registerAfterDeleteHandler('shape', shape => { if (linked(shape)) schedule() }),
    onHtmlIframeLoaded((_, frame) => {
      if (!recordUrl(frame)) return
      stale = true
      schedule()
    }),
  ]
  schedule()
  return () => stops.forEach(stop => stop())
}
