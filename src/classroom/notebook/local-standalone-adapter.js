import {
  buildStandaloneZipBytes,
  createStandaloneLibraryState,
  isNotebookResource,
  readStandaloneHandout,
  safeDownloadStem,
  synthesizeStandaloneQmd,
} from '../../../server/lib/classroom-standalone-notebook.mjs'
import { extractClassroomPreambleSetup, prepareClassroomQmdDraft } from '../../../server/lib/classroom-qmd-chunks.mjs'

const STANDALONE_DB_NAME = 'tlda-standalone-notebook-v1'
const DRAFT_STORE = 'drafts'
const LIBRARY_STORE = 'library'

const UNSAVED_TAB_ONLY_MESSAGE = 'Browser storage unavailable — kept only in this tab, not saved (download .qmd or .zip before closing)'

function openStandaloneStore({ indexedDbFactory, localStorageImpl } = {}) {
  const memory = new Map()
  const idbFactory = indexedDbFactory !== undefined
    ? indexedDbFactory
    : (typeof indexedDB !== 'undefined' ? indexedDB : null)
  const lsImpl = localStorageImpl !== undefined
    ? localStorageImpl
    : (typeof localStorage !== 'undefined' ? localStorage : null)

  let dbPromise = null
  if (idbFactory && typeof idbFactory.open === 'function') {
    dbPromise = new Promise((resolve, reject) => {
      try {
        const req = idbFactory.open(STANDALONE_DB_NAME, 1)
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

  function readFallback(storageKey) {
    if (memory.has(storageKey)) return { value: memory.get(storageKey), source: 'memory' }
    if (lsImpl && typeof lsImpl.getItem === 'function') {
      try {
        const raw = lsImpl.getItem(storageKey)
        if (raw) return { value: JSON.parse(raw), source: 'localstorage' }
      } catch {
        /* localStorage denied or corrupted; fall back to empty memory state */
      }
    }
    return { value: null, source: 'none' }
  }

  function writeFallback(storageKey, value) {
    memory.set(storageKey, value)
    if (lsImpl && typeof lsImpl.setItem === 'function') {
      try {
        lsImpl.setItem(storageKey, JSON.stringify(value))
        return { persisted: 'localstorage', error: null }
      } catch (error) {
        return { persisted: 'memory', error }
      }
    }
    return { persisted: 'memory', error: new Error('Browser storage is unavailable in this environment.') }
  }

  async function idbRead(storeName, key) {
    const storageKey = `${STANDALONE_DB_NAME}:${storeName}:${key}`
    const db = dbPromise ? await dbPromise : null
    if (db) {
      try {
        const value = await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readonly')
          const req = tx.objectStore(storeName).get(key)
          tx.oncomplete = () => resolve(req.result ?? null)
          tx.onabort = () => reject(tx.error || new Error('Local browser storage closed.'))
          tx.onerror = () => reject(tx.error || new Error('Local browser storage failed.'))
        })
        if (value !== null) return { value, source: 'indexeddb' }
      } catch {
        /* IndexedDB read failed; fall back to localStorage/memory */
      }
    }
    return readFallback(storageKey)
  }

  async function idbWrite(storeName, key, value) {
    const storageKey = `${STANDALONE_DB_NAME}:${storeName}:${key}`
    memory.set(storageKey, value)
    const db = dbPromise ? await dbPromise : null
    if (db) {
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite')
          tx.objectStore(storeName).put(value, key)
          tx.oncomplete = () => resolve()
          tx.onabort = () => reject(tx.error || new Error('Local browser storage closed.'))
          tx.onerror = () => reject(tx.error || new Error('Local browser storage failed.'))
        })
        return { persisted: 'indexeddb', error: null }
      } catch {
        /* IndexedDB write failed; try localStorage before downgrading to memory-only */
      }
    }
    return writeFallback(storageKey, value)
  }

  return {
    getDraft: key => idbRead(DRAFT_STORE, key),
    putDraft: (key, value) => idbWrite(DRAFT_STORE, key, value),
    getLibrary: key => idbRead(LIBRARY_STORE, key),
    putLibrary: (key, value) => idbWrite(LIBRARY_STORE, key, value),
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

function readEmbeddedAssetPaths() {
  if (typeof document === 'undefined') return []
  const el = document.querySelector('script[type="application/json"][data-hw-notebook-assets]')
  if (!el?.textContent?.trim()) return []
  try {
    const parsed = JSON.parse(el.textContent)
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string' && item.trim()) : []
  } catch {
    /* malformed embedded asset manifest ignored; export falls back to QMD + linked uploads */
    return []
  }
}

/**
 * Built-in local storage adapter for standalone Quarto HTML / GitHub Pages
 * with zero backend required. Persists draft QMD and media/crops in IndexedDB
 * (falling back to localStorage, or honest in-tab-only memory mode when browser
 * storage is denied) and provides `.qmd` and `.zip` downloads seeded from the
 * staged solution-free assignment asset bundle.
 */
export function createLocalStandaloneAdapter({
  notebookId = '',
  qmdUrl = '',
  handoutUrl = '',
  rContext = '',
  documentTitle = '',
  questions = [],
  assetPaths = null,
  baseFiles = null,
  indexedDbFactory = undefined,
  localStorageImpl = undefined,
  fetchImpl = undefined,
  downloadImpl = triggerBrowserDownload,
} = {}) {
  const pathname = typeof location !== 'undefined' ? (location.pathname || '') : ''
  const key = notebookId || pathname || 'standalone-homework'
  const stem = safeDownloadStem(notebookId || pathname.split('/').pop() || documentTitle || 'homework-draft')
  const backing = openStandaloneStore({ indexedDbFactory, localStorageImpl })
  const fetchFn = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null)
  let libraryState = null
  let libraryLoaded = null
  let cachedBaseFiles = null
  let cachedHandout = null
  const listed = Array.isArray(assetPaths) ? assetPaths : readEmbeddedAssetPaths()

  // A posted book can already carry the assignment's data inside its handout.
  // Only mount data from this assignment. Its QMD and scripts are never run.
  async function loadHandout() {
    if (!handoutUrl) return []
    if (!cachedHandout) {
      const url = new URL(handoutUrl, location.href)
      if (url.origin !== location.origin) throw new Error(`The handout is on a different origin (${url.origin}).`)
      const res = await fetchFn(url.href, { credentials: 'same-origin', redirect: 'error' })
      if (!res.ok) throw new Error(`Could not load ${handoutUrl} (HTTP ${res.status}).`)
      const files = readStandaloneHandout(new Uint8Array(await res.arrayBuffer()), stem)
      if (!files.length) throw new Error(`${handoutUrl} has no files under ${stem}/.`)
      cachedHandout = files
    }
    return cachedHandout
  }

  async function ensureLibraryState() {
    if (libraryState) return libraryState
    if (!libraryLoaded) {
      libraryLoaded = backing.getLibrary(key).then(saved => {
        const rows = saved?.value
        libraryState = createStandaloneLibraryState(Array.isArray(rows) ? rows : [])
        return libraryState
      })
    }
    return libraryLoaded
  }

  async function loadBaseAssetFiles() {
    if (Array.isArray(baseFiles)) return baseFiles
    if (cachedBaseFiles) return cachedBaseFiles
    if (!listed.length) return []
    const loaded = []
    if (!fetchFn) {
      throw new Error('Cannot bundle assignment assets: fetch is unavailable in this environment.')
    }
    const baseHref = typeof location !== 'undefined' && location.href ? location.href : undefined
    for (const relPath of listed) {
      const targetUrl = baseHref ? new URL(relPath, baseHref).href : relPath
      const res = await fetchFn(targetUrl, { credentials: 'same-origin' })
      if (!res.ok) {
        throw new Error(`Could not bundle assignment asset ${relPath} (HTTP ${res.status}).`)
      }
      loaded.push({
        path: relPath,
        bytes: new Uint8Array(await res.arrayBuffer()),
      })
    }
    cachedBaseFiles = loaded
    return loaded
  }

  async function resolveInitialQmd() {
    const embedded = typeof document !== 'undefined'
      ? document.querySelector('script[type="application/x-quarto-qmd"][data-hw-notebook-source]')
      : null
    if (embedded?.textContent?.trim()) {
      return prepareClassroomQmdDraft(embedded.textContent)
    }
    if (qmdUrl && fetchFn) {
      try {
        const res = await fetchFn(qmdUrl, { credentials: 'same-origin' })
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
      title: documentTitle || (typeof document !== 'undefined' ? document.title : '') || stem,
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
      const [storedResult, initialRaw] = await Promise.all([
        backing.getDraft(key).catch(() => ({ value: null, source: 'none' })),
        resolveInitialQmd(),
      ])
      const stored = storedResult?.value
      // Setup belongs to the published assignment, even when restoring an older draft.
      const context = rContext.trim() ? JSON.parse(rContext) : {}
      const metadata = {
        qmdFile: `${stem}.qmd`,
        setupChunks: [...(context.chunks || []), ...extractClassroomPreambleSetup(initialRaw)],
        sharedImage: context.sharedImage,
        resources: listed.filter(isNotebookResource),
        handoutData: async () => (await loadHandout()).filter(file => file.path.startsWith('data/') && isNotebookResource(file.path)),
      }
      const restoredFromStorage = typeof stored?.document === 'string' && stored.document.trim().length > 0
      let currentDoc = prepare(restoredFromStorage ? stored.document : initialRaw)
      let timer = null
      let writes = Promise.resolve()

      async function save() {
        clearTimeout(timer)
        const snapshot = currentDoc
        updateStatus('Saving locally…')
        const write = writes.then(() => backing.putDraft(key, { document: snapshot, updatedAt: new Date().toISOString() }))
        writes = write.catch(() => { /* keep write queue advancing after transient storage errors */ })
        try {
          const outcome = await write
          if (outcome?.persisted === 'memory') {
            updateStatus(UNSAVED_TAB_ONLY_MESSAGE, true)
          } else {
            updateStatus('Saved locally in this browser')
          }
        } catch (error) {
          updateStatus(`Could not save locally: ${error?.message || error}`, true)
        }
      }

      if (restoredFromStorage) {
        updateStatus('Restored local draft from this browser')
      } else {
        updateStatus('Checking browser storage…')
        const seedOutcome = await backing.putDraft(key, { document: currentDoc, updatedAt: new Date().toISOString() })
          .catch(error => ({ persisted: 'memory', error }))
        if (seedOutcome?.persisted === 'memory') {
          updateStatus(UNSAVED_TAB_ONLY_MESSAGE, true)
        } else {
          updateStatus('Local standalone draft (saved in this browser)')
        }
      }

      return {
        get document() { return currentDoc },
        metadata,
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
      downloadImpl(blob, `${stem}.qmd`)
    },

    async buildZipBytes(documentText) {
      const [state, resolvedBaseFiles, handout] = await Promise.all([
        ensureLibraryState(),
        loadBaseAssetFiles(),
        loadHandout(),
      ])
      return buildStandaloneZipBytes({
        stem,
        documentText,
        libraryRows: state.snapshot(),
        baseFiles: resolvedBaseFiles,
        handout,
      })
    },

    async downloadZip(documentText) {
      const zipBytes = await this.buildZipBytes(documentText)
      const blob = new Blob([zipBytes], { type: 'application/zip' })
      downloadImpl(blob, `${stem}.zip`)
    },
  }
}
