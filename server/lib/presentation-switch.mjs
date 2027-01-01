import { posix } from 'node:path'
import { appLinkAccessScript } from './app-link-access.mjs'
import { lastBodyCloseIndex } from './html-body.mjs'

export function injectPresentationSwitch(html, href, label, { appReaderMode = null, classroomServer = null } = {}) {
  const server = classroomServer ? ` data-classroom-server="${new URL(classroomServer).origin}"` : ''
  const control = `<a class="presentation-mode-switch" href="${href}"${server}${appReaderMode ? ' hidden' : ''} style="position:fixed;top:12px;left:12px;z-index:10000">${label}</a>${appReaderMode ? appLinkAccessScript(appReaderMode) : ''}`
  const body = lastBodyCloseIndex(html)
  return body === -1 ? `${html}${control}` : `${html.slice(0, body)}${control}${html.slice(body)}`
}

/** A portable shell picks its destination at runtime and has no single server to stamp. */
export function fixedReaderConfig(shell) {
  const configs = [...shell.matchAll(/<script>window\.__TLDA_CONFIG__=([^<]*)<\/script>/g)]
  return configs.length === 1 && !shell.includes('data-tlda-publication') ? JSON.parse(configs[0][1]) : null
}

/** The link opens the same file in the reader. Homework also needs the reader's server. */
export function injectFileAppSwitch(html, file, courseId, reader = null) {
  const start = '<!--tlda-file-app-switch-->', end = '<!--/tlda-file-app-switch-->'
  const previous = new RegExp(`${start}[\\s\\S]*?${end}`, 'g')
  const source = html.replace(previous, '')
  const query = new URLSearchParams({ location: file, course: courseId })
  const href = `${posix.relative(posix.dirname(file), 'app.html')}?${query}`.replace(/&/g, '&amp;')
  const classroomServer = reader?.frontend === 'classroom' ? reader.database.http : null
  const control = injectPresentationSwitch('', href, 'App', { appReaderMode: 'files', classroomServer })
  const at = lastBodyCloseIndex(source)
  const addition = `${start}${control}${end}`
  return at < 0 ? source + addition : source.slice(0, at) + addition + source.slice(at)
}

/**
 * Name the site as a home-screen app. iPadOS takes the name and icon from the
 * page that is open when "Add to Home Screen" is pressed, so every served page
 * carries them, not only the app shell. Replaced, never duplicated, on restamp.
 */
export function injectHomeScreen(html, file, name) {
  const start = '<!--tlda-home-screen-->', end = '<!--/tlda-home-screen-->'
  const source = html.replace(new RegExp(`${start}[\\s\\S]*?${end}`, 'g'), '')
  const head = source.search(/<\/head>/i)
  if (head < 0) return source
  const root = posix.relative(posix.dirname(file), '.') || '.'
  const title = name.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  const tags = `<link rel="manifest" href="${root}/manifest.webmanifest"><link rel="apple-touch-icon" href="${root}/apple-touch-icon.png">`
    + `<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="${title}">`
  return `${source.slice(0, head)}${start}${tags}${end}${source.slice(head)}`
}
