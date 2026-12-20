import { DefaultColorStyle, type Editor, type TLPointerEventInfo } from 'tldraw'
import { getPref } from '../preferences'
import { BROWSE_ICON_URL, CROSS_ROWS, TLDRAW_ICON_BASE, ZONE_HIGHLIGHT_MASK_URL, ZONE_PENCIL_MASK_URL } from '../highlighterSlots'
import { distance, isPlainPencil, PENCIL_HOLD_DRIFT_PX } from './pencilGestures'
import { deckPresentation, isDeckNavActive, requestDeckStep, type DeckStep } from '../deckNavHandshake'

/** Every tunable of the pen tool wheel. The on/off switch is the
 * `pen-tool-wheel` preference (Preferences > Input > Pen), read at pen-down. */
export const penToolWheel = {
  enabled: () => getPref('pen-tool-wheel') as boolean,
  /** A stationary pen opens the selector in one step. */
  solidMs: 250,
  closeFadeMs: 150,
  /** Screen pixels, independent of paper zoom. */
  radiusPx: 42,
  inkRadiusPx: 11,
  iconRadiusPx: 9,
  swatchRadiusPx: 7,
  /** Backtrack to the center to see the tools again. */
  colorDeadRatio: 0.45,
  slideStepRatio: 1.35,
  bandOpacity: 0.12,
  /** Icons at rest (`--ui-tone-rest`), and under the pen or current (`--ui-tone-active`). */
  iconRestOpacity: 0.55,
  iconActiveOpacity: 0.85,
}

type Point = { x: number; y: number }

export type WheelTool = 'eraser' | 'highlight' | 'select' | 'draw'
export type WheelTarget = WheelTool | 'prev' | 'next'

/** Three opposite pairs on the same circle, at regular-hexagon vertices. */
const deckTargets: { tool: WheelTarget; dx: number; dy: number }[] = [
  { tool: 'eraser', dx: -0.5, dy: -Math.sqrt(3) / 2 },
  { tool: 'highlight', dx: 0.5, dy: -Math.sqrt(3) / 2 },
  { tool: 'next', dx: 1, dy: 0 },
  { tool: 'select', dx: 0.5, dy: Math.sqrt(3) / 2 },
  { tool: 'draw', dx: -0.5, dy: Math.sqrt(3) / 2 },
  { tool: 'prev', dx: -1, dy: 0 },
]

const paperTargets = deckTargets.filter(t => t.dy !== 0).map(({ tool, dx, dy }) => ({
  tool, dx: Math.sign(dx) * Math.SQRT1_2, dy: Math.sign(dy) * Math.SQRT1_2,
}))

export function wheelTargets(navigation = false) {
  return navigation ? deckTargets : paperTargets
}

/** Use the slider's icons and the active ink color. */
export function wheelIcon(tool: WheelTool, colorId: string): { maskUrl: string; fill: string | null } {
  if (tool === 'eraser') return { maskUrl: `${TLDRAW_ICON_BASE}#tool-eraser`, fill: null }
  if (tool === 'select') return { maskUrl: BROWSE_ICON_URL, fill: null }
  return { maskUrl: tool === 'draw' ? ZONE_PENCIL_MASK_URL : ZONE_HIGHLIGHT_MASK_URL, fill: wheelColorHex(colorId) }
}

export function wheelColorHex(colorId: string): string {
  return CROSS_ROWS.find(s => s.id === colorId)?.color ?? '#ffc940'
}

/** The color turn uses the slider's nine colors, in its row order,
 * clockwise from 12 o'clock before rotation. */
export const WHEEL_COLORS = CROSS_ROWS.filter(s => s.id !== 'eraser' && s.id !== 'select')

export function swatchPoint(index: number, rotation: number, radius: number) {
  const angle = rotation + index * 2 * Math.PI / WHEEL_COLORS.length
  return { x: radius * Math.sin(angle), y: -radius * Math.cos(angle) }
}

/** Only the painted dots count. The dot under the pen expands to the ink tool's size. */
export function wheelColorAt(center: Point, point: Point, radius: number, rotation = 0, active?: string | null): string | null {
  const delta = { x: point.x - center.x, y: point.y - center.y }
  return WHEEL_COLORS.find((slot, i) => {
    const hit = slot.id === active ? penToolWheel.inkRadiusPx : penToolWheel.swatchRadiusPx
    return distance(delta, swatchPoint(i, rotation, radius)) <= hit
  })?.id ?? null
}

export function wheelTargetAt(center: Point, point: Point, radius: number, navigation = false): WheelTarget | null {
  for (const t of wheelTargets(navigation)) {
    const hit = t.tool === 'highlight' || t.tool === 'draw' ? penToolWheel.inkRadiusPx : penToolWheel.iconRadiusPx
    if (distance(point, { x: center.x + t.dx * radius, y: center.y + t.dy * radius }) <= hit) return t.tool
  }
  return null
}

export function wheelStepAt(center: Point, point: Point, radius: number): DeckStep | null {
  const dx = point.x - center.x, dy = point.y - center.y
  const r = distance(center, point)
  if (r < radius * 0.6 || Math.abs(dy) > Math.abs(dx) / Math.sqrt(3)) return null
  const direction = dx < 0 ? 'prev' : 'next'
  return r >= radius * penToolWheel.slideStepRatio ? `slide-${direction}` : direction
}

/** `colors` is the second step: the pen or highlighter was reached without
 * lifting, and that same circle now offers colors. */
export type WheelView = {
  phase: 'solid' | 'colors' | 'closing'; x: number; y: number; radius: number; current: WheelTool | null; hover: WheelTarget | null
  /** Only in `colors`: the tool being colored, the current color and the one under the pen. */
  colorTool?: 'draw' | 'highlight'; color?: string; colorHover?: string | null
  colorRotation?: number; navigation?: boolean; step?: DeckStep | null
}

/** The ghost clicker set a wheel step leaves at its lift point. The deck's
 * navigator draws it; a later wheel step replaces it, and using the ordinary
 * deck clicker clears it. */
export type WheelClicker = Point & { shapeId: string; step: DeckStep }
let clicker: WheelClicker | null = null
const clickerListeners = new Set<() => void>()
export const penWheelClicker = {
  get: () => clicker,
  subscribe(fn: () => void) { clickerListeners.add(fn); return () => { clickerListeners.delete(fn) } },
  set(next: WheelClicker | null) { clicker = next; clickerListeners.forEach(fn => fn()) },
}

let view: WheelView | null = null
const listeners = new Set<() => void>()
export const penToolWheelView = {
  get: () => view,
  subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
  set(next: WheelView | null) { view = next; listeners.forEach(fn => fn()) },
}

type ActiveWheelSession = {
  editor: Editor
  pointerId: number
  isDone: () => boolean
  isSolid: () => boolean
  cancel: () => void
  addSolidHook: (fn: () => void) => void
  movePoint: (point: Point) => void
  upPoint: (point: Point) => void
}

let activeWheel: ActiveWheelSession | null = null
const hookedEditors = new WeakSet<Editor>()
const nativeToolEditors = new WeakMap<Editor, Editor>()

/** Ensure any active tool on `editor` (select, hand, text-select, note, math-note,
 * voice-note, arrow, geo, laser, etc.) opens the pen tool wheel on a motionless
 * Pencil hold and rolls back any provisional mark/shape when the wheel solidifies. */
export function ensureEditorPenWheel(editor: Editor, nativeToolEditor?: Editor) {
  // Classroom uses tldraw's stock draw tools. Its annotation canvas receives
  // the pen, but the reader owns the selected tool and color.
  if (nativeToolEditor) nativeToolEditors.set(editor, nativeToolEditor)
  if (hookedEditors.has(editor)) return
  hookedEditors.add(editor)
  const origDispatch = editor.dispatch.bind(editor)
  editor.dispatch = ((info: TLPointerEventInfo | any) => {
    if (info?.type === 'pointer') {
      const nativeTools = nativeToolEditors.get(editor)
      const toolEditor = nativeTools ?? editor
      if (info.name === 'pointer_down') {
        const toolId = editor.getCurrentToolId()
        const selfManaged = !nativeTools && (toolId === 'draw' || toolId === 'highlight' || toolId === 'eraser')
        if (!selfManaged && isPlainPencil(info) && penToolWheel.enabled()) {
          const prevToolId = toolId
          const editingBefore = editor.getEditingShapeId()
          const shapesBefore = new Set(editor.getCurrentPageShapeIds())
          const markId = editor.markHistoryStoppingPoint('pen-wheel-hold')
          const cleanup = () => {
            editor.cancel()
            if (editor.getEditingShapeId() !== editingBefore) {
              editor.setEditingShape(editingBefore)
            }
            const created = [...editor.getCurrentPageShapeIds()].filter(id => !shapesBefore.has(id))
            if (created.length) {
              editor.deleteShapes(created)
              if (markId) editor.squashToMark(markId)
            }
            if (editor.getCurrentToolId() !== prevToolId) {
              editor.setCurrentTool(prevToolId)
            }
          }
          const result = origDispatch(info)
          beginPenToolWheel(toolEditor, {
            pointerId: info.pointerId,
            start: { x: info.point.x, y: info.point.y },
            sources: [window],
            toScreen: e => ({ x: e.clientX, y: e.clientY }),
            consume: true,
            currentTool: prevToolId,
            onSolid: cleanup,
          })
          return result
        }
      } else if (info.name === 'pointer_move') {
        if (activeWheel && activeWheel.editor === toolEditor && activeWheel.pointerId === info.pointerId && !activeWheel.isDone()) {
          activeWheel.movePoint({ x: info.point.x, y: info.point.y })
        }
      } else if (info.name === 'pointer_up') {
        if (activeWheel && activeWheel.editor === toolEditor && activeWheel.pointerId === info.pointerId && !activeWheel.isDone()) {
          activeWheel.upPoint({ x: info.point.x, y: info.point.y })
        }
      }
    }
    return origDispatch(info)
  }) as typeof editor.dispatch
}

/** A hold that starts at pen-down. Nothing is touched until it solidifies:
 * moving before then dissipates it and the pen's ordinary behavior continues.
 * Once solid the pen is the wheel's until lift. `toScreen` maps an event on any
 * of `sources` to top-window screen px. */
export function beginPenToolWheel(editor: Editor, opts: {
  pointerId: number
  start: Point
  sources: EventTarget[]
  toScreen: (e: PointerEvent) => Point
  /** Called once when it solidifies, to take the pen away from the active tool. */
  onSolid?: () => void
  /** Keep the solid hold's events (and the click after lift) from the page under it. */
  consume?: boolean
  /** Override the starting tool ID if the active tool auto-switched on pointer_down. */
  currentTool?: string
}) {
  if (!penToolWheel.enabled()) return null
  if (activeWheel && activeWheel.editor === editor && activeWheel.pointerId === opts.pointerId && !activeWheel.isDone()) {
    if (opts.onSolid) activeWheel.addSolidHook(opts.onSolid)
    return { cancel: activeWheel.cancel, isSolid: activeWheel.isSolid }
  }
  const sources = [...new Set(opts.sources)]
  const documents = [...new Set(sources.map(s => {
    if (s === window) return document
    if ('documentElement' in (s as Document)) return s as Document
    return (s as Node).ownerDocument
  }).filter((d): d is Document => !!d?.documentElement))]
  const savedSelect: Array<{ doc: Document; htmlUser: string; htmlWebkit: string; bodyUser: string; bodyWebkit: string }> = []
  const solidHooks: Array<() => void> = opts.onSolid ? [opts.onSolid] : []
  const radius = penToolWheel.radiusPx
  const presentation = deckPresentation(editor)
  const navigation = !!presentation && isDeckNavActive(presentation.ownerShapeId)
  const toolId = opts.currentTool ?? editor.getCurrentToolId()
  const current = paperTargets.some(t => t.tool === toolId) ? toolId as WheelTool : null
  const color = (editor.getInstanceState().stylesForNextShape?.['tldraw:color'] as string) || 'yellow'
  let solid = false
  let done = false
  let colors: { tool: 'draw' | 'highlight'; rotation: number; hover: string | null } | null = null
  const show = (phase: WheelView['phase'], hover: WheelTarget | null = null, step: DeckStep | null = null) =>
    penToolWheelView.set({ phase, x: opts.start.x, y: opts.start.y, radius, current, hover, navigation, step })
  const colorAt = (point: Point) => colors && wheelColorAt(opts.start, point, radius, colors.rotation, colors.hover)
  const targetAt = (point: Point) => wheelTargetAt(opts.start, point, radius, navigation)
  const solidTimer = setTimeout(() => {
    if (done) return
    solid = true
    for (const doc of documents) {
      const htmlStyle = doc.documentElement.style as CSSStyleDeclaration & { webkitUserSelect?: string }
      const bodyStyle = doc.body?.style as (CSSStyleDeclaration & { webkitUserSelect?: string }) | undefined
      savedSelect.push({
        doc,
        htmlUser: htmlStyle.userSelect,
        htmlWebkit: htmlStyle.webkitUserSelect ?? '',
        bodyUser: bodyStyle?.userSelect ?? '',
        bodyWebkit: bodyStyle?.webkitUserSelect ?? '',
      })
      htmlStyle.userSelect = 'none'
      htmlStyle.webkitUserSelect = 'none'
      if (bodyStyle) {
        bodyStyle.userSelect = 'none'
        bodyStyle.webkitUserSelect = 'none'
      }
      doc.getSelection?.()?.removeAllRanges()
    }
    for (const fn of solidHooks) fn()
    show('solid')
  }, penToolWheel.solidMs)

  const consume = (e: Event) => { if (opts.consume) { e.preventDefault(); e.stopImmediatePropagation() } }
  const swallowClick = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation() }
  const finish = () => {
    if (done) return
    done = true
    if (activeWheel === session) activeWheel = null
    clearTimeout(solidTimer)
    for (const s of savedSelect.splice(0)) {
      const htmlStyle = s.doc.documentElement.style as CSSStyleDeclaration & { webkitUserSelect?: string }
      const bodyStyle = s.doc.body?.style as (CSSStyleDeclaration & { webkitUserSelect?: string }) | undefined
      htmlStyle.userSelect = s.htmlUser
      htmlStyle.webkitUserSelect = s.htmlWebkit
      if (bodyStyle) {
        bodyStyle.userSelect = s.bodyUser
        bodyStyle.webkitUserSelect = s.bodyWebkit
      }
    }
    for (const s of sources) {
      s.removeEventListener('pointermove', onMove, true)
      s.removeEventListener('pointerup', onUp, true)
      s.removeEventListener('pointercancel', onCancel, true)
    }
    window.removeEventListener('blur', onBlur)
    document.removeEventListener('visibilitychange', onBlur)
    if (penToolWheelView.get()) {
      penToolWheelView.set({ ...penToolWheelView.get()!, phase: 'closing', hover: null, colorHover: null })
      setTimeout(() => { if (penToolWheelView.get()?.phase === 'closing') penToolWheelView.set(null) }, 200)
    }
  }
  const movePoint = (point: Point) => {
    if (done) return
    if (!solid) {
      if (distance(opts.start, point) > PENCIL_HOLD_DRIFT_PX) finish()
      return
    }
    for (const s of savedSelect) s.doc.getSelection?.()?.removeAllRanges()
    if (distance(opts.start, point) < radius * penToolWheel.colorDeadRatio) colors = null
    const hover = colors ? null : targetAt(point)
    // Rotate the current color under the arriving pen, keeping the circle fixed.
    if (hover === 'draw' || hover === 'highlight') {
      colors = { tool: hover, hover: color, rotation: Math.atan2(point.x - opts.start.x, opts.start.y - point.y)
        - Math.max(0, WHEEL_COLORS.findIndex(slot => slot.id === color)) * 2 * Math.PI / WHEEL_COLORS.length }
    }
    if (colors) {
      colors.hover = colorAt(point)
      const { tool, rotation, hover: colorHover } = colors
      penToolWheelView.set({ phase: 'colors', x: opts.start.x, y: opts.start.y, radius, current,
        hover: colorHover ? tool : null, colorTool: tool, color, colorRotation: rotation, colorHover })
      return
    }
    const step = navigation ? wheelStepAt(opts.start, point, radius) : null
    show('solid', step ? (step.endsWith('next') ? 'next' : 'prev') : hover, step)
  }
  const upPoint = (point: Point, domEvent?: Event) => {
    if (done) return
    const wasSolid = solid
    const pickedColor = colorAt(point)
    const tool = !wasSolid ? null : colors ? (pickedColor ? colors.tool : null) : targetAt(point)
    const step = wasSolid && !colors && navigation ? wheelStepAt(opts.start, point, radius) : null
    if (wasSolid) {
      if (domEvent) consume(domEvent)
      if (opts.consume) for (const s of sources) {
        s.addEventListener('click', swallowClick, true)
        setTimeout(() => s.removeEventListener('click', swallowClick, true), 400)
      }
    }
    finish()
    if (pickedColor) editor.setStyleForNextShapes(DefaultColorStyle, pickedColor)
    if (step && presentation) {
      requestDeckStep(presentation.ownerShapeId, step)
      penWheelClicker.set({ ...point, shapeId: presentation.ownerShapeId, step })
    } else if (tool && tool !== 'prev' && tool !== 'next') editor.setCurrentTool(tool)
  }
  const onMove = (event: Event) => {
    if (done) return
    const e = event as PointerEvent
    if (e.pointerId !== opts.pointerId) return
    if (solid) consume(e)
    movePoint(opts.toScreen(e))
  }
  const onUp = (event: Event) => {
    if (done) return
    const e = event as PointerEvent
    if (e.pointerId !== opts.pointerId) return
    upPoint(opts.toScreen(e), e)
  }
  const onCancel = (event: Event) => { if ((event as PointerEvent).pointerId === opts.pointerId) finish() }
  // Moving focus into an app iframe blurs the window while the app keeps focus.
  const onBlur = () => { if (!document.hasFocus() || document.hidden) finish() }
  const session: ActiveWheelSession = {
    editor,
    pointerId: opts.pointerId,
    isDone: () => done,
    isSolid: () => solid,
    cancel: finish,
    addSolidHook: (fn: () => void) => {
      if (solid && !done) fn()
      else solidHooks.push(fn)
    },
    movePoint,
    upPoint: (pt: Point) => upPoint(pt),
  }
  activeWheel = session
  for (const s of sources) {
    s.addEventListener('pointermove', onMove, true)
    s.addEventListener('pointerup', onUp, true)
    s.addEventListener('pointercancel', onCancel, true)
  }
  window.addEventListener('blur', onBlur)
  document.addEventListener('visibilitychange', onBlur)
  return { cancel: finish, isSolid: () => solid }
}
