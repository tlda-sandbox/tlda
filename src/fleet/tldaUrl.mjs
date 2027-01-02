// tldaUrl.mjs — centralized tlda URL detection

/**
 * Returns the base URL of this tlda instance.
 * Falls back to window.location.origin so worktrees on any port work automatically.
 */
export function myTldaUrl() {
  if (globalThis.window?.__TLDA_CONFIG__?.appAddress) return window.location.origin
  return (typeof import.meta !== 'undefined' && import.meta.env?.VITE_TLDA_URL)
    || window.location.origin
}

/**
 * Returns true if the given URL belongs to this tlda instance.
 */
export function isTldaUrl(url) {
  try {
    return new URL(localAppLink(url)).origin === myTldaUrl()
  } catch {
    return false
  }
}

// Rebase the rendered link, never the message text. Only the exact pair
// configured by this server represent the same app.
export function localAppLink(href) {
  const pair = globalThis.window?.__TLDA_CONFIG__?.appAddress
  if (!pair || !/^https:\/\//i.test(href)) return href
  const here = window.location.origin
  const other = here === pair.primary ? pair.origin : here === pair.origin ? pair.primary : null
  let url
  try { url = new URL(href) } catch { return href }
  if (url.origin !== other || url.username || url.password) return href
  for (const name of ['token', 'classroomToken', 'name']) url.searchParams.delete(name)
  return here + url.pathname + url.search + url.hash
}
