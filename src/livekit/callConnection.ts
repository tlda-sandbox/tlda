/**
 * This page's connection to the call (`server/lib/call.mjs`).
 *
 * A page in the call sends the sound of its own microphone, which the server has
 * written down. What can't be sent yet waits here and goes out in order.
 */
import { DATABASE_WS } from '../activeConfig'
import { appendToken } from '../authToken'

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
    if (me) opening.send(JSON.stringify({ type: 'join', ...me }))
    if (me) opening.send(JSON.stringify({ type: 'place', project: place }))
    deliver()
  }
  opening.onclose = () => {
    if (socket !== opening) return
    socket = null
    setTimeout(open, Math.min(15_000, 500 * 2 ** retry++))
  }
}

export function enterCall(identity: string, name: string, muted: boolean) {
  if (me?.identity === identity && me.name === name) return
  me = { identity, name }
  if (!started) { started = true; open() }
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
