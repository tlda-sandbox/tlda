import {
  buildStandaloneZipBytes,
  createStandaloneLibraryState,
  decodeEmbeddedQmdText,
  isNotebookResource,
  isStandaloneMountableAsset,
  readStandaloneHandout,
  resolveStandaloneStorageKey,
  safeDownloadStem,
  safeQmdFilename,
  synthesizeStandaloneQmd,
} from '../core/standalone-notebook.mjs'
import { extractClassroomPreambleSetup, prepareClassroomQmdDraft } from '../core/qmd-chunks.mjs'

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

  async function deleteKey(storeName, key) {
    const storageKey = `${STANDALONE_DB_NAME}:${storeName}:${key}`
    memory.delete(storageKey)
    const db = dbPromise ? await dbPromise : null
    if (db) {
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, 'readwrite')
          tx.objectStore(storeName).delete(key)
          tx.oncomplete = () => resolve()
          tx.onabort = () => reject(tx.error || new Error('Local browser storage closed.'))
          tx.onerror = () => reject(tx.error || new Error('Local browser storage failed.'))
        })
      } catch {
        /* fall through to localStorage cleanup */
      }
    }
    if (lsImpl && typeof lsImpl.removeItem === 'function') {
      try { lsImpl.removeItem(storageKey) } catch { /* private browsing or disabled localStorage */ }
    }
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
    deleteDraft: key => deleteKey(DRAFT_STORE, key),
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

function readEmbeddedSourceElement() {
  if (typeof document === 'undefined') return null
  return document.querySelector('script[type="application/x-quarto-qmd"][data-tlda-notebook-source]')
    || document.querySelector('script[type="application/x-quarto-qmd"][data-hw-notebook-source]')
}

function readEmbeddedAssetPaths() {
  if (typeof document === 'undefined') return []
  const el = document.querySelector('script[type="application/json"][data-tlda-notebook-assets]')
    || document.querySelector('script[type="application/json"][data-hw-notebook-assets]')
  if (!el?.textContent?.trim()) return []
  try {
    const parsed = JSON.parse(el.textContent)
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string' && item.trim()) : []
  } catch {
    return []
  }
}

function readEmbeddedSavedOutputs() {
  if (typeof document === 'undefined') return {}
  const el = document.querySelector('script[type="application/json"][data-tlda-notebook-saved-outputs]')
  if (!el?.textContent?.trim()) return {}
  try {
    const parsed = JSON.parse(el.textContent)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Built-in local storage adapter for standalone Quarto HTML / GitHub Pages
 * with zero backend required. Persists draft QMD and media/crops in IndexedDB
 * scoped by normalized page pathname (zero fork collision across `<user>.github.io`),
 * and exports `.qmd` and `.zip` bundles preserving the original source filename.
 */
export function createLocalStandaloneAdapter({
  notebookId = '',
  qmdUrl = '',
  qmdFilename = '',
  initialQmd = '',
  handoutUrl = '',
  repository = undefined,
  rContext = '',
  documentTitle = '',
  editableScope = 'document',
  questions = [],
  assetPaths = null,
  savedOutputs = null,
  baseFiles = null,
  locationHref = undefined,
  locationPathname = undefined,
  indexedDbFactory = undefined,
  localStorageImpl = undefined,
  fetchImpl = undefined,
  downloadImpl = triggerBrowserDownload,
  onLibraryStored = () => {},
  takenPath = () => false,
} = {}) {
  const href = locationHref !== undefined ? locationHref : (typeof location !== 'undefined' ? location.href || '' : '')
  const pathname = locationPathname !== undefined ? locationPathname : (typeof location !== 'undefined' ? location.pathname || '' : '')
  const key = resolveStandaloneStorageKey({ pathname, href, notebookId })

  const embeddedSourceEl = readEmbeddedSourceElement()
  const declaredFilename = qmdFilename
    || embeddedSourceEl?.getAttribute('data-tlda-notebook-filename')
    || (qmdUrl ? qmdUrl.split(/[?#]/, 1)[0].split('/').pop() : '')
    || ''
  const pathLeaf = pathname.replace(/\/+$/, '').split('/').pop() || ''
  const defaultStem = safeDownloadStem(
    declaredFilename || notebookId || pathLeaf || documentTitle || 'notebook-draft',
    'notebook-draft',
  )
  const resolvedQmdFilename = safeQmdFilename(declaredFilename || `${defaultStem}.qmd`, defaultStem)
  const zipStem = safeDownloadStem(
    notebookId || (pathLeaf && !/^index\.html?$/i.test(pathLeaf) ? pathLeaf : '') || documentTitle || defaultStem,
    'notebook-draft',
  )

  const backing = openStandaloneStore({ indexedDbFactory, localStorageImpl })
  const fetchFn = fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null)
  let libraryState = null
  let libraryLoaded = null
  let cachedBaseFiles = null
  let cachedHandout = null
  const listed = Array.isArray(assetPaths) ? assetPaths : readEmbeddedAssetPaths()
  const embeddedSaved = savedOutputs && typeof savedOutputs === 'object' ? savedOutputs : readEmbeddedSavedOutputs()
  const isAnswersOnly = editableScope === 'answers-only'

  async function loadHandout() {
    if (!handoutUrl) return []
    if (!cachedHandout) {
      const url = new URL(handoutUrl, href || location.href)
      if (typeof location !== 'undefined' && url.origin !== location.origin) {
        throw new Error(`The handout is on a different origin (${url.origin}).`)
      }
      const res = await fetchFn(url.href, { credentials: 'same-origin', redirect: 'error' })
      if (!res.ok) throw new Error(`Could not load ${handoutUrl} (HTTP ${res.status}).`)
      const files = readStandaloneHandout(new Uint8Array(await res.arrayBuffer()), defaultStem)
      if (!files.length) throw new Error(`${handoutUrl} has no files under ${defaultStem}/.`)
      cachedHandout = files
    }
    return cachedHandout
  }

  async function ensureLibraryState() {
    if (libraryState) return libraryState
    if (!libraryLoaded) {
      libraryLoaded = backing.getLibrary(key).then(saved => {
        const rows = saved?.value
        libraryState = createStandaloneLibraryState(Array.isArray(rows) ? rows : [], { taken: takenPath })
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
      throw new Error('Cannot bundle notebook assets: fetch is unavailable in this environment.')
    }
    const baseHref = href || (typeof location !== 'undefined' && location.href ? location.href : undefined)
    for (const relPath of listed) {
      const targetUrl = baseHref ? new URL(relPath, baseHref).href : relPath
      const res = await fetchFn(targetUrl, { credentials: 'same-origin' })
      if (!res.ok) {
        throw new Error(`Could not bundle notebook asset ${relPath} (HTTP ${res.status}).`)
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
    if (typeof initialQmd === 'string' && initialQmd.trim()) {
      return isAnswersOnly ? prepareClassroomQmdDraft(initialQmd) : initialQmd
    }
    const embedded = readEmbeddedSourceElement()
    if (embedded?.textContent?.trim()) {
      const decoded = decodeEmbeddedQmdText(embedded.textContent)
      return isAnswersOnly ? prepareClassroomQmdDraft(decoded) : decoded
    }
    if (qmdUrl && fetchFn) {
      try {
        const res = await fetchFn(qmdUrl, { credentials: 'same-origin' })
        if (res.ok) {
          const text = await res.text()
          return isAnswersOnly ? prepareClassroomQmdDraft(text) : text
        }
      } catch {
        // Fall through when sibling QMD is unreachable.
      }
    }
    if (isAnswersOnly) {
      const specs = questions.map(({ id, question, template }) => ({
        id,
        ...extractStarterFromAnswerDom(question, template),
      }))
      return prepareClassroomQmdDraft(synthesizeStandaloneQmd({
        title: documentTitle || (typeof document !== 'undefined' ? document.title : '') || defaultStem,
        questions: specs,
      }))
    }
    const safeTitle = String(documentTitle || (typeof document !== 'undefined' ? document.title : '') || 'Notebook')
      .replace(/["\r\n]+/g, ' ').trim() || 'Notebook'
    return `---\ntitle: "${safeTitle}"\nformat: tlda-notebook-html\n---\n\n`
  }

  return {
    name: 'local-standalone',
    repository,
    storageKey: key,
    qmdFilename: resolvedQmdFilename,
    cacheKey: `standalone:${key}`,
    capabilities: {
      tableLibrary: true,
      libraryRemoval: true,
      pollIntervalMs: 0,
    },
    linkPrefixes: [],

    async openDraft(updateStatus, { prepare = doc => doc } = {}) {
      const [storedResult, initialRaw] = await Promise.all([
        backing.getDraft(key).catch(() => ({ value: null, source: 'none' })),
        resolveInitialQmd(),
      ])
      const stored = storedResult?.value
      const context = rContext.trim() ? JSON.parse(rContext) : {}
      const mountableResources = isAnswersOnly
        ? listed.filter(isNotebookResource)
        : listed.filter(isStandaloneMountableAsset)
      const metadata = {
        qmdFile: resolvedQmdFilename,
        setupChunks: [...(context.chunks || []), ...extractClassroomPreambleSetup(initialRaw)],
        sharedImage: context.sharedImage,
        resources: mountableResources,
        savedOutputs: embeddedSaved,
        handoutData: async () => (await loadHandout()).filter(file => file.path.startsWith('data/') && isNotebookResource(file.path)),
      }
      const publishedDoc = prepare(initialRaw)
      const restoredFromStorage = typeof stored?.document === 'string' && stored.document.trim().length > 0
      let currentDoc = prepare(restoredFromStorage ? stored.document : initialRaw)
      const hasLocalEdits = restoredFromStorage && currentDoc !== publishedDoc
      let timer = null
      let writes = Promise.resolve()

      async function save() {
        clearTimeout(timer)
        const snapshot = currentDoc
        updateStatus('Saving locally…')
        const write = writes.then(() => backing.putDraft(key, { document: snapshot, updatedAt: new Date().toISOString() }))
        writes = write.catch(() => {})
        try {
          const outcome = await write
          if (outcome?.persisted === 'memory') {
            updateStatus(UNSAVED_TAB_ONLY_MESSAGE, true)
          } else {
            updateStatus('Saved in this browser')
          }
        } catch (error) {
          updateStatus(`Could not save locally: ${error?.message || error}`, true)
        }
      }

      if (hasLocalEdits) {
        updateStatus('Restored local draft from this browser')
      } else if (restoredFromStorage) {
        updateStatus('Saved in this browser')
      } else if (isAnswersOnly) {
        updateStatus('Checking browser storage…')
        const seedOutcome = await backing.putDraft(key, { document: currentDoc, updatedAt: new Date().toISOString() })
          .catch(error => ({ persisted: 'memory', error }))
        if (seedOutcome?.persisted === 'memory') {
          updateStatus(UNSAVED_TAB_ONLY_MESSAGE, true)
        } else {
          updateStatus('Saved in this browser')
        }
      } else {
        updateStatus('Your edits save in this browser')
      }

      return {
        get document() { return currentDoc },
        get publishedDocument() { return publishedDoc },
        get hasLocalEdits() { return currentDoc !== publishedDoc },
        restoredFromStorage: hasLocalEdits,
        metadata,
        update(nextDocument) {
          currentDoc = nextDocument
          updateStatus('Saving locally…')
          clearTimeout(timer)
          timer = setTimeout(() => { void save() }, 250)
        },
        async reset() {
          clearTimeout(timer)
          currentDoc = publishedDoc
          await backing.deleteDraft(key)
          updateStatus('Reset to published notebook')
          return currentDoc
        },
        save,
      }
    },

    /** Pictures that came with a text somebody put in, by their names in it, kept as the text is. */
    storedPictures: async () => (await backing.getDraft(`${key}#pictures`)).value || {},
    storePictures: async pictures => onLibraryStored(await backing.putDraft(`${key}#pictures`, pictures)),

    async listLibrary() {
      const state = await ensureLibraryState()
      return state.listAll()
    },

    async addMedia(questionId, payload) {
      const state = await ensureLibraryState()
      const formatted = state.add(questionId, payload)
      onLibraryStored(await backing.putLibrary(key, state.snapshot()))
      return formatted
    },

    async removeMedia(questionId, kind, id, { source = '' } = {}) {
      const state = await ensureLibraryState()
      const formatted = state.remove(questionId, kind, id, { source })
      onLibraryStored(await backing.putLibrary(key, state.snapshot()))
      return formatted
    },

    getTransferInfo() {
      return null
    },

    downloadQmd(documentText) {
      const blob = new Blob([String(documentText || '')], { type: 'text/markdown;charset=utf-8' })
      downloadImpl(blob, resolvedQmdFilename)
    },

    async buildZipBytes(documentText) {
      const [state, resolvedBaseFiles, handout] = await Promise.all([
        ensureLibraryState(),
        loadBaseAssetFiles(),
        loadHandout(),
      ])
      return buildStandaloneZipBytes({
        stem: zipStem,
        qmdFilename: resolvedQmdFilename,
        documentText,
        libraryRows: state.snapshot(),
        baseFiles: resolvedBaseFiles,
        handout,
        excludeSolutions: isAnswersOnly,
      })
    },

    async downloadZip(documentText) {
      const zipBytes = await this.buildZipBytes(documentText)
      const blob = new Blob([zipBytes], { type: 'application/zip' })
      downloadImpl(blob, `${zipStem}.zip`)
    },
  }
}
