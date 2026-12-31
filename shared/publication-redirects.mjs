import { existsSync } from 'node:fs'
import { join, posix, resolve } from 'node:path'

// An app document route as authored (`/docs/<project>/[app/]<course path>`) or
// as Quarto relativizes it against the member's output root (`../docs/...`).
const APP_DOCUMENT_HREF = /^(?:\/|(?:\.\.?\/)+)docs\/[^/?#]+\/(?:app\/)?(?!history\/|static\/)([^?#]+\.html)([?#].*)?$/

/**
 * Point app document routes at the course page the static half carries.
 *
 * A book member's file sits at its course path in its project and at
 * `book/<course path>` here, so `/docs/<project>/app/decks/x.html#s` is
 * `book/decks/x.html#s`. The static host has no `/docs/` routes; a link that
 * already reaches a file is left as written. When staging a project site
 * on the same host as the issued book, make absolute book links relative
 * too. This keeps the linked files in the local dependency check.
 */
export function staticDocumentLinks(html, pageFile, staticDir, destination = null) {
  const root = resolve(staticDir)
  const pageDir = posix.dirname(pageFile)
  return html.replace(/(<a\b[^>]*\bhref=)(["'])(.*?)\2/gi, (whole, open, quote, href) => {
    if (destination && /^(?:https?:|\/)/i.test(href) && URL.canParse(href, destination)) {
      const url = new URL(href, destination)
      if (url.origin === destination.origin && !url.username && !url.password) {
        const prefix = [destination.pathname + 'static/', '/static/'].find(base => url.pathname.startsWith(base + 'book/'))
        if (prefix) {
          const target = posix.relative(pageDir, url.pathname.slice(prefix.length))
          const relative = /^[^/]*:/.test(target) ? './' + target : target
          return `${open}${quote}${relative}${url.search}${url.hash}${quote}`
        }
      }
    }
    const match = href.match(APP_DOCUMENT_HREF)
    if (!match) return whole
    const asWritten = href.startsWith('/') ? href.slice(1) : posix.join(pageDir, href)
    let written
    try { written = decodeURIComponent(asWritten.split(/[?#]/, 1)[0]) } catch { return whole }
    if (existsSync(join(root, written))) return whole
    const target = posix.relative(pageDir, `book/${match[1]}`)
    return `${open}${quote}${target}${match[2] || ''}${quote}`
  })
}

export function publicationRedirect(destination) {
  const href = destination.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
  const jsDestination = JSON.stringify(destination).replace(/</g, '\\u003c')
  return `<!doctype html>\n<meta charset="utf-8">\n<script>location.replace(${jsDestination}+window.location.hash)</script>\n<meta http-equiv="refresh" content="0; url=${href}">\n<link rel="canonical" href="${href}">\n`
}

export function appPageRedirectStub(appFile, staticFile, courseId = null) {
  const shell = posix.relative(posix.dirname(appFile), 'app.html')
  const courseParam = typeof courseId === 'string' && courseId.trim()
    ? `&course=${encodeURIComponent(courseId.trim())}`
    : ''
  return publicationRedirect(`${shell}?location=${encodeURIComponent(staticFile)}${courseParam}`)
}

/**
 * Map every published static page `static/<rel>` (plus `static/index.html` and
 * `static/book/index.html` when present) to its `app/<rel>` redirect stub.
 */
export function publishedAppRedirects(staticFiles, { courseId = null, hasStaticIndex = false, hasBookIndex = false } = {}) {
  const redirects = new Map()
  const ordered = [...staticFiles]
  if (hasStaticIndex && !ordered.includes('static/index.html')) ordered.push('static/index.html')
  if (hasBookIndex && !ordered.includes('static/book/index.html')) ordered.push('static/book/index.html')
  for (const staticFile of ordered) {
    if (typeof staticFile !== 'string' || !staticFile.startsWith('static/')) continue
    const rel = staticFile.slice('static/'.length)
    if (!rel || rel.startsWith('/') || rel.split('/').some(part => !part || part === '.' || part === '..')) continue
    const appFile = `app/${rel}`
    redirects.set(appFile, appPageRedirectStub(appFile, staticFile, courseId))
  }
  return redirects
}

export const ROOT_REDIRECT = publicationRedirect('./static/')
