import type { Editor, TLShapeId } from 'tldraw'
import { getSvgText, subscribeSvgText } from './stores/svgTextStore'

export interface PageProof {
  pane: 'historical' | 'current'
  page: number
  sha256: string
}

type Pages = readonly { shapeId: TLShapeId }[]
interface PageShape { id: TLShapeId; type: string; props: { compareRef?: string; pageIndex?: number } }
type DiffShape = Parameters<Editor['createShapes']>[0][number] & { id: TLShapeId }
export type PanePage = Pick<PageProof, 'pane' | 'page'>
/** The highlights for one page, and the page they were measured on. */
export interface DiffPageResult extends PageProof { shapes: DiffShape[] }

function historicalRows(editor: Editor, version: string) {
  const rows = new Map<number, PageShape | null>()
  for (const s of editor.getCurrentPageShapes() as PageShape[]) {
    if (s.type !== 'svg-page' || s.props.compareRef !== version || s.props.pageIndex === undefined ||
        !/^shape:col-\d+-shadow-/.test(s.id)) continue
    const page = s.props.pageIndex + 1
    rows.set(page, rows.has(page) ? null : s)
  }
  return rows
}

function displayedShape(editor: Editor, proof: PageProof, pages: Pages, rows: ReturnType<typeof historicalRows>) {
  if (!Number.isSafeInteger(proof.page) || proof.page < 1 || !/^[a-f0-9]{64}$/.test(proof.sha256)) {
    throw new Error('Invalid diff page identity')
  }
  if (proof.pane === 'current') {
    const row = pages[proof.page - 1]
    if (!row) throw new Error(`Unknown current page ${proof.page}`)
    const shape = editor.getShape(row.shapeId) as PageShape | undefined
    if (shape && shape.type !== 'svg-page') throw new Error(`Invalid current page ${proof.page}`)
    return shape
  }
  if (proof.pane !== 'historical') throw new Error('Unknown diff pane')
  const shape = rows.get(proof.page)
  if (shape === null) throw new Error(`Cannot verify ambiguous historical page ${proof.page}`)
  return shape
}

export async function textDigest(bytes: string) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bytes)))
  return Array.from(digest, n => n.toString(16).padStart(2, '0')).join('')
}

async function verifyBytes(proof: PageProof, bytes: string) {
  const actual = await textDigest(bytes)
  if (actual !== proof.sha256) throw new Error(`Displayed SVG differs from the compared render for ${proof.pane} page ${proof.page}`)
}

export async function verifyHistoryPage(
  editor: Editor, proof: PageProof, pages: Pages, version: string, rows = historicalRows(editor, version),
) {
  const shape = displayedShape(editor, proof, pages, rows)
  const bytes = shape && getSvgText(shape.id)
  if (!shape || !bytes) throw new Error(`Cannot verify displayed SVG for ${proof.pane} page ${proof.page}`)
  await verifyBytes(proof, bytes)
  const check = (current = historicalRows(editor, version)) => {
    if (displayedShape(editor, proof, pages, current)?.id !== shape.id || getSvgText(shape.id) !== bytes) {
      throw new Error(`Displayed SVG changed during comparison for ${proof.pane} page ${proof.page}`)
    }
  }
  return { shapeId: shape.id, bytes, check }
}

// Pages load as they come near the window. A page's highlights show once the
// page on screen is the one they were measured on, and go when it does.
export function watchDiffPages(
  editor: Editor, pages: Pages, version: string,
  checkOccurrence: () => void, show: (shapes: DiffShape[], next: PanePage | null) => void,
  fail: (error: unknown) => void,
) {
  const results = new Map<string, DiffPageResult>()
  const key = (p: PanePage) => `${p.pane}:${p.page}`
  let stopped = false
  let generation = 0
  const listeners = new Map<TLShapeId, () => void>()
  // An absent key still needs proof. A null value means the exact digest
  // matched before eviction, with no SVG bytes retained for the evicted row.
  const verified = new Map<string, { id: TLShapeId; bytes: string } | null>()
  let unlisten: (() => void) | undefined
  function stop() {
    stopped = true
    unlisten?.()
    for (const unsubscribe of listeners.values()) unsubscribe()
    listeners.clear()
  }
  /** The highlights that can show now or, with none, a page that has some. */
  function displayVerified(checking = false) {
    const shown = [...results].filter(([k]) => verified.get(k)).flatMap(([, result]) => result.shapes)
    const elsewhere = shown.length || checking ? undefined : [...results.values()][0]
    show(shown, elsewhere ? { pane: elsewhere.pane, page: elsewhere.page } : null)
  }
  async function refresh() {
    if (stopped) return
    const run = ++generation
    try {
      checkOccurrence()
      const rows = historicalRows(editor, version)
      const watching = new Set<TLShapeId>()
      const checks: [string, PageProof][] = []
      for (const [k, proof] of results) {
        const shape = displayedShape(editor, proof, pages, rows)
        if (shape) {
          watching.add(shape.id)
          if (!listeners.has(shape.id)) listeners.set(shape.id, subscribeSvgText(shape.id, refresh))
        }
        const bytes = shape && getSvgText(shape.id)
        if (!shape || bytes === undefined) {
          if (verified.has(k)) verified.set(k, null)
          continue
        }
        const known = verified.get(k)
        if (known?.id === shape.id) {
          if (known.bytes !== bytes) throw new Error(`Displayed SVG changed during comparison for ${proof.pane} page ${proof.page}`)
          continue
        }
        verified.delete(k)
        checks.push([k, proof])
      }
      for (const [id, unsubscribe] of listeners) {
        if (!watching.has(id)) { unsubscribe(); listeners.delete(id) }
      }
      displayVerified(checks.length > 0)
      if (!checks.length) return
      const newlyVerified = await Promise.all(checks.map(async ([k, proof]) =>
        [k, await verifyHistoryPage(editor, proof, pages, version, rows)] as const))
      if (stopped || generation !== run) return
      checkOccurrence()
      const now = historicalRows(editor, version)
      for (const [k, witness] of newlyVerified) {
        witness.check(now)
        verified.set(k, { id: witness.shapeId, bytes: witness.bytes })
      }
      displayVerified()
    } catch (error) {
      if (!stopped && generation === run) { stop(); fail(error) }
    }
  }
  if (editor.store) {
    unlisten = editor.store.listen(({ changes }) => {
      if (Object.values(changes.added).some(r => r.typeName === 'shape' && String(r.type) === 'svg-page') ||
          Object.values(changes.removed).some(r => r.typeName === 'shape' && String(r.type) === 'svg-page') ||
          Object.values(changes.updated).some(([,r]) => r.typeName === 'shape' && String(r.type) === 'svg-page')) void refresh()
    }, { scope: 'document' })
  }
  return Object.assign(stop, { add(...found: DiffPageResult[]) {
    if (stopped) return
    for (const result of found) results.set(key(result), result)
    void refresh()
  } })
}
