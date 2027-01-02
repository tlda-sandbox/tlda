function localNotebooks() {
  const open = new Promise((resolve, reject) => {
    const request = indexedDB.open('tlda-classroom-notebook-drafts', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('drafts')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('Another tab is blocking notebook recovery.'))
  })
  async function stored(mode, ask) {
    const db = await open
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('drafts', mode)
      const request = ask(transaction.objectStore('drafts'))
      transaction.oncomplete = () => resolve(request.result)
      transaction.onabort = () => reject(transaction.error || new Error('Notebook recovery storage closed.'))
    })
  }
  const local = (key, replacement) => replacement === undefined
    ? stored('readonly', store => store.get(key))
    : stored('readwrite', store => store.put(replacement, key))
  local.keys = () => stored('readonly', store => store.getAllKeys())
  return local
}

/** A request to the class server. When nothing answers, or only a gateway does, the error says so in `unreachable`. */
export async function askServer(address, options) {
  const response = await fetch(address, options).catch(error => error)
  if (response instanceof Error || [502, 503, 504].includes(response.status)) {
    throw Object.assign(new Error('The class server isn’t answering.'), { unreachable: true })
  }
  return response
}

const serverSaved = 'Saved'
const keptBoth = 'Saved. An answer was changed in two places, so it now holds both versions.'

export function openClassroomRunCache(endpointOrKey) {
  const local = localNotebooks()
  const prefix = typeof endpointOrKey === 'string' ? endpointOrKey : endpointOrKey.pathname
  return (question, chunk, replacement) => local(`${prefix}:run:${question}:${chunk}`, replacement)
}

/**
 * Hold `key` for as long as this tab is open, so another tab can tell work that
 * is being typed from work a closed tab left behind. Null when it is held.
 */
function holdKey(key) {
  if (!navigator.locks) return Promise.resolve(() => {})
  return new Promise((resolve, reject) => {
    navigator.locks.request(key, { ifAvailable: true }, lock => {
      if (!lock) { resolve(null); return undefined }
      return new Promise(release => resolve(release))
    }).catch(reject)
  })
}

export async function openClassroomNotebookDraft(endpoint, updateStatus, { prepare = document => document, onRemote = () => {}, fetchOptions = {}, reader = '', signedOut = null, onPosted = () => {} } = {}) {
  // What this browser keeps is one student's: another who signs in here finds
  // none of it, and it is still there when the first comes back.
  const place = `${endpoint.pathname}:${reader}`
  const tabKey = `tlda-classroom-notebook-tab:${place}`
  let tab = sessionStorage.getItem(tabKey)
  // A duplicated tab starts with the first one's name; it needs its own.
  if (!tab || !await holdKey(`${place}:${tab}`)) {
    tab = crypto.randomUUID()
    sessionStorage.setItem(tabKey, tab)
    await holdKey(`${place}:${tab}`)
  }
  const key = `${place}:${tab}`
  let keep = null
  // When the page last heard that its student is gone. An answer to something
  // asked before that says nothing about whether they are back.
  let goneAt = -Infinity
  // Once it is going away, it asks nothing more: every answer would set the
  // reload going from the beginning again.
  let leaving = false
  const forever = () => new Promise(() => {})
  const back = asked => { if (asked > goneAt) signedOut?.cover(null) }
  // Signed out, or somebody else signed in: the page stops showing this homework
  // at once, and then sees to what is typed in it. Kept on this device, it is
  // there when its student comes back. Where the browser cannot keep it, this tab
  // has the only copy, so it stays, covered, and saves when its student is back.
  async function leaveIfSignedOut(response) {
    if (!signedOut || !reader || !(response.status === 401 || response.headers.has('x-tlda-other-reader'))) return
    if (leaving) return forever()
    goneAt = performance.now()
    signedOut.cover('')
    if (keep && !await keep()) {
      signedOut.cover('Somebody signed out here before the work on this page was saved, and this browser couldn’t keep it. Don’t close this tab. When the student whose homework it is signs in again, in another tab, it will be saved.')
      return
    }
    if (!leaving) { leaving = true; signedOut.leave() }
    return forever()
  }
  const local = localNotebooks()

  async function read(since = null) {
    const address = new URL(endpoint)
    if (since) address.searchParams.set('since', since)
    const asked = performance.now()
    const response = await askServer(address, { credentials: 'same-origin', ...fetchOptions })
    if (!response.ok) {
      await leaveIfSignedOut(response)
      const details = await response.json().catch(() => null)
      throw new Error(details?.error || `Draft request returned HTTP ${response.status}.`)
    }
    back(asked)
    onPosted(response.headers.get('x-tlda-homework'))
    return response.status === 204 ? null : response.json()
  }

  async function send({ document, revision, changeId }) {
    const asked = performance.now()
    const response = await askServer(endpoint, {
      credentials: 'same-origin',
      ...fetchOptions,
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...(fetchOptions.headers || {}) },
      body: JSON.stringify({ document, revision, changeId }),
    })
    if (!response.ok) {
      await leaveIfSignedOut(response)
      const details = await response.json().catch(() => null)
      throw Object.assign(new Error(details?.error || `Draft save returned HTTP ${response.status}.`), { refused: response.status < 500 })
    }
    back(asked)
    return response.json()
  }

  // What a closed tab had not finished saving. The server merges it, and refuses
  // it if it belongs to somebody else who used this browser.
  async function sendLeftBehind() {
    if (!navigator.locks) return
    const prefix = `${place}:`
    for (const other of await local.keys()) {
      if (typeof other !== 'string' || !other.startsWith(prefix) || other === key || other.startsWith(`${prefix}run:`)) continue
      const left = await local(other)
      if (!left?.pending) continue
      const release = await holdKey(other)
      if (!release) continue
      try {
        let revision = left.revision
        if (left.sending) {
          const saved = await send(left.sending)
          revision = saved.base || saved.revision
        }
        if (left.sending?.changeId !== left.pending) await send({ document: left.document, revision, changeId: left.pending })
        await local(other, { ...left, pending: null, sending: null })
      } catch (error) {
        console.warn(`Homework typed in a closed tab is still only on this device. ${error.message}`)
      } finally { release() }
    }
  }

  await sendLeftBehind().catch(error => console.warn(error.message))
  const [disk, remote] = await Promise.allSettled([local(key), read()])
  const stored = disk.status === 'fulfilled' ? disk.value : null
  const confirmed = remote.status === 'fulfilled' ? remote.value : null
  if (!stored && !confirmed) throw new Error(remote.reason?.message || 'No homework draft could be opened.')

  let state = stored?.pending || !confirmed
    ? stored
    : { revision: confirmed.revision, document: confirmed.document, pending: null, sending: null }
  state = { ...state, document: prepare(state.document) }
  let diskWrites = Promise.resolve()
  let sending = false
  let down = false
  let refusal = null
  let timer
  const here = screen.width <= 600 ? 'phone' : 'device'
  const unconfirmed = 'This browser could not keep a copy, and your latest typing is not saved yet.'

  // Typing is faster than a busy device's storage. What is waiting to be written
  // is always the newest, so a tab that closes loses at most the last moment.
  let waiting = null
  function persist() {
    if (!waiting) {
      waiting = diskWrites.then(() => { waiting = null; return local(key, state) })
      diskWrites = waiting.catch(() => {})
    }
    return waiting
  }
  // A full or stuck disk must hold up neither the server nor the page.
  const persisted = () => Promise.race([persist().then(() => true, () => false), new Promise(resolve => setTimeout(resolve, 2500, false))])
  keep = async () => !state.pending || persisted()

  async function save() {
    if (leaving) return forever()
    if (sending || !state.pending) return
    clearTimeout(timer)
    sending = true
    // Tried again every few seconds while the server is down, without saying so each time.
    if (!down) updateStatus('Saving…')
    if (!state.sending) {
      const { document, revision, pending: changeId } = state
      state = { ...state, sending: { document, revision, changeId } }
    }
    const snapshot = state.sending
    let savedLocally = false
    try {
      savedLocally = await persisted()
      const saved = await send(snapshot)
      down = false
      refusal = null
      const pending = state.pending === saved.changeId ? null : state.pending
      const merged = saved.document !== undefined
      // What is typed by now continues from this tab's own text, not from a merge it has not shown.
      state = { ...state, revision: merged && pending ? saved.base : saved.revision, pending, sending: null }
      if (merged && !pending) show(saved.document)
      void persist().catch(() => {})
      updateStatus(pending ? 'Saving…' : saved.keptBoth?.length ? keptBoth : serverSaved)
      if (pending) timer = setTimeout(save, 0)
    } catch (error) {
      down = Boolean(error.unreachable)
      refusal = error.refused ? error : null
      updateStatus(!savedLocally ? `${unconfirmed} ${error.message}`
        : down && !navigator.onLine ? `Saved on this ${here}. It goes up when you’re back online.`
          : down ? `The class server isn’t answering. Your work is saved on this ${here}, and goes up when it’s back.`
            : `Saved on this ${here}. ${error.message}`, true)
    } finally {
      sending = false
    }
  }

  function show(document) {
    state = { ...state, document: prepare(document) }
    onRemote(state.document)
  }

  /** Pick up what another device or an editor saved, unless there is something here to save first. */
  async function refresh() {
    if (leaving) return forever()
    if (state.pending) return save()
    const before = state
    const latest = await read(state.revision)
    if (!latest || state !== before || latest.revision === state.revision) return
    state = { ...state, revision: latest.revision }
    show(latest.document)
    void persist().catch(() => {})
    updateStatus(serverSaved)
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
    get revision() { return state.revision },
    get metadata() { return confirmed || {} },
    update(document) {
      const pending = crypto.randomUUID()
      state = { ...state, document, pending }
      if (!down) updateStatus('Saving…')
      void persist().catch(
        () => { if (!sending && state.pending === pending) updateStatus(unconfirmed) },
      )
      clearTimeout(timer)
      timer = setTimeout(save, 350)
    },
    save,
    refresh,
    /** Wait until everything typed so far is on the server, or say that it is not. */
    async settle() {
      const deadline = Date.now() + 15_000
      while (state.pending) {
        if (Date.now() > deadline) throw new Error('Your latest typing is not on the server yet. It is saved on this device; try again when you are online.')
        await save()
        // Waiting does not change what the server refused.
        if (refusal) throw refusal
        if (down) throw Object.assign(new Error('The class server isn’t answering.'), { unreachable: true })
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    },
  }
}
