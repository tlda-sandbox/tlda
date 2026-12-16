import type { RecordingMeta } from '../recording/recorder'
import type { AvStickyShape } from '../shapes/AvStickyShape'

export type PaperSticky = AvStickyShape & { x: number; y: number }
export type Audience = 'private' | 'public'
export interface PaperMessage {
  id: string
  authorId: string
  authorName: string
  createdAt: string
  visibility: Audience
  replyTo: string | null
  page: number
  sticky: PaperSticky
}
export interface PaperInbox {
  viewer: { id: string; name: string; owner: boolean } | null
  messages: PaperMessage[]
}

/** Page numbers in a joined paper run through the supplement. In the gap
 * between pages, use the nearer page edge. The exact anchor is the sticky. */
export function feedbackPage(sticky: PaperSticky, pages: { bounds: { y: number; h: number } }[]) {
  const y = sticky.y + sticky.props.h / 2
  let nearest = 0, distance = Infinity
  for (const [i, { bounds }] of pages.entries()) {
    const gap = Math.max(0, bounds.y - y, y - bounds.y - bounds.h)
    if (gap < distance) { distance = gap; nearest = i + 1 }
  }
  return nearest
}

/** One snapshot and one invitation. Never install a global fetch hook or
 * delegate media URLs to the course, relay or fleet token helpers. */
export function paperFeedback(origin: string, documentKey: string, code = '') {
  const base = `${origin}/api/projects/${documentKey}`
  const feedback = `${base}/feedback`
  function request(url: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers)
    if (code) headers.set('x-tlda-student-token', code)
    return fetch(url, { ...init, headers, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' })
  }
  async function read(url: string, init: RequestInit) {
    const response = await request(url, init)
    if (!response.ok) {
      const detail = await response.json().catch(() => null)
      throw new Error(`${init.method ?? 'GET'} ${new URL(url).pathname} returned HTTP ${response.status}${detail?.error ? ` — ${detail.error}` : ''}`)
    }
    return response
  }
  return {
    async inbox(signal: AbortSignal): Promise<PaperInbox> {
      return (await read(feedback, { signal })).json()
    },
    async post(sticky: PaperSticky, page: number, visibility: Audience, replyTo: string | null, signal: AbortSignal): Promise<PaperMessage> {
      const response = await read(feedback, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sticky, page, visibility, replyTo }), signal })
      const { message } = await response.json()
      if (message?.sticky?.props?.recordingId !== sticky.props.recordingId || message.visibility !== visibility || message.replyTo !== replyTo) {
        throw new Error('The server did not confirm this recording and audience.')
      }
      return message
    },
    async withdraw(id: string, signal: AbortSignal): Promise<string[]> {
      const response = await read(`${feedback}/${encodeURIComponent(id)}`, { method: 'DELETE', signal })
      const { removed } = await response.json()
      if (!Array.isArray(removed) || !removed.includes(id)) throw new Error('The server did not confirm withdrawal.')
      return removed
    },
    /** draftOutbox supplies absolute URLs. Only this paper's two writes may carry the code. */
    upload(url: string, init: RequestInit) {
      if (!code || init.method !== 'POST' || !url.startsWith(base + '/') ||
          !/^\/recording(?:\/[a-zA-Z0-9_-]+\/audio)?$/.test(url.slice(base.length))) {
        throw new Error('The recording upload does not belong to this signed-in paper.')
      }
      return read(url, init)
    },
    async load(doc: string, id: string, signal: AbortSignal) {
      if (doc !== documentKey || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('This recording belongs to a different paper.')
      const url = `${base}/recording-draft/${id}`
      const recording: RecordingMeta = await (await read(url, { signal })).json()
      if (recording.doc !== doc || recording.id !== id || recording.prelude || recording.parent) {
        throw new Error('The recording does not match this paper sticky.')
      }
      const audio = recording.audioMime ? await (await read(`${url}/audio`, { signal })).blob() : null
      return { recording, audio }
    },
  }
}
