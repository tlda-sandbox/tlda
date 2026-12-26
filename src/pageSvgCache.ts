import type { Editor, TLShapeId } from 'tldraw'
import type { SvgDocument } from './svgDocumentLoader'
import { getPageRenderHash, getPageUrl, getSvgText } from './stores'

const SVG_PAGE_CACHE = 'tlda-svg-pages'

type SvgPageRequest = {
  controller: AbortController
  promise: Promise<string | null>
  readers: number
}

const inflight = new Map<string, SvgPageRequest>()

type FetchCachedSvgPageOptions = RequestInit & { cold?: boolean; buildReadyAt?: number }

function withColdMarker(rawUrl: string): string {
  try {
    const url = new URL(rawUrl, window.location.origin)
    url.searchParams.set('_tldaCold', '1')
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    const [baseAndSearch, hash = ''] = rawUrl.split('#')
    const [base, search = ''] = baseAndSearch.split('?')
    const params = new URLSearchParams(search)
    params.set('_tldaCold', '1')
    return `${base}?${params.toString()}${hash ? `#${hash}` : ''}`
  }
}

export function versionedSvgPageUrl(rawUrl: string, buildHash?: string | null, buildReadyAt?: number): string {
  if (!buildHash || buildHash === 'unknown') return rawUrl
  try {
    const url = new URL(rawUrl, window.location.origin)
    url.searchParams.set('v', buildHash)
    if (buildReadyAt) url.searchParams.set('build', String(buildReadyAt))
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    const [baseAndSearch, hash = ''] = rawUrl.split('#')
    const [base, search = ''] = baseAndSearch.split('?')
    const params = new URLSearchParams(search)
    params.set('v', buildHash)
    if (buildReadyAt) params.set('build', String(buildReadyAt))
    return `${base}?${params.toString()}${hash ? `#${hash}` : ''}`
  }
}

export async function fetchCachedSvgPage(
  rawUrl: string,
  buildHash?: string | null,
  init?: FetchCachedSvgPageOptions,
): Promise<string | null> {
  // No version, no cache. `versionedSvgPageUrl` returns the URL unchanged when the
  // build hash is missing or 'unknown', so caching under that key stores a page
  // nothing can ever invalidate: the stamp moves, the key does not, and the tab
  // serves its own stale copy forever. Pages were then stale even though the stamp
  // was current. A page fetched before the version is known is fetched live every
  // time.
  const versioned = Boolean(buildHash) && buildHash !== 'unknown'
  const url = versionedSvgPageUrl(rawUrl, buildHash, init?.buildReadyAt)
  const signal = init?.signal
  signal?.throwIfAborted()
  const cached = versioned ? await readCachedSvgPage(url) : null
  signal?.throwIfAborted()
  if (cached !== null) return cached

  const hotKey = `${init?.method || 'GET'} hot ${url}`
  const coldKey = `${init?.method || 'GET'} cold ${url}`
  const key = init?.cold ? coldKey : hotKey
  let request = inflight.get(hotKey)
  if (!request || request.controller.signal.aborted) request = inflight.get(key)
  if (!request || request.controller.signal.aborted) {
    const { cold: _cold, buildReadyAt: _buildReadyAt, ...fetchInit } = init || {}
    const fetchUrl = init?.cold ? withColdMarker(url) : url
    const controller = new AbortController()
    const promise = fetch(fetchUrl, { ...fetchInit, signal: controller.signal })
      .then((response) => {
        if (!response.ok) return null
        if (versioned && 'caches' in window) void writeCachedSvgPage(url, response.clone())
        return response.text()
      })
      .catch((error) => {
        if ((error as Error)?.name === 'AbortError') throw error
        return null
      })
      .finally(() => {
        if (inflight.get(key)?.controller === controller) inflight.delete(key)
      })
    request = { controller, promise, readers: 0 }
    inflight.set(key, request)
  }

  // Several views can be reading the same page. Only the last departure
  // can cancel the shared transfer.
  const active = request
  active.readers++
  const abort = () => {
    if (--active.readers === 0) active.controller.abort()
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const text = await active.promise
    signal?.throwIfAborted()
    return text
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

/** Which build of the paper the document is at now. */
export function currentPaperBuild(editor: Editor): { hash: string | null; readyAt?: number } {
  const sentinel = editor.store.get('shape:doc-version--sentinel' as TLShapeId) as { props?: { commitHash?: string; buildReadyAt?: number } } | undefined
  const hash = sentinel?.props?.commitHash
  return { hash: hash && hash !== 'unknown' ? String(hash).slice(0, 7) : null, readyAt: sentinel?.props?.buildReadyAt }
}

/** A page as the current build drew it. One that is off screen may not have been loaded, or may still be an older build's. */
export async function readPaperPageSvg(editor: Editor, paper: SvgDocument, index: number): Promise<string | null> {
  const page = paper.pages[index]
  const { hash, readyAt } = currentPaperBuild(editor)
  const shown = getSvgText(page.shapeId)
  if (shown !== undefined && (!hash || getPageRenderHash(page.shapeId) === hash)) return shown
  const url = getPageUrl(index) || `${page.targetBasePath || paper.basePath || `${import.meta.env.BASE_URL || '/'}docs/${paper.name}/`}page-${page.pageInTarget || index + 1}.svg`
  return fetchCachedSvgPage(url, hash, { cold: true, buildReadyAt: readyAt })
}

async function readCachedSvgPage(url: string): Promise<string | null> {
  if (!('caches' in window)) return null
  try {
    const cache = await caches.open(SVG_PAGE_CACHE)
    const response = await cache.match(url)
    return response ? await response.text() : null
  } catch {
    return null
  }
}

async function writeCachedSvgPage(url: string, response: Response): Promise<void> {
  try {
    const cache = await caches.open(SVG_PAGE_CACHE)
    await cache.put(url, response)
  } catch {
    // The fetched SVG is still usable; Cache API failures only reduce reuse.
  }
}
