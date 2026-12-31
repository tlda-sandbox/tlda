function localNotebooks() {
  const open = new Promise((resolve, reject) => {
    const request = indexedDB.open('tlda-classroom-notebook-drafts', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('drafts')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Another tab is blocking notebook recovery.'))
  })
  return async function local(key, replacement) {
    const db = await open
    const writing = replacement !== undefined
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('drafts', writing ? 'readwrite' : 'readonly')
      const store = transaction.objectStore('drafts')
      const request = writing ? store.put(replacement, key) : store.get(key)
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(transaction.error || new Error('Notebook recovery storage closed.'))
    })
  }
}

const serverSaved = 'Saved to server'

export function openClassroomRunCache(endpointOrKey) {
  const local = localNotebooks()
  const prefix = typeof endpointOrKey === 'string' ? endpointOrKey : endpointOrKey.pathname
  return (question, chunk, replacement) => local(`${prefix}:run:${question}:${chunk}`, replacement)
}

export async function openClassroomNotebookDraft(endpoint, updateStatus, { prepare = document => document, fetchOptions = {} } = {}) {
  const tabKey = `tlda-classroom-notebook-tab:${endpoint.pathname}`
  let tab = sessionStorage.getItem(tabKey)
  if (!tab) {
    tab = crypto.randomUUID()
    sessionStorage.setItem(tabKey, tab)
  }
  const key = `${endpoint.pathname}:${tab}`
  const local = localNotebooks()
  const [disk, remote] = await Promise.allSettled([
    local(key),
    fetch(endpoint, { credentials: 'same-origin', ...fetchOptions }).then(async response => {
      if (!response.ok) {
        const details = await response.json().catch(() => null)
        throw new Error(details?.error || `Draft request returned HTTP ${response.status}.`)
      }
      return response.json()
    }),
  ])
  const stored = disk.status === 'fulfilled' ? disk.value : null
  const confirmed = remote.status === 'fulfilled' ? remote.value : null
  if (!stored && !confirmed) throw new Error(remote.reason?.message || 'No homework draft could be opened.')

  let state = stored?.pending || !confirmed
    ? stored
    : { revision: confirmed.revision, document: confirmed.document, pending: null, sending: null }
  state = { ...state, document: prepare(state.document) }
  let diskWrites = Promise.resolve()
  let sending = false
  let timer
  const localOnly = 'Saved on this device. Server save pending.'
  const unconfirmed = 'This browser could not save a recovery copy. Server save pending.'

  function persist() {
    const snapshot = state
    const write = diskWrites.then(() => local(key, snapshot))
    diskWrites = write.catch(() => {})
    return write
  }

  async function save() {
    if (sending || !state.pending) return
    clearTimeout(timer)
    sending = true
    updateStatus('Saving to server…')
    if (!state.sending) {
      const { document, revision, pending: changeId } = state
      state = { ...state, sending: { document, revision, changeId } }
    }
    const snapshot = state.sending
    let savedLocally = false
    try {
      savedLocally = await persist().then(() => true, () => false)
      const response = await fetch(endpoint, {
        credentials: 'same-origin',
        ...fetchOptions,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', ...(fetchOptions.headers || {}) },
        body: JSON.stringify(snapshot),
      })
      if (!response.ok) {
        const details = await response.json().catch(() => null)
        throw new Error(details?.error || `Draft save returned HTTP ${response.status}.`)
      }
      const saved = await response.json()
      const pending = state.pending === saved.changeId ? null : state.pending
      state = { ...state, revision: saved.revision, pending, sending: null }
      void persist().catch(() => {})
      updateStatus(pending ? 'Saving to server…' : serverSaved)
      if (pending) timer = setTimeout(save, 0)
    } catch (error) {
      updateStatus(`${savedLocally ? localOnly : unconfirmed} ${error.message}`, true)
    } finally {
      sending = false
    }
  }

  if (state.pending) {
    updateStatus('Recovered edits from this device.')
    timer = setTimeout(save, 0)
  } else {
    updateStatus(confirmed ? serverSaved : 'Opened the last saved copy on this device.')
    if (confirmed) void persist().catch(() => {})
  }
  window.addEventListener('online', save)

  return {
    get document() { return state.document },
    get metadata() { return confirmed || {} },
    update(document) {
      const pending = crypto.randomUUID()
      state = { ...state, document, pending }
      updateStatus('Saving…')
      void persist().then(
        () => { if (!sending && state.pending === pending) updateStatus(localOnly) },
        () => { if (!sending && state.pending === pending) updateStatus(unconfirmed) },
      )
      clearTimeout(timer)
      timer = setTimeout(save, 350)
    },
    save,
  }
}
