// Pure Service Worker routing and caching policy shared between the generated
// `sw.js` and Node unit tests. Zero external dependencies so it can be embedded
// verbatim in the emitted Service Worker bundle.

export const SW_BYPASS_PARAM = '_tlda_sw_bypass'
export const SW_BYPASS_HEADER = 'x-tlda-sw-bypass'

const BYPASS_PATH_PREFIXES = [
  '/api/',
  '/ws/',
  '/sync/',
  '/source-sync/',
  '/voice/',
  '/auth/',
  '/uploads/',
  '/git/',
  '/classroom/assignments/',
]

const BYPASS_EXACT_PATHS = new Set([
  '/api',
  '/ws',
  '/sync',
  '/source-sync',
  '/voice',
  '/health',
  '/sw.js',
])

const STATIC_SHELL_EXTENSIONS = /\.(?:js|mjs|css|svg|png|ico|woff2?|webmanifest)$/i

/**
 * Strip the service worker registration scope pathname prefix so relative
 * deployments (e.g. subpath bases) evaluate paths cleanly against app roots.
 */
export function normalizeScopedPath(pathname, scopePathname = '/') {
  const path = String(pathname || '/')
  const scope = String(scopePathname || '/')
  const normalizedScope = scope.endsWith('/') ? scope : `${scope}/`
  if (normalizedScope !== '/' && path.startsWith(normalizedScope)) {
    return `/${path.slice(normalizedScope.length)}`
  }
  return path
}

/**
 * True when a request MUST bypass the Service Worker completely and go straight
 * to the network (never intercepted, never served from cache, never stored).
 */
export function isSwBypassedUrl(url, { scopePathname = '/', headers = null } = {}) {
  const parsed = typeof url === 'string' ? new URL(url) : url
  if (parsed.searchParams.has(SW_BYPASS_PARAM)) return true
  if (headers && typeof headers.get === 'function' && headers.get(SW_BYPASS_HEADER)) return true

  const relPath = normalizeScopedPath(parsed.pathname, scopePathname)
  if (BYPASS_EXACT_PATHS.has(relPath)) return true
  if (BYPASS_PATH_PREFIXES.some(prefix => relPath.startsWith(prefix))) return true

  // Document bytes under `/docs/<project>/...` are dynamic content, NOT SPA
  // shell assets. Only `/docs/<project>/app/...` HTML navigation routes open
  // the SPA shell.
  if (relPath.startsWith('/docs/')) {
    const isAppDocRoute = /^\/docs\/[^/]+\/app(?:\/|$)/.test(relPath)
    if (!isAppDocRoute) return true
  }

  return false
}

/**
 * Classify how the Service Worker should handle a fetch event.
 *
 * Returns:
 * - `'bypass'`: do not call `event.respondWith`; let the browser hit the network directly.
 * - `'navigate-shell'`: network-first navigation with cached SPA shell fallback.
 * - `'cache-first-asset'`: cache-first for built SPA shell assets (`/assets/*`, icons, manifest).
 */
export function classifySwRequest(request, { origin, scopePathname = '/' }) {
  if (!request) return 'bypass'
  const method = String(request.method || 'GET').toUpperCase()
  if (method !== 'GET') return 'bypass'

  let parsed
  try {
    parsed = new URL(request.url)
  } catch {
    return 'bypass'
  }
  if (parsed.origin !== origin) return 'bypass'
  if (isSwBypassedUrl(parsed, { scopePathname, headers: request.headers })) return 'bypass'

  const relPath = normalizeScopedPath(parsed.pathname, scopePathname)
  if (request.mode === 'navigate') {
    if (relPath.startsWith('/assets/') || relPath.toLowerCase().endsWith('.json')) return 'bypass'
    return 'navigate-shell'
  }

  if (relPath.startsWith('/assets/') && !relPath.endsWith('.map')) {
    return 'cache-first-asset'
  }
  if (!relPath.startsWith('/docs/') && STATIC_SHELL_EXTENSIONS.test(relPath)) {
    return 'cache-first-asset'
  }
  return 'bypass'
}

/**
 * Only cache clean 200 basic HTML responses as the reusable navigation shell.
 */
export function shouldCacheNavigationResponse(response) {
  if (!response || !response.ok || response.status !== 200) return false
  if (response.type && response.type !== 'basic' && response.type !== 'default') return false
  const contentType = response.headers?.get?.('content-type') || ''
  return contentType.toLowerCase().includes('text/html')
}

export function computeSwUrl(baseUrl) {
  const base = baseUrl || '/'
  if (base === './' || base === '.') return './sw.js'
  return `${base.endsWith('/') ? base : `${base}/`}sw.js`
}

/**
 * Decide whether a built bundle asset should be precached by the offline shell
 * Service Worker. Excludes sourcemaps, giant PDF.js data tables, and standalone
 * classroom-only notebooks so precaching stays minimal and fast.
 */
export function isPrecacheAssetPath(fileName) {
  const clean = String(fileName || '').replace(/^\/+/, '')
  if (!clean) return false
  if (clean.endsWith('.map') || clean.endsWith('.gz')) return false
  if (clean.startsWith('assets/pdfjs/')) return false
  if (clean === 'classroom-notebook.js' || clean === 'classroom.html') return false
  if (clean.startsWith('assets/') && /\.(?:js|mjs|css|woff2?)$/i.test(clean)) return true
  if (clean === 'tlda-mark.svg' || clean === 'manifest.webmanifest' || clean === 'icon-192.png' || clean === 'icon-512.png') {
    return true
  }
  return false
}
