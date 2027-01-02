import { askServer, openClassroomNotebookDraft } from './server-draft.mjs'

/** Cover everything in this window, canvas and all, with `words` or nothing; `null` takes the cover off. */
function cover(words) {
  const doc = window.top.document
  let sheet = doc.getElementById('tlda-homework-cover')
  if (words === null) { if (sheet) { sheet.remove(); doc.body.inert = false } return }
  if (!sheet) {
    sheet = doc.createElement('div')
    sheet.id = 'tlda-homework-cover'
    sheet.setAttribute('role', 'alert')
    sheet.style.cssText = 'position: fixed; inset: 0; z-index: 2147483647; display: grid; place-content: center; padding: 2rem; background: Canvas; color: CanvasText; font: 16px/1.5 system-ui, sans-serif'
    doc.documentElement.append(sheet)
    document.activeElement?.blur()
  }
  // Only a page that stays needs to be closed to the keyboard too.
  if (words) doc.body.inert = true
  sheet.replaceChildren(Object.assign(doc.createElement('p'), { textContent: words, style: 'max-width: 32rem; margin: 0' }))
}

/**
 * Open what is at this address now, for whoever is signed in. The page may be on
 * its way somewhere else already, such as to the other student's own homework,
 * and a reload at once would cancel that; it is covered meanwhile.
 */
const leave = () => void setTimeout(() => window.top.location.reload(), 1000)

/**
 * Storage adapter connecting `notebook-core` to tlda's Classroom server API
 * (`/api/classroom/assignments/:assignmentId/draft/...`).
 */
export function createTldaClassroomAdapter({
  apiBase,
  assignmentId = '',
  reader = '',
}) {
  // Says whose page this is, so that it is refused once somebody else has signed in.
  const ask = (address, options = {}) => askServer(address, { ...options, headers: { ...options.headers, ...(reader && { 'x-tlda-draft-reader': reader }) } })
  const cleanApiBase = String(apiBase || '').replace(/\/+$/, '')
  const apiUrl = path => new URL(`${cleanApiBase}/${String(path).replace(/^\/+/, '')}`, location.origin)

  const assignmentUrl = path => new URL(`/api/classroom/assignments/${encodeURIComponent(assignmentId)}/${path}`, location.origin)

  async function request(path, options = {}) {
    const response = await ask(apiUrl(path), { credentials: 'same-origin', ...options })
    if (!response.ok) {
      const message = await response.json().catch(() => null)
      throw new Error(message?.error || `Draft request failed (HTTP ${response.status}).`)
    }
    return response.json()
  }

  return {
    name: 'tlda-classroom',
    cacheKey: `${apiUrl('source').pathname}:${reader}`,
    capabilities: {
      tableLibrary: true,
      libraryRemoval: true,
      pollIntervalMs: 5000,
    },
    linkPrefixes: [
      cleanApiBase,
      ...(assignmentId ? [`/classroom/assignments/${encodeURIComponent(assignmentId)}/draft`] : []),
    ],

    openDraft(updateStatus, { prepare, onRemote, onPosted }) {
      return openClassroomNotebookDraft(apiUrl('source'), updateStatus, { prepare, onRemote, onPosted, reader, signedOut: { cover, leave }, fetchOptions: { headers: reader ? { 'x-tlda-draft-reader': reader } : {} } })
    },

    /** Where a file of this homework is, for code that reads it. */
    resourceUrl(path) {
      return apiUrl(`files/${path.split('/').map(encodeURIComponent).join('/')}`).href
    },

    listLibrary() {
      return request('library')
    },

    addMedia(questionId, payload) {
      return request(`questions/${encodeURIComponent(questionId)}/library`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    },

    removeMedia(questionId, kind, id) {
      return request(`questions/${encodeURIComponent(questionId)}/library/${kind}/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      })
    },

    // The server makes the ZIP, from what it has saved: the same files the student's editor gets.
    async downloadZip() {
      const response = await ask(apiUrl('homework.zip'), { credentials: 'same-origin' })
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `The server answered HTTP ${response.status}.`)
      const link = document.createElement('a')
      link.href = URL.createObjectURL(await response.blob())
      link.download = /filename="?([^";]+)/.exec(response.headers.get('content-disposition') || '')?.[1] || 'homework.zip'
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
    },

    /** What a cell printed when it was last run on any of the student's devices, or null. */
    readRun(question, cell) {
      return request(`runs/${encodeURIComponent(question)}/${encodeURIComponent(cell)}`)
    },
    /** When each cell was last run, by `question.cell`. */
    listRuns() {
      return request('runs')
    },
    async saveRun(question, cell, run) {
      const response = await ask(apiUrl(`runs/${encodeURIComponent(question)}/${encodeURIComponent(cell)}`), {
        method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(run),
      })
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `The server answered HTTP ${response.status}.`)
    },

    /** What the student wrote, as of `revision`, as a ZIP. */
    async ownFiles(revision) {
      const response = await ask(apiUrl(`homework.zip?own=${encodeURIComponent(revision)}`), { credentials: 'same-origin' })
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `The server answered HTTP ${response.status}.`)
      return new Uint8Array(await response.arrayBuffer())
    },

    /** Whether the student has drawn on this homework, on tlda's canvas. */
    async hasDrawing() {
      return (await request('drawing')).drawn
    },

    /** The newest hand-in, or null. */
    async lastHandIn() {
      const response = await ask(assignmentUrl('mine'), { credentials: 'same-origin' })
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`The server answered HTTP ${response.status}.`)
      return response.json()
    },

    /** Send a built hand-in. Sending the same press again is the same hand-in, whatever came in between. */
    async handIn({ bytes, pagePath, press }) {
      const address = assignmentUrl('mine/upload')
      address.searchParams.set('pagePath', pagePath)
      address.searchParams.set('press', press)
      const response = await ask(address, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/zip' }, body: bytes })
      const result = await response.json().catch(() => null)
      if (!response.ok) throw Object.assign(new Error([result?.error || `The server answered HTTP ${response.status}.`, ...(result?.problems || [])].join(' ')), { refused: true })
      if (!result?.submittedAt) throw new Error('The server sent no receipt.')
      return result
    },

    getTransferInfo() {
      const phoneUrl = new URL(location.href)
      phoneUrl.searchParams.set('phone', '1')
      return {
        qrUrl: apiUrl('qr').href,
        phoneUrl: phoneUrl.href,
        heading: 'Continue on your phone',
      }
    },
  }
}
