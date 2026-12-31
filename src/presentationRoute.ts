export interface PresentationRoute {
  mode: 'app' | 'static'
  project: string
  location: string
  prefix: 'root' | 'docs' | 'files'
  basePath?: string
}

/**
 * One route object per pathname, by reference.
 *
 * SvgDocumentEditor calls presentationRoute(window.location.pathname) on every
 * render and feeds it into the presentationDocument useMemo deps. When each
 * call returned a fresh object the memo recomputed on every render, the
 * SlidesNavigator `document` prop changed identity on every render, and its
 * mount effect re-ran — resetting the deck to slide 1 on any ambient parent
 * re-render (story-2 nondeterministic counter resets, Sep 24). Callers only
 * read fields, so sharing the reference is safe; pathnames per session are
 * few, so the cache stays small.
 */
const routeCache = new Map<string, PresentationRoute | null>()

export function presentationRoute(pathname: string, search = ''): PresentationRoute | null {
  const params = new URLSearchParams(search)
  const location = pathname.endsWith('/app.html') ? params.get('location') || '' : ''
  const privateProject = pathname.endsWith('/app.html') ? params.get('privateProject') || '' : ''
  const key = `${pathname}\0${location}\0${privateProject}`
  if (routeCache.has(key)) return routeCache.get(key) ?? null
  const route = location
    ? { mode: 'app' as const, project: privateProject, location, prefix: 'files' as const, basePath: pathname.slice(0, -'app.html'.length) }
    : parsePresentationRoute(pathname)
  routeCache.set(key, route)
  return route
}

function parsePresentationRoute(pathname: string): PresentationRoute | null {
  const docsMatch = pathname.match(/^\/docs\/([^/]+)\/(app|static)(?:\/(.*))?$/)
  const rootMatch = pathname.match(/^\/(app|static)\/(.+)$/)
  const match = docsMatch || rootMatch
  if (!match) return null
  try {
    const docs = !!docsMatch
    return {
      mode: match[docs ? 2 : 1] as PresentationRoute['mode'],
      project: docs ? decodeURIComponent(match[1]) : '',
      location: (match[docs ? 3 : 2] || '').split('/').map(decodeURIComponent).join('/'),
      prefix: docs ? 'docs' : 'root',
    }
  } catch {
    return null
  }
}

export function presentationPath(mode: PresentationRoute['mode'], project: string, location = '', prefix: PresentationRoute['prefix'] = 'root', basePath = '/'): string {
  if (prefix === 'files') {
    return mode === 'app'
      ? `${basePath}app.html?location=${encodeURIComponent(location)}`
      : `${basePath}${location.split('/').map(encodeURIComponent).join('/')}`
  }
  const parts = prefix === 'docs'
    ? ['docs', project, mode, ...location.split('/').filter(Boolean)]
    : [mode, ...location.split('/').filter(Boolean)]
  return `/${parts.map(encodeURIComponent).join('/')}`
}

/**
 * Keep the classroom marker across a mode switch.
 *
 * The switch changes how a page is presented, not which course it belongs
 * to, so a reader arriving with `?course=` keeps it; without one the path is
 * unchanged. Course only — never a classroom token, which is a capability
 * and must not ride a link (see deviceTransferUrl's note on the same rule).
 */
export function presentationPathWithCourse(path: string, search: string): string {
  const course = new URLSearchParams(search).get('course')
  if (!course) return path
  const url = new URL(path, 'https://tlda.invalid')
  url.searchParams.set('course', course)
  return `${url.pathname}${url.search.replace(/\+/g, '%20')}${url.hash}`
}

function presentationLocationMatchesRenderedPage(routeOrLocation: PresentationRoute | string, pageUrl: string): boolean {
  if (typeof routeOrLocation === 'string') {
    return new URL(pageUrl, 'http://tlda.local').pathname.endsWith(`/app/${routeOrLocation}`)
  }
  if (routeOrLocation.prefix === 'files') {
    const path = routeOrLocation.location.split('/').map(encodeURIComponent).join('/')
    if (routeOrLocation.project) return new URL(pageUrl, 'https://tlda.invalid').pathname === `/docs/${encodeURIComponent(routeOrLocation.project)}/${path}`
    return new URL(pageUrl, 'https://tlda.invalid').pathname === `${routeOrLocation.basePath}${path}`
  }
  const legacyLocation = routeOrLocation.location.replace(/^book\//, '')
  const pathname = new URL(pageUrl, 'http://tlda.local').pathname
  return pathname === presentationPath('app', routeOrLocation.project, routeOrLocation.location, routeOrLocation.prefix)
    || (routeOrLocation.prefix === 'docs' && pathname ===
      `/docs/${encodeURIComponent(routeOrLocation.project)}/${routeOrLocation.location.split('/').map(encodeURIComponent).join('/')}`)
    || pathname.endsWith(`/_book/${legacyLocation}`)
}

export function presentationLocationMatchesPage(routeOrLocation: PresentationRoute | string, sourceFile: string | undefined, pageUrl: string): boolean {
  if (presentationLocationMatchesRenderedPage(routeOrLocation, pageUrl)) return true
  if (typeof routeOrLocation === 'string') return sourceFile === routeOrLocation
  if (routeOrLocation.prefix === 'files') return false
  const legacyLocation = routeOrLocation.location.replace(/^book\//, '')
  return sourceFile === routeOrLocation.location || sourceFile?.replace(/\.qmd$/i, '.html') === legacyLocation
}

interface PresentationPage {
  src?: string
  source?: { file?: string }
}

export function presentationPageIndex(route: PresentationRoute | string, pages: readonly PresentationPage[]): number {
  const exact = pages.findIndex(page => page.src && presentationLocationMatchesRenderedPage(route, page.src))
  if (exact >= 0) return exact
  return pages.findIndex(page => page.src && presentationLocationMatchesPage(route, page.source?.file, page.src))
}

/** The checked handout is a view of the existing homework page in this tab. */
export function routedHomeworkHandoutUrl(
  route: PresentationRoute | null, project: string | undefined, page: PresentationPage | undefined, origin: string,
): string | null {
  if (!route || route.mode !== 'app' || route.prefix !== 'docs' || !project || route.project !== project || !page?.src) return null
  const home = /^homework\/([^/]+)\.html$/.exec(route.location)
  if (!home || /(?:-|\.)solutions$/i.test(home[1]) || page.source?.file !== `homework/${home[1]}.qmd`) return null
  const url = new URL(page.src, origin)
  const base = `/docs/${encodeURIComponent(project)}/homework/${encodeURIComponent(home[1])}`
  if (url.pathname !== `${base}-solutions.html` && url.pathname !== `${base}.html`) return null
  url.pathname = `${base}.html`
  url.search = '?_tldaHandout=1'
  url.hash = ''
  return url.href
}
