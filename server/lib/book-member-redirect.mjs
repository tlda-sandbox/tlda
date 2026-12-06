// Where a `/docs/<project>/<file>` miss should go instead of a 404, or null.
//
// Called only when `<project>`'s own output does not hold `<file>`. Two cases,
// both by recorded state, never by guessing a name:
//   1. `<file>` is this project's own reading page, `readers/<root>.html`: the
//      deck's build records where its reader companion is served
//      (reader-companion.json `href`).
//   2. The book says another project serves `<file>`
//      (shared/book-member-link.mjs, the rule the canvas's link click uses),
//      considering only books that name this project.
// The caller redirects (302) and serves no other project's bytes itself, so
// the owner's own route applies its own access checks.
import { bookMemberDocPath } from '../../shared/book-member-link.mjs'
import { readReaderCompanion } from './reader-companion.mjs'

export function bookMemberRedirect(name, filePath, { collections = [], outputRoot = null } = {}) {
  if (!/\.html$/i.test(filePath)) return null
  if (outputRoot && filePath.startsWith('readers/')) {
    let companion = null
    try { companion = readReaderCompanion(outputRoot) } catch { companion = null }
    if (companion?.href && filePath === `readers/${companion.root.replace(/\.qmd$/i, '.html')}`) return companion.href
  }
  const target = bookMemberDocPath(filePath, collections, { from: name })
  return target && !target.startsWith(`/docs/${encodeURIComponent(name)}/`) ? target : null
}
