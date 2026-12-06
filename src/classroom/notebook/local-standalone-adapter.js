import {
  buildStandaloneZipBytes,
  createStandaloneLibraryState,
  safeDownloadStem,
  synthesizeStandaloneQmd,
} from '../../../server/lib/classroom-standalone-notebook.mjs'
import { prepareClassroomQmdDraft } from '../../../server/lib/classroom-qmd-chunks.mjs'

const STANDALONE_DB_NAME = 'tlda-standalone-notebook-v1'
const DRAFT_STORE = 'drafts'
const LIBRARY_STORE = 'library'

function openStandaloneStore() {
  const memory = new Map()
  let dbPromise = null
  if (typeof indexedDB !== 'undefined') {
    dbPromise = new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open(STANDALONE_DB_NAME, 1)
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains(DRAFT_STORE)) db.createObjectStore(DRAFT_STORE)
          if (!db.objectStoreNames.contains(LIBRARY_STORE)) db.createObjectStore(LIBRARY_STORE)
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error)
      } catch (error) {
        reject(error)
      }
    }).catch(() => null)
  }

  async function idbOp(storeName, key, value) {
    const db = dbPromise ? await dbPromise : null
    if (!db) {
      const storageKey = `${STANDALONE_DB_NAME}:${storeName}:${key}`
      if (value === undefined) {
        if (memory.has(storageKey)) return memory.get(storageKey)
        try {
          const raw = localStorage.getItem(storageKey)
          return raw ? JSON.parse(raw) : null
        } catch {
          return null
        }
      }
      memory.set(storageKey, value)
      try {
        localStorage.setItem(storageKey, JSON.stringify(value))
      } catch {
        // Quota exceeded or restricted storage; keep in-memory copy for this session.
      }
      return value
    }
    return new Promise((resolve, reject) => {
      const writing = value !== undefined
      const tx = db.transaction(storeName, writing ? 'readwrite' : 'readonly')
      const store = tx.objectStore(storeName)
      const req = writing ? store.put(value, key) : store.get(key)
      tx.oncomplete = () => resolve(req.result ?? null)
      tx.onabort = () => reject(tx.error || new Error('Local browser storage closed.'))
    })
  }

  return {
    getDraft: key => idbOp(DRAFT_STORE, key),
    putDraft: (key, value) => idbOp(DRAFT_STORE, key, value),
    getLibrary: key => idbOp(LIBRARY_STORE, key),
    putLibrary: (key, value) => idbOp(LIBRARY_STORE, key, value),
  }
}

function triggerBrowserDownload(blob, filename) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.style.display = 'none'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function extractStarterFromAnswerDom(questionEl, templateEl) {
  // Check for Quarto Live embedded exercise source script inside governing exercise
  const cellContainer = questionEl || templateEl
  const webrScript = cellContainer?.querySelector('script[type^="webr-"][type$="-contents"]')
  if (webrScript?.textContent?.trim()) {
    try {
      const bytes = Uint8Array.from(atob(webrScript.textContent.trim()), ch => ch.charCodeAt(0))
      const parsed = JSON.parse(new TextDecoder().decode(bytes))
      if (typeof parsed?.code === 'string' && parsed.code.trim()) {
        return { starterCode: parsed.code.trim(), starterFence: '{webr}' }
      }
    } catch {
      // Malformed base64 payload; fall back to ordinary DOM code blocks below.
    }
  }
  const codeBlock = templateEl?.querySelector('pre > code')
  if (codeBlock?.textContent?.trim()) {
    return { starterCode: codeBlock.textContent.trim(), starterFence: '{r}' }
  }
  return { starterCode: '', starterFence: '{r}' }
}

/**
 * Built-in local storage adapter for standalone Quarto HTML / GitHub Pages
 * with zero backend required. Persists draft QMD and media/crops in IndexedDB
 * (falling back to localStorage/memory) and provides `.qmd` and `.zip` downloads.
 */
export function createLocalStandaloneAdapter({
  notebookId = '',
  qmdUrl = '',
  documentTitle = '',
  questions = [],
} = {}) {
  const key = notebookId || location.pathname || 'standalone-homework'
  const stem = safeDownloadStem(notebookId || location.pathname.split('/').pop() || documentTitle || 'homework-draft')
  const backing = openStandaloneStore()
  let libraryState = null
  let libraryLoaded = null

  async function ensureLibraryState() {
    if (libraryState) return libraryState
    if (!libraryLoaded) {
      libraryLoaded = backing.getLibrary(key).then(saved => {
        libraryState = createStandaloneLibraryState(Array.isArray(saved) ? saved : [])
        return libraryState
      })
    }
    return libraryLoaded
  }

  async function resolveInitialQmd() {
    const embedded = document.querySelector('script[type="application/x-quarto-qmd"][data-hw-notebook-source]')
    if (embedded?.textContent?.trim()) {
      return prepareClassroomQmdDraft(embedded.textContent)
    }
    if (qmdUrl) {
      try {
        const res = await fetch(qmdUrl, { credentials: 'same-origin' })
        if (res.ok) return prepareClassroomQmdDraft(await res.text())
      } catch {
        // Fall through to DOM synthesis when sibling QMD is not reachable.
      }
    }
    const specs = questions.map(({ id, question, template }) => ({
      id,
      ...extractStarterFromAnswerDom(question, template),
    }))
    return prepareClassroomQmdDraft(synthesizeStandaloneQmd({
      title: documentTitle || document.title || stem,
      questions: specs,
    }))
  }

  return {
    name: 'local-standalone',
    cacheKey: `standalone:${key}`,
    capabilities: {
      tableLibrary: true,
      libraryRemoval: true,
      pollIntervalMs: 0,
    },
    linkPrefixes: [],

    async openDraft(updateStatus, { prepare }) {
      const [stored, initialRaw] = await Promise.all([
        backing.getDraft(key).catch(() => null),
        resolveInitialQmd(),
      ])
      let currentDoc = prepare(typeof stored?.document === 'string' && stored.document.trim() ? stored.document : initialRaw)
      let timer = null
      let writes = Promise.resolve()

      async function save() {
        clearTimeout(timer)
        const snapshot = currentDoc
        updateStatus('Saving locally…')
        const write = writes.then(() => backing.putDraft(key, { document: snapshot, updatedAt: new Date().toISOString() }))
        writes = write.catch(() => { /* keep write queue advancing after transient storage errors */ })
        try {
          await write
          updateStatus('Saved locally in this browser')
        } catch (error) {
          updateStatus(`Could not save locally: ${error?.message || error}`, true)
        }
      }

      updateStatus(stored?.document ? 'Restored local draft from this browser' : 'Local standalone draft (saved in this browser)')
      if (!stored?.document) {
        void backing.putDraft(key, { document: currentDoc, updatedAt: new Date().toISOString() })
          .catch(() => { /* initial seed save is best-effort until the student edits */ })
      }

      return {
        get document() { return currentDoc },
        get metadata() { return { qmdFile: `${stem}.qmd`, setupChunks: [], resources: [] } },
        update(nextDocument) {
          currentDoc = nextDocument
          updateStatus('Saving locally…')
          clearTimeout(timer)
          timer = setTimeout(() => { void save() }, 250)
        },
        save,
      }
    },

    async listLibrary() {
      const state = await ensureLibraryState()
      return state.listAll()
    },

    async addMedia(questionId, payload) {
      const state = await ensureLibraryState()
      const formatted = state.add(questionId, payload)
      await backing.putLibrary(key, state.snapshot())
      return formatted
    },

    async removeMedia(questionId, kind, id, { source = '' } = {}) {
      const state = await ensureLibraryState()
      const formatted = state.remove(questionId, kind, id, { source })
      await backing.putLibrary(key, state.snapshot())
      return formatted
    },

    getSubmitLink() {
      return null
    },

    getTransferInfo() {
      return null
    },

    downloadQmd(documentText) {
      const blob = new Blob([String(documentText || '')], { type: 'text/markdown;charset=utf-8' })
      triggerBrowserDownload(blob, `${stem}.qmd`)
    },

    async downloadZip(documentText) {
      const state = await ensureLibraryState()
      const zipBytes = buildStandaloneZipBytes({
        stem,
        documentText,
        libraryRows: state.snapshot(),
      })
      const blob = new Blob([zipBytes], { type: 'application/zip' })
      triggerBrowserDownload(blob, `${stem}.zip`)
    },
  }
}
