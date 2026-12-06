// Where a `/docs/<project>/<file>` miss should go instead of a 404, or null.
//
// Called only when `<project>`'s own output does not hold `<file>`. Three cases,
// all by recorded state, never by guessing a name:
//   1. `<file>` is this project's own reading page, `readers/<root>.html`: the
//      deck's build records where its reader companion is served
//      (reader-companion.json `href`).
//   2. The book says another project serves `<file>`
//      (shared/book-member-link.mjs, the rule the canvas's link click uses),
//      considering only books that name this project.
//   3. `<file>` is a homework master's student handout archive
//      (`homework/handouts/<stem>-handout.zip` or `-handout.pdf`): redirects to
//      the linked book member owning `homework/<stem>.qmd`, which serves the
//      checked delivery derivative from its own route. Never matches `-solutions`.
// The caller redirects (302) and serves no other project's bytes itself, so
// the owner's own route applies its own access checks.
import { bookMemberDocPath } from '../../shared/book-member-link.mjs'
import { parseHandoutArchivePath } from './handout-archive.mjs'
import { readReaderCompanion } from './reader-companion.mjs'

export function bookMemberRedirect(name, filePath, { collections = [], outputRoot = null } = {}) {
  if (/\.(zip|pdf)$/i.test(filePath)) {
    const parsed = parseHandoutArchivePath(filePath)
    if (parsed?.kind !== 'handout') return null
    const ownerDoc = bookMemberDocPath(`homework/${parsed.stem}.html`, collections, { from: name })
    if (!ownerDoc) return null
    const ownerPrefix = ownerDoc.slice(0, ownerDoc.indexOf('/', '/docs/'.length) + 1)
    if (ownerPrefix === `/docs/${encodeURIComponent(name)}/`) return null
    return `${ownerPrefix}homework/handouts/${encodeURIComponent(parsed.stem)}-handout.${parsed.ext}`
  }
  if (!/\.html$/i.test(filePath)) return null
  if (outputRoot && filePath.startsWith('readers/')) {
    let companion = null
    try { companion = readReaderCompanion(outputRoot) } catch { companion = null }
    if (companion?.href && filePath === `readers/${companion.root.replace(/\.qmd$/i, '.html')}`) return companion.href
  }
  const target = bookMemberDocPath(filePath, collections, { from: name })
  return target && !target.startsWith(`/docs/${encodeURIComponent(name)}/`) ? target : null
}
