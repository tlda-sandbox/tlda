function openRunCacheDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve, reject) => {
    try {
      const request = indexedDB.open('tlda-classroom-notebook-drafts', 1)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('drafts')) {
          request.result.createObjectStore('drafts')
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(new Error('Another tab is blocking notebook recovery.'))
    } catch (error) {
      reject(error)
    }
  }).catch(() => null)
}

/**
 * Local IndexedDB run-output cache keyed by a fork-isolated prefix + section + chunk ID.
 * Falls back gracefully to in-tab memory when IndexedDB is unavailable.
 */
export function openNotebookRunCache(endpointOrKey) {
  const memory = new Map()
  const dbPromise = openRunCacheDb()
  const prefix = typeof endpointOrKey === 'string' ? endpointOrKey : endpointOrKey.pathname

  return async function runCache(section, chunk, replacement) {
    const key = `${prefix}:run:${section}:${chunk}`
    const writing = replacement !== undefined
    if (writing) memory.set(key, replacement)
    const db = await dbPromise
    if (!db) return writing ? undefined : memory.get(key)
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction('drafts', writing ? 'readwrite' : 'readonly')
        const store = transaction.objectStore('drafts')
        const request = writing ? store.put(replacement, key) : store.get(key)
        transaction.oncomplete = () => resolve(writing ? undefined : request.result)
        transaction.onabort = () => reject(transaction.error || new Error('Notebook recovery storage closed.'))
        transaction.onerror = () => reject(transaction.error || new Error('Notebook recovery storage failed.'))
      })
    } catch {
      return writing ? undefined : memory.get(key)
    }
  }
}

export const openClassroomRunCache = openNotebookRunCache
