/**
 * The understanding ribbon in the browser.
 *
 * What a person did is kept on the ribbon's shape as marks (server/lib/ribbon.mjs
 * says what is in one), and nothing worked out from them ever is. What to draw
 * comes from the server, for the version on screen, and lives only in this tab.
 */
import { atom, type Editor, type TLShapeId } from 'tldraw'
import { keepOthersMarks, marksOf, withMarks } from '../shared/ribbon-marks.mjs'
import { isAutomatedBrowser } from './cameraLink'
import { getHumanId, getHumanName, subscribe } from './fleet/fleet-data.mjs'
import { fetchRibbon, fetchSentences, type RibbonAnswer, type RibbonMark } from './historyStore'
import { currentDocumentInfo, type SvgPage } from './loaders/types'
import { log } from './logger'
import { overlapsRibbonX } from './ribbonZone'
import { HIGHLIGHT_TO_STATUS, type LineStatus } from './shapes/UnderstandingLineShape'
import { RIBBON_LANE_WIDTH, RIBBON_LANE_X, ribbonStripe, ribbonStripesWidth } from './shapes/ribbon-geometry'
import { pdfToCanvas } from './synctexAnchor'
import { texPageOffset } from './synctexLookup'
import { getMainEditor } from './wm/editor-host-bridge'

const RIBBON_SHAPE_ID = 'shape:understanding-ribbon' as TLShapeId
const DOC_VERSION_SENTINEL_ID = 'shape:doc-version--sentinel' as TLShapeId

/** One person's part of a printed line. */
type Cell = { status: LineStatus | null; marks: string[]; breakAbove?: boolean; breakBelow?: boolean }
/** A printed line on the canvas: where, which sentences are on it, and what they come to. */
type Row = {
  /** The page it is on, counted from 0, and where on it in points. */
  page: number
  top: number
  bottom: number
  y1: number
  y2: number
  sentences: number[]
  /** Sentences that may be on it too: it is only as approved as they are. */
  maybe: number[]
  /** What each other person has approved here, in the order of `people`. */
  others: Array<Cell | null>
} & Cell
type Shown = { version: string; rows: Row[]; sentences: Array<[string, number, number]>; printed: Set<number>; people: string[]; versions: Record<string, number> }

const shown = atom<Shown | null>('ribbon rows', null)
/** What the eraser has passed over in the stroke being made. */
const swept = atom<Array<{ y1: number; y2: number }>>('ribbon eraser', [])

/** Strokes made before the first answer came: they are marks as soon as it says which sentences they are on. */
let early: Array<(now: Shown) => void> = []
function whenShown(work: (now: Shown) => void) {
  const now = shown.get()
  if (now) work(now)
  else early.push(work)
}

/** Whether the eraser's stroke has been over the ribbon, which counts as erasing. */
export const isErasingRibbon = () => swept.get().length > 0

function getRibbonShape(editor: Editor) {
  return editor.getShape(RIBBON_SHAPE_ID)
}

const getMarks = (editor: Editor): RibbonMark[] => marksOf(getRibbonShape(editor)?.meta)

function versionOnScreen(editor: Editor): string | null {
  const hash = (editor.store.get(DOC_VERSION_SENTINEL_ID) as { props?: { commitHash?: string } } | undefined)?.props?.commitHash
  return hash && hash !== 'unknown' ? String(hash) : null
}

export type RibbonBand = { status: LineStatus; y1: number; y2: number; mark?: RibbonMark }

// The height of a break in canvas units: thin, but there at reading size.
const BREAK = 3

/**
 * The stretches to draw of the reader's own ribbon, or of the stripe of other
 * person `n`, relative to its top. With `byMark`, a stretch ends where the
 * mark it comes from changes.
 */
export function ribbonBands(editor: Editor, byMark = false, n = -1): RibbonBand[] {
  const now = shown.get(), ribbon = getRibbonShape(editor)
  if (!now || !ribbon) return []
  const marks = byMark ? new Map(getMarks(editor).map(mark => [mark.id, mark])) : null
  // The eraser only ever takes away the reader's own.
  const erased = n < 0 ? swept.get() : []
  const bands: RibbonBand[] = []
  let open: RibbonBand | null = null
  for (const row of now.rows) {
    const cell = n < 0 ? row : row.others[n]
    const status = !cell || erased.some(({ y1, y2 }) => row.y1 < y2 && row.y2 > y1) ? null : cell.status
    if (!cell || !status) { open = null; continue }
    const mark = marks?.get(cell.marks.at(-1) ?? '')
    const top = row.y1 - ribbon.y + (cell.breakAbove ? BREAK : 0), bottom = row.y2 - ribbon.y - (cell.breakBelow ? BREAK : 0)
    if (open && open.status === status && open.mark === mark && !cell.breakAbove) open.y2 = Math.max(open.y2, bottom)
    else bands.push(open = { status, y1: top, y2: bottom, ...(mark && { mark }) })
    if (cell.breakBelow) open = null
  }
  return bands
}

/** How many other people have approved something in this paper: a stripe for each. */
export const ribbonOthers = () => shown.get()?.people.length ?? 0

/** The stretch under a point of the canvas, the reader's own or somebody else's, with when the version it was approved in was made. */
export function ribbonBandAt(editor: Editor, { x, y }: { x: number; y: number }): (RibbonBand & { versionAt?: number }) | null {
  const ribbon = getRibbonShape(editor), count = ribbonOthers()
  if (!ribbon) return null
  // A stripe is pointed at anywhere between the ones beside it.
  let n = -1
  for (let i = 0; i < count; i++) if (x < ribbon.x + ribbonStripe(i, count).left + ribbonStripe(i, count).width) n = i
  const band = ribbonBands(editor, true, n).find(({ y1, y2 }) => y - ribbon.y >= y1 && y - ribbon.y <= y2)
  return band ? { ...band, ...(band.mark && { versionAt: shown.get()?.versions[band.mark.approvedAtCommit] }) } : null
}

function layOut(answer: RibbonAnswer, projectName: string, pages: SvgPage[]): Shown {
  const infos = pages.map(page => ({
    bounds: { x: page.bounds.x, y: page.bounds.y, width: page.bounds.w, height: page.bounds.h },
    width: page.width, height: page.height,
    ...(page.pdfWidth !== undefined && { pdfWidth: page.pdfWidth }),
    ...(page.pdfHeight !== undefined && { pdfHeight: page.pdfHeight }),
    ...(page.viewBoxOffset !== undefined && { viewBoxOffset: page.viewBoxOffset }),
  }))
  const rows: Row[] = [], printed = new Set<number>()
  for (const [n, { target, page, top, bottom, sentences, maybe, status, marks, breakAbove, breakBelow }] of answer.rows.entries()) {
    const offset = texPageOffset(projectName, target)
    const from = offset === null ? null : pdfToCanvas(offset + page, 0, top, infos), to = offset === null ? null : pdfToCanvas(offset + page, 0, bottom, infos)
    if (!from || !to) continue
    for (const sentence of sentences) printed.add(sentence)
    rows.push({ page: offset! + page - 1, top, bottom, y1: from.y, y2: to.y, sentences, maybe, status, marks: (marks ?? []).map(at => answer.marks[at]), breakAbove, breakBelow,
      others: answer.others.map(({ rows }) => rows[n] && { status: 'approved', ...rows[n] }) })
  }
  rows.sort((a, b) => a.y1 - b.y1)
  return { version: answer.version, rows, sentences: answer.sentences, printed, people: answer.others.map(({ by }) => by), versions: answer.versions }
}

/** Everything printed on each line of a page's SVG, by height, with its typeface: equal for two builds only where they print the same. */
function printedAt(svg: string): Array<{ y: number; says: string }> {
  const faces = new Map([...svg.matchAll(/\.(f\d+)\s*\{([^}]*)\}/g)].map(([, name, rule]) => [name, rule]))
  return [...svg.matchAll(/<(?:text|rect|path|use|image)\b[^>]*?\sy='([-\d.]+)'[^>]*>(?:(?!<\/?(?:text|g|svg)\b)[\s\S])*/g)]
    .map(([says, y]) => ({ y: Number(y), says: says.replace(/class='(f\d+)'/, (_, face) => faces.get(face) ?? face) }))
}

/** A page is about to show other text. Its lines keep their colour where they print the same in the same place, and wait for the server's answer elsewhere. */
export function ribbonPageChanges(page: number, before: string | undefined, after: string): void {
  const now = shown.get()
  if (!now || before === after || !now.rows.some(row => row.page === page && (row.status || row.others.some(Boolean)))) return
  const [old, fresh] = [printedAt(before ?? ''), printedAt(after)]
  const line = (printed: typeof old, { top, bottom }: Row) => printed.filter(({ y }) => y > top - 3 && y < bottom + 3).map(({ says }) => says).join('')
  shown.set({ ...now, rows: now.rows.map(row => row.page === page && line(old, row) !== line(fresh, row) ? { ...row, status: null, others: row.others.map(() => null) } : row) })
}

let changing = 0
let settled: Array<() => void> = []
/** The pages in view are being replaced; what is approved on the new ones waits for them. Call the answer when they are. */
export function ribbonPagesReload(): () => void {
  changing++
  let done = false
  return () => {
    if (done) return
    done = true
    if (--changing === 0) { for (const go of settled) go(); settled = [] }
  }
}

let asked = 0
/** Ask what the marks come to in the version on screen, and draw that. */
export async function refreshRibbon(editor: Editor, projectName: string, pages: SvgPage[], tries = 3): Promise<void> {
  const version = versionOnScreen(editor), ask = ++asked
  if (!version || !pages.length) return
  try {
    const answer = await fetchRibbon(projectName, {
      version, rows: true, person: getHumanId() ?? '', automated: isAutomatedBrowser(),
      marks: getMarks(editor),
    })
    if (changing) await Promise.race([new Promise<void>(go => settled.push(go)), new Promise(go => setTimeout(go, 15_000))])
    if (ask !== asked || editor.isDisposed) return
    shown.set(layOut(answer, projectName, pages))
    for (const work of early.splice(0)) work(shown.get()!)
  } catch (error) {
    if (ask !== asked || editor.isDisposed) return
    log.warn('ribbon', `could not work out what is approved in ${version}`, { error: (error as Error).message, tries })
    // Lines of another version would sit beside the wrong text.
    if (shown.get()?.version !== version) shown.set(null)
    if (tries > 0) setTimeout(() => { if (ask === asked && !editor.isDisposed) void refreshRibbon(editor, projectName, pages, tries - 1) }, 2000)
  }
}

/** Keep the ribbon true to its marks, the version on screen and who is looking. */
export function setupRibbon(editor: Editor, projectName: string, pages: SvgPage[]): void {
  shown.set(null)
  swept.set([])
  early = []
  let queued = false
  const refresh = () => {
    if (queued) return
    queued = true
    queueMicrotask(() => { queued = false; if (!editor.isDisposed) void refreshRibbon(editor, projectName, pages) })
  }
  const stopStore = editor.store.listen(({ changes }) => {
    const ribbon = changes.updated[RIBBON_SHAPE_ID], sentinel = changes.updated[DOC_VERSION_SENTINEL_ID]
    const hash = (record: unknown) => (record as { props?: { commitHash?: string } }).props?.commitHash
    if (changes.added[RIBBON_SHAPE_ID] || changes.added[DOC_VERSION_SENTINEL_ID] ||
        (ribbon && ribbon[0].meta !== ribbon[1].meta) || (sentinel && hash(sentinel[0]) !== hash(sentinel[1]))) refresh()
  }, { scope: 'document' })
  const stopGuard = editor.sideEffects.registerBeforeChangeHandler('shape', (before, after, source) => {
    if (after.id !== RIBBON_SHAPE_ID || source !== 'user' || before.meta === after.meta) return after
    return { ...after, meta: keepOthersMarks(before.meta, after.meta, getHumanId() ?? '') }
  })
  const stopIdentity = subscribe('identity', null, refresh)
  const stopEraser = setupRibbonEraser(editor)
  editor.disposables.add(() => { stopStore(); stopGuard(); stopIdentity?.(); stopEraser() })
  refresh()
}

function addMark(editor: Editor, status: LineStatus, spans: RibbonMark['spans'], version: string, edit?: string) {
  const by = getHumanId()
  if (!by || !spans.length || !getRibbonShape(editor)) return
  const mark: RibbonMark = {
    id: crypto.randomUUID(), status, approvedAtCommit: version, spans, at: Date.now(), by, byName: getHumanName() ?? by,
    ...(isAutomatedBrowser() && { automated: true }), ...(edit && { edit }),
  }
  // The shape is locked, which editor.updateShape would refuse.
  editor.store.update(RIBBON_SHAPE_ID, shape => ({ ...shape, meta: withMarks(shape.meta, by, marks => [...marks, mark]) }))
}

/** What somebody types into `file` of the paper on this canvas, as the source editor needs it (typedApproval.ts). */
export function ribbonForTyping(projectName: string, file: string) {
  const editor = () => currentDocumentInfo?.name === projectName ? getMainEditor() : null
  return {
    read: async (version: string) => {
      const canvas = editor(), person = getHumanId()
      if (!canvas || !person || !getRibbonShape(canvas) || !/\.tex$/i.test(file)) return null
      const { text, sentences } = await fetchSentences(projectName, { version, sentences: true, file, person, automated: isAutomatedBrowser(), marks: getMarks(canvas) })
      return text === null ? null : { text, sentences }
    },
    approve: (version: string, sentences: Array<[number, number]>, edit?: string) => {
      const canvas = editor()
      if (canvas) addMark(canvas, 'approved', sentences.map(([from, to]) => [file, from, to]), version, edit)
    },
    /** The edit was put back: what approved it goes too. */
    takeOff: (edit: string) => {
      const canvas = editor(), person = getHumanId()
      if (!canvas || !person || !getMarks(canvas).some(mark => mark.edit === edit && mark.by === person)) return
      canvas.store.update(RIBBON_SHAPE_ID, shape => ({ ...shape, meta: withMarks(shape.meta, person, marks => marks.filter(mark => mark.edit !== edit)) }))
    },
  }
}

/** `chosen` as stretches of source. What isn't printed between two neighbours goes with them. */
function spansOf({ sentences, printed }: Shown, chosen: Set<number>): RibbonMark['spans'] {
  const spans: RibbonMark['spans'] = []
  let last = -1
  for (const index of [...chosen].sort((a, b) => a - b)) {
    const [file, from, to] = sentences[index]
    let joined = last >= 0 && sentences[last][0] === file
    for (let between = last + 1; joined && between < index; between++) if (printed.has(between)) joined = false
    if (joined) spans[spans.length - 1][2] = to
    else spans.push([file, from, to])
    last = index
  }
  return spans
}

/**
 * Create or update the single ribbon shape spanning the full document height.
 */
export async function initRibbon(
  editor: Editor,
  _docName: string,
  pages: SvgPage[]
): Promise<void> {
  if (pages.length === 0) return

  const firstPage = pages[0]
  const lastPage = pages[pages.length - 1]
  const docTop = firstPage.bounds.y
  const docBottom = lastPage.bounds.y + lastPage.bounds.h
  const docHeight = docBottom - docTop

  if (docHeight <= 0) return

  const existing = getRibbonShape(editor)
  if (existing) {
    const props = existing.props as any
    const xOk = Math.abs(existing.x - RIBBON_LANE_X) <= 0.5
    const yOk = Math.abs(existing.y - docTop) <= 0.5
    const hOk = Math.abs(props.h - docHeight) <= 0.5
    if (!xOk || !yOk || !hOk) {
      editor.store.update(RIBBON_SHAPE_ID, (s: any) => ({
        ...s,
        x: RIBBON_LANE_X,
        y: docTop,
        isLocked: true,
        props: { ...s.props, w: RIBBON_LANE_WIDTH, h: docHeight },
      }))
    }
  } else {
    editor.createShape({
      id: RIBBON_SHAPE_ID,
      type: 'understanding-line' as any,
      x: RIBBON_LANE_X,
      y: docTop,
      rotation: 0,
      isLocked: true,
      opacity: 1,
      props: {
        w: RIBBON_LANE_WIDTH,
        h: docHeight,
        segments: '[]',
      },
    })
  }
}

/**
 * Process a highlight drawn in the ribbon zone: a mark on the sentences whose
 * printed lines it covers, all of them, give or take half a line at each end.
 */
export async function processRibbonHighlight(editor: Editor, shapeId: TLShapeId): Promise<void> {
  const shape = editor.getShape(shapeId)
  if (!shape) return

  const bounds = editor.getShapePageBounds(shapeId)
  if (!bounds) return

  const hlColor = (shape.props as any).color || 'green'
  const status = HIGHLIGHT_TO_STATUS[hlColor] as LineStatus | undefined
  if (!status) return

  // Capture SVG path from DOM before deleting the highlight
  const hlEl = document.querySelector(`[data-shape-id="${shapeId}"]`)
  const svgPath = hlEl?.querySelector('path')
  const pathD = svgPath?.getAttribute('d') || null
  const hlStroke = svgPath?.getAttribute('stroke') || null
  const hlStrokeWidth = svgPath?.getAttribute('stroke-width') || null

  editor.deleteShape(shapeId)

  const ribbon = getRibbonShape(editor)
  if (!ribbon) return

  whenShown(now => {
    const touched = new Set<number>(), missed = new Set<number>()
    for (const row of now.rows) {
      const covered = (row.y1 + row.y2) / 2 >= bounds.minY - (row.y2 - row.y1) / 2 && (row.y1 + row.y2) / 2 <= bounds.maxY + (row.y2 - row.y1) / 2
      for (const sentence of row.sentences) (covered ? touched : missed).add(sentence)
    }
    const whole = new Set([...touched].filter(sentence => !missed.has(sentence)))
    if (whole.size) {
      shown.set({ ...now, rows: now.rows.map(row => row.sentences.length && [...row.sentences, ...row.maybe].every(sentence => whole.has(sentence)) ? { ...row, status } : row) })
      addMark(editor, status, spansOf(now, whole), now.version)
    }
  })

  if (pathD) {
    window.dispatchEvent(new CustomEvent('ribbon-suck-in', {
      detail: {
        pathD,
        stroke: hlStroke,
        strokeWidth: hlStrokeWidth,
        shapeX: shape.x,
        shapeY: shape.y,
        ribbonY: ribbon.y,
        status,
      },
    }))
  }
}

export function isInRibbonZone(editor: Editor, shapeId: TLShapeId): boolean {
  const bounds = editor.getShapePageBounds(shapeId)
  if (!bounds) return false
  const ribbon = getRibbonShape(editor)
  if (!ribbon) return false
  const ribbonBounds = editor.getShapePageBounds(ribbon.id)
  if (!ribbonBounds) return false
  // Drawn across anybody's stripe, it is still the reader's own ribbon it marks.
  return overlapsRibbonX(bounds, { minX: ribbonBounds.minX - ribbonStripesWidth(ribbonOthers()), maxX: ribbonBounds.maxX })
}

// Half-height (page-space px) of the eraser's head on the ribbon, and how far
// beside the ribbon it still erases.
const ERASE_RADIUS = 6
const ERASE_REACH = 20

/**
 * The eraser on the ribbon. It clears every line between where it goes down
 * and where it lifts that it passes over, however fast, and the whole of each
 * sentence on them; one stroke is one mark.
 */
function setupRibbonEraser(editor: Editor): () => void {
  let from: number | null = null

  const sweep = (y: number) => {
    const y1 = Math.min(from ?? y, y) - ERASE_RADIUS, y2 = Math.max(from ?? y, y) + ERASE_RADIUS
    from = y
    const last = swept.get()
    const [before] = last
    swept.set([{ y1: Math.min(before?.y1 ?? y1, y1), y2: Math.max(before?.y2 ?? y2, y2) }])
  }
  const finish = (keep: boolean) => {
    const strokes = swept.get()
    from = null
    if (!strokes.length) return
    if (keep) whenShown(now => {
      const touched = new Set<number>()
      for (const row of now.rows) if (strokes.some(({ y1, y2 }) => row.y1 < y2 && row.y2 > y1)) for (const sentence of row.sentences) touched.add(sentence)
      const lost = now.rows.map(row => row.status && [...row.sentences, ...row.maybe].some(sentence => touched.has(sentence)) ? { ...row, status: null } : row)
      if (lost.some((row, at) => row !== now.rows[at])) {
        shown.set({ ...now, rows: lost })
        editor.markHistoryStoppingPoint('erase ribbon')
        addMark(editor, 'unchecked', spansOf(now, touched), now.version)
      }
    })
    swept.set([])
  }

  const onEvent = (event: any) => {
    if (editor.getCurrentToolId() !== 'eraser') { if (from !== null) finish(event.name === 'pointer_up'); return }
    if (event.type === 'misc' && (event.name === 'cancel' || event.name === 'interrupt')) { finish(false); return }
    if (event.type !== 'pointer') return
    const { x, y } = editor.inputs.getCurrentPagePoint()
    if (event.name === 'pointer_down' && x >= RIBBON_LANE_X - ribbonStripesWidth(ribbonOthers()) - ERASE_REACH && x <= RIBBON_LANE_X + RIBBON_LANE_WIDTH + ERASE_REACH) sweep(y)
    else if (event.name === 'pointer_move' && from !== null) sweep(y)
    else if (event.name === 'pointer_up' && from !== null) { sweep(y); finish(true) }
  }
  editor.on('event', onEvent)
  return () => { editor.off('event', onEvent) }
}

export { RIBBON_SHAPE_ID }
