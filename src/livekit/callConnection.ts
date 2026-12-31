/**
 * This page's connection to the call (`server/lib/call.mjs`).
 *
 * Every page has one, so it can show that somebody is in the call. A page in the
 * call also sends the sound of its own microphone, which the server has written
 * down. What can't be sent yet waits here and goes out in order.
 */
import { DATABASE_WS } from '../activeConfig'
import { appendToken } from '../authToken'
import { callIdentity } from './callIdentity'

export interface CallState {
  connected: boolean
  people: readonly { identity: string, name: string, trouble: string | null }[]
  /** The meeting under way, or null when nobody is in the call. */
  meeting: string | null
  transcript: 'on' | 'paused' | 'failing' | 'off'
  pausedBy: string | null
  trouble: string | null
}

let state: CallState = { connected: false, people: [], meeting: null, transcript: 'on', pausedBy: null, trouble: null }
const listeners = new Set<() => void>()
function set(patch: Partial<CallState>) {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}
export const getCall = () => state
export function subscribeCall(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

type Message = { type: string, [key: string]: unknown }
// About 10 minutes of one person's sound.
const WAITING_MAX = 12_000
let waiting: { message: Message, at: number }[] = []
let socket: WebSocket | null = null
let started = false
let retry = 0
let me: { identity: string, name: string } | null = null
let place: string | null = null

function deliver() {
  while (socket?.readyState === WebSocket.OPEN && waiting.length) {
    const { message, at } = waiting.shift()!
    socket.send(JSON.stringify({ ...message, when: Math.round(at), ago: Math.max(0, Math.round(Date.now() - at)) }))
  }
}

function send(message: Message, at = Date.now()) {
  if (!me) return
  waiting.push({ message, at })
  if (waiting.length > WAITING_MAX) waiting.shift()
  deliver()
}

function open() {
  const opening = socket = new WebSocket(appendToken(`${DATABASE_WS}/ws/call`))
  opening.onopen = () => {
    retry = 0
    set({ connected: true })
    if (me) opening.send(JSON.stringify({ type: 'join', ...me }))
    if (me) opening.send(JSON.stringify({ type: 'place', project: place }))
    deliver()
  }
  opening.onmessage = event => {
    const message = JSON.parse(event.data)
    if (message.type !== 'call') return
    const { people, meeting, transcript, pausedBy, trouble } = message
    set({ people, meeting, transcript, pausedBy, trouble })
  }
  opening.onclose = () => {
    if (socket !== opening) return
    socket = null
    // Who is in the call is no longer known, so the button stops saying.
    set({ connected: false, people: [], meeting: null })
    setTimeout(open, Math.min(15_000, 500 * 2 ** retry++))
  }
}

export function connectCall() {
  if (started) return
  started = true
  open()
}

/** Who this page is in the call: as it joined, even if they take another name since. */
export const myCallIdentity = () => me?.identity ?? callIdentity()

export function enterCall(identity: string, name: string, muted: boolean) {
  if (me?.identity === identity && me.name === name) return
  me = { identity, name }
  if (socket?.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'join', ...me }))
    socket.send(JSON.stringify({ type: 'place', project: place }))
  }
  // Nothing is coming, and that is no gap.
  if (muted) send({ type: 'muted' })
}

export function exitCall() {
  if (!me) return
  send({ type: 'leave' })
  me = null
  // Said while the server was away, by somebody who has since left.
  if (socket?.readyState !== WebSocket.OPEN) waiting = []
}

/** Which project is open here, or null on the index. */
export function setCallPlace(project: string | null) {
  if (place === project) return
  place = project
  send({ type: 'place', project })
}

/** `endedAt` is when the last of it was heard, which a busy page can be late in passing on. */
export const sendCallSound = (pcm: string, endedAt: number) => send({ type: 'sound', pcm }, endedAt)
export const sayMuted = () => send({ type: 'muted' })
export const reportCaptureTrouble = (trouble: string | null) => send({ type: 'trouble', trouble })
export const pauseTranscript = () => send({ type: 'pause' })
export const resumeTranscript = () => send({ type: 'resume' })
