// The guide of a history copy: a list of stops, each a time on the clock with
// the place in the paper to show, the panels beside it and a narration card.
// The list is `historyClock.tour` in server.yaml, made up by whoever cut the
// copy; layouts are not part of the record. A list of one stop is only the view
// the copy opens with, and offers no tour.
//
// While a viewer rides, their view follows the stop the clock is at. Moving the
// paper or a panel steps them off, and leaves everything as they put it. The
// clock is theirs alone, so the guide runs in the page and not on the server.
import type { Editor, TLShapeId } from 'tldraw'
import { cameraIsAppMade, setCameraForApp } from './appCameraMoves'
import { getHistoryClock, getHistoryPaper, historyConfig, positionOfTime, seekHistoryClock, subscribeHistoryClock } from './historyClock'
import { getMainEditor } from './wm/editor-host-bridge'
import { hudPanels, hudPlacement, isFirstPanel } from './shapes/fleet-placement'
import { createHudPanel } from './shapes/fleet-utils'
import { arrangePanels, type SlotPanel } from './shapes/fleet-layout-slots'
import { fleetFilterForPillDrop } from './shapes/fleet-pill-drop-filter'
import { getLayoutReadabilityTokens } from './readabilityProfile'
import { readingLeft } from './paperReadingWidth'
import { currentDocumentInfo } from './loaders/types'

export type TourStop = {
  at: string
  /** 1-based page, and how far down it the top of the window is (0 to 1). */
  page?: number
  down?: number
  /** Share of the window the paper gets; the panels get the rest. */
  paper?: number
  /** Agents whose chats are beside the paper, top to bottom. */
  chats?: string[]
  /** What those chats show: only messages, those and what the agent wrote, or everything. */
  traffic?: 'chat' | 'quiet' | 'normal'
  card?: string
}
type Stop = Required<Pick<TourStop, 'page' | 'down' | 'paper' | 'chats' | 'traffic'>> & { position: number; card: string }
export type TourState = { riding: boolean; leftAt: number | null; cards: boolean; card: string }

const CARDS_KEY = 'tlda:history-tour-cards'
const GLIDE_MS = 600

// A stop keeps what it does not say from the stop before it, except the card.
const stops: Stop[] = []
for (const stop of (historyConfig?.tour ?? []) as TourStop[]) {
  const before = stops[stops.length - 1]
  stops.push({
    position: positionOfTime(Date.parse(stop.at)),
    page: stop.page ?? before?.page ?? 1,
    down: stop.down ?? (stop.page === undefined ? before?.down : undefined) ?? 0,
    paper: stop.paper ?? before?.paper ?? 0.5,
    chats: stop.chats ?? before?.chats ?? [],
    traffic: stop.traffic ?? before?.traffic ?? 'normal',
    card: stop.card ?? '',
  })
}

function stopAt(position: number): Stop | null {
  let current: Stop | null = stops[0] ?? null
  for (const stop of stops) if (stop.position <= position) current = stop
  return current
}

function cardsPreference(): boolean {
  try { return localStorage.getItem(CARDS_KEY) !== 'off' } catch { return true }
}

let state: TourState = { riding: true, leftAt: null, cards: cardsPreference(), card: stops[0]?.card ?? '' }
let shown: Stop | null = null
let arranged = ''
let moving = 0
let watched: Editor | null = null
const listeners = new Set<() => void>()

function update(change: Partial<TourState>): void {
  state = { ...state, ...change }
  for (const listener of [...listeners]) listener()
}

export const tourHasStops = stops.length > 1

export function getTourState(): TourState { return state }
export function subscribeTour(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function setTourCards(cards: boolean): void {
  try { localStorage.setItem(CARDS_KEY, cards ? 'on' : 'off') } catch { /* this visit only */ }
  update({ cards })
}

/** Get back on where the clock is, or with the clock back where they got off. */
export function rideTour(from: 'here' | 'left'): void {
  const { leftAt } = state
  shown = null
  update({ riding: true, leftAt: null })
  if (from === 'left' && leftAt !== null) seekHistoryClock(leftAt)
  else follow()
}

function stepOff(): void {
  if (!state.riding) return
  moving++ // Ends a glide in progress.
  update({ riding: false, leftAt: getHistoryClock()?.position ?? 0 })
}

function paperPages(editor: Editor) {
  return editor.getCurrentPageShapes()
    .filter(shape => (shape.type as string) === 'svg-page')
    .map(shape => editor.getShapePageBounds(shape.id as TLShapeId)!)
    .sort((a, b) => a.y - b.y)
}

function cameraFor(editor: Editor, stop: Stop) {
  const page = paperPages(editor)[stop.page - 1]
  if (!page) return null
  const viewport = editor.getViewportScreenBounds()
  const z = viewport.w * stop.paper / page.w
  return { x: viewport.w / z - page.maxX, y: 24 / z - (page.y + stop.down * page.h), z }
}

function panelRects(editor: Editor): string {
  const view = hudPlacement(editor)
  if (!view) return arranged
  return editor.getCurrentPageShapes()
    .filter(shape => hudPanels(editor, view.origins).some(panel => panel.shape.id === shape.id))
    .map(shape => {
      const { w, h } = shape.props as { w: number; h: number }
      return [shape.id, shape.x, shape.y, w, h].join()
    }).sort().join(';')
}

async function arrange(editor: Editor, stop: Stop): Promise<void> {
  if (!stop.chats.length) return
  const viewport = editor.getViewportScreenBounds()
  const { gap, marginGap } = getLayoutReadabilityTokens(viewport)
  const top = 48
  const bottom = 88 // Clear of the clock.
  const paperLeft = viewport.w * (1 - stop.paper)
  const w = Math.max(240, paperLeft - marginGap - readingLeft(editor))
  const h = (viewport.h - top - bottom - gap * (stop.chats.length - 1)) / stop.chats.length
  const panels = stop.chats.map((agent, index): SlotPanel => ({
    type: 'fleet-chat', side: 'left', x: -marginGap - w, y: top + index * (h + gap), w, h,
    // The quieter views are of a conversation, so they take its filter.
    filter: stop.traffic === 'normal' ? fleetFilterForPillDrop('agent', agent) : [[['dm', agent]]],
    trafficMode: stop.traffic,
  }))
  // With every panel closed the HUD has no frame to place panels by. The first
  // one makes it.
  if (isFirstPanel(editor)) {
    const [{ x, filter, trafficMode, ...rect }] = panels
    await createHudPanel(editor, 'fleet-chat', { ...rect, x: paperLeft + x }, { filter, trafficMode })
    for (let tries = 0; tries < 50 && !hudPlacement(editor); tries++) await new Promise(requestAnimationFrame)
  }
  const view = hudPlacement(editor)
  if (view) arrangePanels(editor, view, panels)
}

const sameView = (a: Stop | null, b: Stop) => !!a && a.page === b.page && a.down === b.down && a.paper === b.paper && a.traffic === b.traffic
  && a.chats.join('\n') === b.chats.join('\n')

function show(editor: Editor, stop: Stop, glide: boolean): void {
  const from = editor.getCamera()
  const to = cameraFor(editor, stop)
  if (!to) return
  const move = ++moving
  const started = performance.now()
  const finish = async () => {
    await arrange(editor, stop)
    // The panels settle within a frame or two of being placed.
    setTimeout(() => {
      if (move !== moving) return
      arranged = panelRects(editor)
      moving = 0
    }, 300)
  }
  const frame = () => {
    if (move !== moving || editor.isDisposed) return
    const t = glide ? Math.min(1, (performance.now() - started) / GLIDE_MS) : 1
    const eased = 1 - (1 - t) ** 3
    const between = (a: number, b: number) => a + (b - a) * eased
    setCameraForApp(editor, { x: between(from.x, to.x), y: between(from.y, to.y), z: between(from.z, to.z) })
    if (t < 1) requestAnimationFrame(frame)
    else requestAnimationFrame(() => { void finish() })
  }
  frame()
}

function follow(): void {
  const clock = getHistoryClock()
  const stop = clock && stopAt(clock.position)
  if (!stop) return
  if (state.card !== stop.card) update({ card: stop.card })
  if (!state.riding || stop === shown) return
  const editor = getMainEditor()
  // Between two papers there is nothing to arrange; startTour shows the stop
  // once the next one is there.
  if (!editor || editor !== watched) return
  const unchanged = sameView(shown, stop)
  const first = shown === null
  shown = stop
  if (!unchanged) show(editor, stop, !first)
}

/** Whether the paper on screen is the one the clock is at, with its panels. */
function paperIsReady(editor: Editor): boolean {
  const paper = getHistoryPaper()
  if (paper && currentDocumentInfo?.name !== paper.project) return false
  const view = hudPlacement(editor)
  return !!view && hudPanels(editor, view.origins).length > 0 && paperPages(editor).length > 0
}

/**
 * Watch the mounted paper, and each one that replaces it. A paper opens in the
 * stop's view whether or not the viewer is riding: they have not arranged that
 * one yet.
 */
export function startTour(): () => void {
  if (!stops.length) return () => {}
  let stopWatching = () => {}
  let seen: Editor | null = null
  let seenAt = 0
  const ready = setInterval(() => {
    const editor = getMainEditor()
    if (!editor || editor === watched || editor.isDisposed) return
    // A paper opens by putting back the place its reader left it at, shortly
    // after it mounts. That is not the viewer moving, so wait for it.
    if (editor !== seen) { seenAt = seen ? Date.now() : 0; seen = editor }
    const restoredAt = (window as Window & { __tldaCameraRestoredAt?: number }).__tldaCameraRestoredAt ?? 0
    if (restoredAt <= seenAt || !paperIsReady(editor)) return
    stopWatching()
    watched = editor
    shown = null
    arranged = ''
    const clock = getHistoryClock()
    const stop = clock && stopAt(clock.position)
    if (state.riding) follow()
    else if (stop) show(editor, stop, false)
    const checkMoved = () => {
      if (!state.riding || editor.isDisposed) return
      if (!cameraIsAppMade(editor, editor.getCamera())) stepOff()
      else if (moving === 0 && arranged && panelRects(editor) !== arranged) stepOff()
    }
    const offStore = editor.store.listen(checkMoved, { source: 'user', scope: 'all' })
    const onResize = () => { if (state.riding) { shown = null; follow() } }
    window.addEventListener('resize', onResize)
    stopWatching = () => { offStore(); window.removeEventListener('resize', onResize) }
  }, 100)
  const offClock = subscribeHistoryClock(follow)
  return () => { clearInterval(ready); offClock(); stopWatching(); watched = null }
}
