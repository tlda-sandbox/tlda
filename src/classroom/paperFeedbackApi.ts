import type { RecordingMeta } from '../recording/recorder'
import type { AvStickyShape } from '../shapes/AvStickyShape'
import type { PasskeyApi } from './classroomPasskeys'

export type PaperAccess = { id: string | null; name?: string; write: boolean; owner: boolean }
export type Writer = { id: string; name: string; write: boolean }

export function paperRoom(origin: string, documentKey: string) {
  const root = `${origin}/api/projects`
  const base = `${root}/${documentKey}`
  const passkeys = root + '/account/courses/notebook/passkeys'
  async function request(url: string, init: RequestInit) {
    return fetch(url, { ...init, credentials: 'include', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' })
  }
  async function read(url: string, init: RequestInit = {}) {
    const response = await request(url, init)
    if (!response.ok) {
      const detail = await response.json().catch(() => null)
      throw new Error(`${init.method ?? 'GET'} ${new URL(url).pathname} returned HTTP ${response.status}${detail?.error ? ` — ${detail.error}` : ''}`)
    }
    return response
  }
  const post = (url: string, body: unknown = {}) => read(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const api: PasskeyApi = {
    passkeyRegisterOptions: async () => (await post(passkeys + '/register/options')).json(),
    passkeyRegisterVerify: async (_, body) => (await post(passkeys + '/register/verify', body)).json(),
    passkeyAuthenticateOptions: async () => (await post(passkeys + '/authenticate/options')).json(),
    passkeyAuthenticateVerify: async (_, body) => (await post(passkeys + '/authenticate/verify', body)).json(),
  }
  return {
    uri: origin.replace(/^http/, 'ws') + '/sync/doc-' + documentKey,
    passkeys: api,
    signup: (name: string) => post(root + '/signup', { name }),
    signOut: () => post(root + '/signout'),
    async access(): Promise<PaperAccess> { return (await read(base + '/access')).json() },
    async writers(): Promise<Writer[]> { return (await read(base + '/writers')).json() },
    async change(id: string, write: boolean) {
      const result = await (await post(base + '/writers', { id, write })).json()
      if (result.id !== id || result.write !== write) throw new Error('The notebook did not confirm the write setting.')
    },
    async place({ x, y, rotation, props }: AvStickyShape & { x: number; y: number; rotation: number }) {
      const { recordingId, w, h, originX, originY } = props
      const result = await (await post(base + '/recording/' + encodeURIComponent(recordingId) + '/place',
        { x, y, rotation, w, h, originX, originY })).json()
      if (!result.id || result.recordingId !== recordingId) throw new Error('The room did not confirm sticky placement.')
    },
    upload(url: string, init: RequestInit) {
      if (init.method !== 'POST' || !url.startsWith(base + '/') ||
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
