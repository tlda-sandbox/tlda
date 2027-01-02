// The guide of a history copy: a list of stops, each a time on the clock with
// the place in the paper to show, the panels beside it and a narration card.
// The list is `historyClock.tour` in server.yaml, made up by whoever cut the
// copy; layouts are not part of the record. A list of one stop is only the view
// the copy opens with, and offers no tour.
//
// Two links say what the guide may move: the camera (the paper's scroll and zoom)
// and the layout (the panels). A viewer can do anything they like meanwhile; what
// they move stays until the next stop that changes that part of the view, which
// waits for their hands to be still. While the clock is paused the guide moves
// nothing, unless the viewer drags the clock. The clock is theirs alone, so the
// guide runs in the page and not on the server.
import type { Editor, TLShapeId } from 'tldraw'
import { setCameraForApp } from './appCameraMoves'
import { getHistoryClock, getHistoryPaper, historyConfig, positionOfTime, subscribeHistoryClock } from './historyClock'
import { dispatchFleetHudToggle, getMainEditor } from './wm/editor-host-bridge'
import { isFleetHudHidden } from './wm/fleet-hud-state'
import { hudPanels, hudPlacement, isFirstPanel, rememberHudPlacement } from './shapes/fleet-placement'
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
/** The parts of the view the guide may move, each by itself. */
export type TourLink = 'camera' | 'layout'
export type TourState = Record<TourLink, boolean> & { cards: boolean; card: string }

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

let state: TourState = { camera: true, layout: true, cards: cardsPreference(), card: stops[0]?.card ?? '' }
/** The stop whose camera, and whose layout, was last put up. */
let cameraAt: Stop | null = null
let layoutAt: Stop | null = null
/** The stop the camera is gliding to. */
let gliding: Stop | null = null
let position = -1
let wasPlaying = false
/** The panels the guide put there; the viewer's own are left alone. */
let placed: ReadonlySet<string> = new Set()
let moving = 0
let watched: Editor | null = null
let waiting: ReturnType<typeof setTimeout> | null = null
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

/** Linking brings that part of the view, and only that, to where the guide is now. */
export function setTourLink(link: TourLink, on: boolean): void {
  update({ [link]: on })
  if (!on && link === 'camera') stopGlide()
  const editor = getMainEditor()
  const clock = getHistoryClock()
  const stop = clock && stopAt(clock.position)
  if (on && stop && editor && editor === watched) show(editor, stop, { [link]: true })
}

function stopGlide(): void {
  moving++
  gliding = null
}

/** How long hands have to be still before the guide moves anything. */
const STILL_MS = 3000
const pressed = new Set<number>()
let lastInput = 0
let shownAt = 0

// A press on the clock or the card is not one on the view.
const onTheView = (event: Event) => !(event.target instanceof Element && event.target.closest('.history-clock-dock, .history-tour-card'))
function onInput(event: Event): void {
  if (event.type === 'pointerup' || event.type === 'pointercancel') {
    if (pressed.delete((event as PointerEvent).pointerId)) lastInput = Date.now()
    return
  }
  if (!onTheView(event)) return
  if (event.type === 'pointerdown') pressed.add((event as PointerEvent).pointerId)
  lastInput = Date.now()
  stopGlide() // Their hand on a gliding view stops it there.
  // A glide that a pause stopped is not taken up again once they have moved on.
  const clock = getHistoryClock()
  if (!cameraAt && clock && !clock.playing) cameraAt = stopAt(clock.position)
}
const INPUTS = ['pointerdown', 'pointerup', 'pointercancel', 'wheel', 'keydown'] as const

/** How long until the guide may move the view. */
function busyFor(): number {
  return pressed.size ? STILL_MS : Math.max(0, lastInput + STILL_MS - Date.now())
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

async function arrange(editor: Editor, stop: Stop, opening: boolean): Promise<void> {
  const viewport = editor.getViewportScreenBounds()
  const { gap, marginGap } = getLayoutReadabilityTokens(viewport)
  const top = 48
  const bottom = 88 // Clear of the clock.
  const paperLeft = viewport.w * (1 - stop.paper)
  const w = Math.max(240, paperLeft - marginGap - readingLeft(editor))
  const h = (viewport.h - top - bottom - gap * (stop.chats.length - 1)) / Math.max(1, stop.chats.length)
  const panels = stop.chats.map((agent, index): SlotPanel => ({
    type: 'fleet-chat', side: 'left', x: paperLeft - marginGap - w, y: top + index * (h + gap), w, h,
    // The quieter views are of a conversation, so they take its filter.
    filter: stop.traffic === 'normal' ? fleetFilterForPillDrop('agent', agent) : [[['dm', agent]]],
    trafficMode: stop.traffic,
  }))
  const placement = async () => {
    for (let tries = 0; tries < 50 && !hudPlacement(editor); tries++) await new Promise(requestAnimationFrame)
    return hudPlacement(editor)
  }
  if (panels.length && isFleetHudHidden()) {
    dispatchFleetHudToggle({ expanded: true })
    if (!isFirstPanel(editor)) await placement()
  }
  // With every panel closed the HUD has no frame to place panels by. The first
  // one makes it.
  if (panels.length && isFirstPanel(editor)) {
    const [{ filter, trafficMode, ...rect }] = panels
    await createHudPanel(editor, 'fleet-chat', rect, { filter, trafficMode })
  }
  const view = await placement()
  if (!view || editor.isDisposed) return
  // The guide's places are on the screen; a layout's are from the paper's edge,
  // and the paper may be anywhere if the viewer has the camera.
  const besidePaper = panels.map(panel => ({ ...panel, x: panel.x - view.edges.left }))
  // A paper opens on the guide's view alone, not on what was left there before.
  placed = new Set(arrangePanels(editor, view, besidePaper, opening ? undefined : placed))
}

const sameCamera = (a: Stop | null, b: Stop) => !!a && a.page === b.page && a.down === b.down && a.paper === b.paper
const sameLayout = (a: Stop | null, b: Stop) => !!a && a.paper === b.paper && a.traffic === b.traffic && a.chats.join('\n') === b.chats.join('\n')

/**
 * Panels keep their distance from the paper's edge. When only the paper is to
 * move, this takes the distance anew before each step, so they stay on the
 * screen where they are.
 */
function panelHolder(editor: Editor): (next: { x: number; z: number }) => void {
  const view = hudPlacement(editor)
  if (!view) return () => {}
  const camera = editor.getCamera()
  const edgeAt = (edge: number, next: { x: number; z: number }) => {
    const { x } = editor.getViewportScreenBounds()
    return ((edge - x) / camera.z - camera.x + next.x) * next.z + x
  }
  return next => rememberHudPlacement(editor, { ...view, edges: { left: edgeAt(view.edges.left, next), right: edgeAt(view.edges.right, next) } })
}

type Showing = { camera?: boolean; layout?: boolean; opening?: boolean; glide?: boolean }

/** Put up the stop's camera, its layout or both. The panels come once the paper is in place. */
function show(editor: Editor, stop: Stop, { camera = false, layout = false, opening = false, glide = true }: Showing): void {
  shownAt = Date.now()
  const arrangeNow = () => {
    layoutAt = stop
    void arrange(editor, stop, opening)
  }
  const from = editor.getCamera()
  const to = camera && cameraFor(editor, stop)
  if (!to) {
    if (layout) arrangeNow()
    return
  }
  const move = ++moving
  cameraAt = gliding = stop
  const holdPanels = layout ? null : panelHolder(editor)
  const started = performance.now()
  const frame = () => {
    // Stopped by a hand, a pause or the next stop. Panels still due come when
    // the guide may next move something.
    if (editor.isDisposed || move !== moving) return
    const t = glide ? Math.min(1, (performance.now() - started) / GLIDE_MS) : 1
    const eased = 1 - (1 - t) ** 3
    const between = (a: number, b: number) => a + (b - a) * eased
    const next = { x: between(from.x, to.x), y: between(from.y, to.y), z: between(from.z, to.z) }
    holdPanels?.(next)
    setCameraForApp(editor, next)
    if (t < 1) { requestAnimationFrame(frame); return }
    requestAnimationFrame(() => {
      if (move !== moving) return
      gliding = null
      if (layout && (state.layout || opening)) arrangeNow()
    })
  }
  frame()
}

function follow(): void {
  const clock = getHistoryClock()
  const stop = clock && stopAt(clock.position)
  if (!stop) return
  const dragged = clock.position !== position
  const paused = wasPlaying && !clock.playing && !dragged
  position = clock.position
  wasPlaying = clock.playing
  if (state.card !== stop.card) update({ card: stop.card })
  if (paused && gliding) {
    stopGlide()
    cameraAt = null // Play takes it up again.
  }
  if (!clock.playing && !dragged) return
  // Between two papers there is nothing to arrange; startTour shows the stop
  // once the next one is there.
  const editor = getMainEditor()
  if (!editor || editor !== watched) return
  if (gliding && sameCamera(gliding, stop) && sameLayout(gliding, stop)) return
  const camera = state.camera && !sameCamera(cameraAt, stop)
  const layout = state.layout && !sameLayout(layoutAt, stop)
  if (!camera && !layout) return
  const busy = busyFor()
  if (busy && clock.playing) {
    // Looks again then, and shows whichever stop the clock is at by that time.
    waiting ??= setTimeout(() => { waiting = null; follow() }, Math.max(100, busy))
    return
  }
  show(editor, stop, { camera, layout })
}

/** How long a paper has to bring its own panels before the guide puts one there. */
const PANELS_MS = 1500

/**
 * Whether the paper on screen is the one the clock is at, and the guide can
 * arrange it. That does not take a panel: whoever closed them all, or hid them,
 * on an earlier visit still opens on the guide's view.
 */
function paperIsReady(editor: Editor, openFor: number): boolean {
  const paper = getHistoryPaper()
  if (paper && currentDocumentInfo?.name !== paper.project) return false
  if (!paperPages(editor).length) return false
  const view = hudPlacement(editor)
  if (view && hudPanels(editor, view.origins).length) return true
  return openFor >= PANELS_MS
}

/**
 * Watch the mounted paper, and each one that replaces it. The first time a paper
 * opens it is in the stop's view, linked or not: the viewer has not arranged
 * that one yet.
 */
export function startTour(): () => void {
  if (!stops.length) return () => {}
  let seen: Editor | null = null
  let seenAt = 0
  const opened = new Set<string>()
  const ready = setInterval(() => {
    const editor = getMainEditor()
    if (!editor || editor === watched || editor.isDisposed) return
    // A paper opens by putting back the place its reader left it at, shortly
    // after it mounts. Wait for that, or it would undo the stop's view.
    if (editor !== seen) { seenAt = seen ? Date.now() : 0; seen = editor }
    const restoredAt = (window as Window & { __tldaCameraRestoredAt?: number }).__tldaCameraRestoredAt ?? 0
    if (restoredAt <= seenAt || !paperIsReady(editor, Date.now() - restoredAt)) return
    watched = editor
    placed = new Set()
    cameraAt = layoutAt = null
    stopGlide()
    const clock = getHistoryClock()
    const stop = clock && stopAt(clock.position)
    if (!stop) return
    position = clock.position
    update({ card: stop.card })
    const paper = getHistoryPaper()?.project ?? ''
    const first = !opened.has(paper)
    opened.add(paper)
    show(editor, stop, { camera: first || state.camera, layout: first || state.layout, opening: true, glide: false })
  }, 100)
  const offClock = subscribeHistoryClock(follow)
  for (const type of INPUTS) window.addEventListener(type, onInput, { capture: true, passive: true })
  // A turned or resized window gets the stop's view again, unless the viewer
  // has made it their own since.
  const onResize = () => {
    const editor = getMainEditor()
    if (cameraAt && layoutAt && editor && editor === watched && lastInput < shownAt) show(editor, cameraAt, { camera: state.camera, layout: state.layout, glide: false })
  }
  window.addEventListener('resize', onResize)
  return () => {
    clearInterval(ready)
    offClock()
    for (const type of INPUTS) window.removeEventListener(type, onInput, { capture: true })
    window.removeEventListener('resize', onResize)
    if (waiting) clearTimeout(waiting)
    waiting = null
    watched = null
  }
}
