import { openClassroomNotebookDraft } from './classroom-notebook-save'

/**
 * Storage adapter connecting `notebook-core` to tlda's Classroom server API
 * (`/api/classroom/assignments/:assignmentId/draft/...`).
 */
export function createTldaClassroomAdapter({
  apiBase,
  assignmentId = '',
  submitUrl = '',
}) {
  const cleanApiBase = String(apiBase || '').replace(/\/+$/, '')
  const apiUrl = path => new URL(`${cleanApiBase}/${String(path).replace(/^\/+/, '')}`, location.origin)

  async function request(path, options = {}) {
    const response = await fetch(apiUrl(path), { credentials: 'same-origin', ...options })
    if (!response.ok) {
      const message = await response.json().catch(() => null)
      throw new Error(message?.error || `Draft request failed (HTTP ${response.status}).`)
    }
    return response.json()
  }

  return {
    name: 'tlda-classroom',
    cacheKey: apiUrl('source').pathname,
    capabilities: {
      tableLibrary: true,
      libraryRemoval: true,
      pollIntervalMs: 5000,
    },
    linkPrefixes: [
      cleanApiBase,
      ...(assignmentId ? [`/classroom/assignments/${encodeURIComponent(assignmentId)}/draft`] : []),
    ],

    openDraft(updateStatus, { prepare, onRemote }) {
      return openClassroomNotebookDraft(apiUrl('source'), updateStatus, { prepare, onRemote })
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
      const response = await fetch(apiUrl('homework.zip'), { credentials: 'same-origin' })
      if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `The server answered HTTP ${response.status}.`)
      const link = document.createElement('a')
      link.href = URL.createObjectURL(await response.blob())
      link.download = /filename="?([^";]+)/.exec(response.headers.get('content-disposition') || '')?.[1] || 'homework.zip'
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
    },

    getSubmitLink() {
      if (!submitUrl) return null
      return { href: submitUrl, label: 'Submission & hand-in' }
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
