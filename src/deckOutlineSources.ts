// Reading deck sources for the outline view: the live deck, one of its
// versions, or another deck, as the outline's `from=` / `rev=` lines name them.
import { STORE_HTTP } from './activeConfig'
import { appendToken } from './authToken'
import { declaredRootPaths, firstDeclaredRootPath } from './projectRoots'
import { isLibraryCandidateFile } from '../shared/library-link.mjs'

const apiPath = (project: string, path: string) =>
  `${STORE_HTTP.replace(/\/$/, '')}/api/projects/${encodeURIComponent(project)}${path}`

export interface DeckSourceSnapshot {
  source: string
  /** The accepted source revision (40-hex) for a live or revision read; the build hash for a recorded build. */
  revision: string
}

/**
 * Read a deck's source: live when `revision` is empty, at a recorded build
 * when it is `build-<hash>`, otherwise at that source revision.
 */
export async function fetchDeckSource(
  project: string,
  file: string,
  revision?: string | null,
  signal?: AbortSignal,
): Promise<DeckSourceSnapshot> {
  if (revision && revision.startsWith('build-')) {
    const hash = revision.slice('build-'.length)
    const res = await fetch(
      appendToken(apiPath(project, `/history/shadow/source?version=${encodeURIComponent(hash)}&file=${encodeURIComponent(file)}`)),
      { signal },
    )
    if (!res.ok) throw new Error(`${project} ${file} at build ${hash.slice(0, 7)}: HTTP ${res.status}`)
    const data = await res.json()
    return { source: String(data?.content ?? ''), revision: String(data?.version || hash) }
  }
  const query = revision ? `?revision=${encodeURIComponent(revision)}` : ''
  const res = await fetch(appendToken(apiPath(project, `/source/${encodeURIComponent(file)}${query}`)), { signal })
  if (!res.ok) throw new Error(`${project} ${file}${revision ? ` at ${revision.slice(0, 7)}` : ''}: HTTP ${res.status}`)
  const header = res.headers.get('X-TLDA-Source-Revision') || revision || ''
  return { source: await res.text(), revision: header }
}

export interface DeckProjectSummary {
  name: string
  title: string
  /** The deck's own root: its first declared .qmd. */
  deckFile: string
}

/** The projects whose main document is a Quarto deck. */
export async function listDeckProjects(signal?: AbortSignal): Promise<DeckProjectSummary[]> {
  const res = await fetch(appendToken(`${STORE_HTTP.replace(/\/$/, '')}/api/projects?include=documents`), { signal })
  if (!res.ok) throw new Error(`Projects: HTTP ${res.status}`)
  const data = await res.json()
  const projects: Array<Record<string, unknown>> = Array.isArray(data?.projects) ? data.projects : []
  return projects
    .map(p => ({ p, deck: firstDeclaredRootPath(p, path => /\.qmd$/i.test(path)) }))
    .filter(({ p, deck }) => {
      if (!deck || p.archived === true) return false
      // A deck root is one whose last build made slides; a root under `decks/` is
      // one before it has built.
      const documents = Array.isArray(p.documents) ? p.documents as Array<{ root?: unknown, document?: unknown }> : []
      return documents.some(d => d.root === deck && d.document === 'slides') || /(^|\/)decks\//.test(deck)
    })
    .map(({ p, deck }) => ({ name: String(p.name), title: String(p.title || p.name), deckFile: deck as string }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

export interface LibraryProjectSummary {
  name: string
  title: string
  kind: 'slides' | 'doc'
  /** First declared `.qmd` deck root for slide decks, or first declared root for docs. */
  deckFile: string
}

/** Non-archived projects whose declared roots include `.qmd`, `.tex`, `.md`, or `.markdown`. */
export async function listLibraryProjects(signal?: AbortSignal): Promise<LibraryProjectSummary[]> {
  const res = await fetch(appendToken(`${STORE_HTTP.replace(/\/$/, '')}/api/projects?include=documents`), { signal })
  if (!res.ok) throw new Error(`Projects: HTTP ${res.status}`)
  const data = await res.json()
  const projects: Array<Record<string, unknown>> = Array.isArray(data?.projects) ? data.projects : []
  return projects
    .filter(p => p.archived !== true)
    .map(p => {
      const roots = declaredRootPaths(p)
      const qmd = firstDeclaredRootPath(p, path => /\.qmd$/i.test(path))
      const documents = Array.isArray(p.documents) ? p.documents as Array<{ root?: unknown, document?: unknown }> : []
      const isDeck = Boolean(qmd && (documents.some(d => d.root === qmd && d.document === 'slides') || /(^|\/)decks\//.test(qmd)))
      const preferred = (isDeck ? qmd : null) || roots.find(path => /\.(?:tex|qmd|md|markdown)$/i.test(path)) || ''
      if (!preferred) return null
      return {
        name: String(p.name),
        title: String(p.title || p.name),
        kind: isDeck ? 'slides' as const : 'doc' as const,
        deckFile: preferred,
      }
    })
    .filter((entry): entry is LibraryProjectSummary => entry !== null)
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** List `.md`, `.markdown`, and `.qmd` files in a project (union of accepted revision + checkout, including `scratch/`). */
export async function listProjectLibraryFiles(project: string, signal?: AbortSignal): Promise<string[]> {
  const names = new Set<string>()
  const addList = (list: unknown) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      const raw = typeof item === 'string' ? item : (item as { path?: unknown } | null)?.path
      const clean = String(raw || '').replace(/^\.\//, '')
      if (isLibraryCandidateFile(clean)) names.add(clean)
    }
  }
  const [acceptedRes, diskRes] = await Promise.allSettled([
    fetch(appendToken(apiPath(project, '/source-files')), { signal }),
    fetch(appendToken(apiPath(project, '/files')), { signal }),
  ])
  if (acceptedRes.status === 'fulfilled' && acceptedRes.value.ok) {
    const data = await acceptedRes.value.json().catch(() => null)
    addList(data?.files)
  }
  if (diskRes.status === 'fulfilled' && diskRes.value.ok) {
    const data = await diskRes.value.json().catch(() => null)
    addList(data?.files)
  }
  return [...names].sort((a, b) => a.localeCompare(b))
}

/** Resolve a relative image/SVG path inside a library Markdown/Quarto file to a token-bearing URL. */
export function resolveLibraryAssetUrl(
  rawSrc: string,
  ctx: { project?: string; file?: string; revision?: string | null },
): string | null {
  const src = String(rawSrc || '').trim()
  if (!src) return null
  if (/^(?:javascript|vbscript|data\s*:\s*text\/html):/i.test(src)) return null
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp|svg\+xml);/i.test(src)) return src
  if (/^https?:\/\//i.test(src)) return src
  if (src.startsWith('/api/') || src.startsWith('/docs/')) return appendToken(src)
  if (!ctx.project) return null
  const baseParts = String(ctx.file || '').replace(/^\.\//, '').split('/').slice(0, -1)
  const relParts = src.split(/[?#]/)[0].replace(/^\.\//, '').split('/')
  const combined = src.startsWith('/') ? [] : [...baseParts]
  for (const part of relParts) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (!combined.length) return null
      combined.pop()
    } else {
      combined.push(part)
    }
  }
  if (!combined.length) return null
  const resolved = combined.join('/')
  const rev = ctx.revision && !ctx.revision.startsWith('build-') ? `?revision=${encodeURIComponent(ctx.revision)}` : ''
  return appendToken(apiPath(ctx.project, `/source/${encodeURIComponent(resolved)}${rev}`))
}

export interface LibrarySearchHit {
  project: string
  file: string
  line: number
  title: string
  snippet: string
  score: number
}

/** Query the server's existing doc-history.db index for cross-file/cross-project Library matches. */
export async function searchLibraryIndex(
  project: string,
  query: string,
  scope: 'project' | 'all' = 'all',
  signal?: AbortSignal,
): Promise<LibrarySearchHit[]> {
  const q = query.trim()
  if (!project || q.length < 2) return []
  const params = new URLSearchParams({ q, scope, limit: '16' })
  const res = await fetch(appendToken(apiPath(project, `/library-search?${params.toString()}`)), { signal })
  if (!res.ok) return []
  const data = await res.json().catch(() => null)
  return Array.isArray(data?.results) ? data.results : []
}

async function fetchProjectDeckFile(project: string, signal?: AbortSignal): Promise<string> {
  const res = await fetch(appendToken(apiPath(project, '')), { signal })
  if (!res.ok) throw new Error(`${project}: HTTP ${res.status}`)
  const data = await res.json()
  const deck = firstDeclaredRootPath(data, path => /\.qmd$/i.test(path)) || firstDeclaredRootPath(data)
  if (!deck) throw new Error(`${project} declares no document root (documentRoots ${JSON.stringify(data?.documentRoots ?? null)})`)
  return deck
}

/** Where an outline provenance key (`proj@rev`, `proj`, `@rev`) points. */
export function parseOutlineSourceKey(key: string, here: { project: string }) {
  const at = key.indexOf('@')
  const project = at === 0 ? here.project : at > 0 ? key.slice(0, at) : key
  const revision = at >= 0 ? key.slice(at + 1) : null
  return { project, revision }
}

/** Fetch the source an outline provenance key names. */
export async function fetchOutlineSourceKey(
  key: string,
  here: { project: string; sourceFile: string },
  signal?: AbortSignal,
): Promise<string> {
  const { project, revision } = parseOutlineSourceKey(key, here)
  const file = project === here.project ? here.sourceFile : await fetchProjectDeckFile(project, signal)
  return (await fetchDeckSource(project, file, revision, signal)).source
}

export function deckSourceCommitUrl(project: string) {
  return apiPath(project, '/source-room/files')
}

/** The rendered page a deck source builds to, for previews. */
export function deckPagePath(sourceFile: string) {
  return sourceFile.replace(/\.(?:qmd|Rmd|md|ipynb)$/i, '.html')
}

/** A preview link to one slide of a deck: live, or as of a recorded build. */
export function deckSlideHref(project: string, sourceFile: string, slideId: string, revision?: string | null) {
  const page = deckPagePath(sourceFile).split('/').map(encodeURIComponent).join('/')
  if (revision && revision.startsWith('build-')) {
    const hash7 = revision.slice('build-'.length).slice(0, 7)
    return `/docs/${encodeURIComponent(project)}/history/shadow-${encodeURIComponent(hash7)}/quarto/${page}#${slideId}`
  }
  return `/docs/${encodeURIComponent(project)}/${page}#${slideId}`
}
