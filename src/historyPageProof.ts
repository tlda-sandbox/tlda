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

function historicalRows(editor: Editor, version: string, columnId?: string) {
  const rows = new Map<number, PageShape | null>()
  for (const s of editor.getCurrentPageShapes() as PageShape[]) {
    if (columnId && !s.id.startsWith(`shape:col-${columnId}-`)) continue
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
    if (!row) return undefined // a build just added it, or took it away
    const shape = editor.getShape(row.shapeId) as PageShape | undefined
    if (shape && shape.type !== 'svg-page') throw new Error(`Invalid current page ${proof.page}`)
    return shape
  }
  if (proof.pane !== 'historical') throw new Error('Unknown diff pane')
  return rows.get(proof.page) ?? undefined // two rows for one page: the column is being replaced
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

// Pages load as they come near the window, and again after a build. A page's
// highlights show while the page on screen is the one they were measured on.
// Until then they wait: after a build, the comparison is usually ready first.
export function watchDiffPages(
  editor: Editor, pages: Pages, version: string,
  isCurrent: () => boolean,
  /** The highlights that can show now; with none, a page that has some; and pages on screen from another build. */
  show: (shapes: DiffShape[], next: PanePage | null, behind: PanePage[]) => void,
  fail: (error: unknown) => void,
  columnId?: string,
) {
  const results = new Map<string, DiffPageResult>()
  const key = (p: PanePage) => `${p.pane}:${p.page}`
  const place = ({ pane, page }: PanePage) => ({ pane, page })
  let stopped = false
  let generation = 0
  const listeners = new Map<TLShapeId, () => void>()
  // What each page on screen was last found to be, so the same bytes are
  // not read twice.
  const checked = new Map<string, { id: TLShapeId; bytes: string; sha256: string; matches: boolean }>()
  let unlisten: (() => void) | undefined
  function stop() {
    stopped = true
    unlisten?.()
    for (const unsubscribe of listeners.values()) unsubscribe()
    listeners.clear()
  }
  function display(checking = false) {
    const all = [...results]
    const shown = all.filter(([k]) => checked.get(k)?.matches).flatMap(([, result]) => result.shapes)
    const elsewhere = shown.length || checking ? undefined : all.find(([k]) => !checked.has(k))?.[1]
    show(shown, elsewhere ? place(elsewhere) : null, all.filter(([k]) => checked.get(k)?.matches === false).map(([, result]) => place(result)))
  }
  async function refresh() {
    if (stopped || !isCurrent()) return
    const run = ++generation
    try {
      const rows = historicalRows(editor, version, columnId)
      const watching = new Set<TLShapeId>()
      const checks: { k: string; id: TLShapeId; bytes: string; sha256: string }[] = []
      for (const [k, { sha256, ...proof }] of results) {
        const shape = displayedShape(editor, { ...proof, sha256 }, pages, rows)
        if (shape) {
          watching.add(shape.id)
          if (!listeners.has(shape.id)) listeners.set(shape.id, subscribeSvgText(shape.id, refresh))
        }
        const bytes = shape && getSvgText(shape.id)
        const known = checked.get(k)
        if (shape && bytes !== undefined && known?.id === shape.id && known.bytes === bytes && known.sha256 === sha256) continue
        checked.delete(k)
        if (shape && bytes !== undefined) checks.push({ k, id: shape.id, bytes, sha256 })
      }
      for (const [id, unsubscribe] of listeners) {
        if (!watching.has(id)) { unsubscribe(); listeners.delete(id) }
      }
      display(checks.length > 0)
      if (!checks.length) return
      const digests = await Promise.all(checks.map(({ bytes }) => textDigest(bytes)))
      // A page that changed meanwhile has called this again.
      if (stopped || generation !== run) return
      checks.forEach(({ k, ...check }, i) => checked.set(k, { ...check, matches: digests[i] === check.sha256 }))
      display()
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
