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
import { statSync } from 'node:fs'
import { parse } from 'parse5'
import { bookMemberDocPath, servesPrimaryIndex } from '../../shared/book-member-link.mjs'
import { parseHandoutArchivePath } from './handout-archive.mjs'
import { resolveContainedPath } from './path-containment.mjs'
import { outputDir } from './project-store.mjs'
import { readReaderCompanion, readerCompanionPage } from './reader-companion.mjs'
import { pageRootOf, readProjectDocuments } from './root-manifests.mjs'

const indexReaderHref = /^(?:\.\/)?(readers\/decks\/[^?#]+\.html)([?#].*)?$/i

function primaryIndex(name, collections) {
  return collections.find(collection => servesPrimaryIndex(collection, name))
}

function indexReaderPath(index, filePath, projectOutput) {
  const root = filePath.replace(/^readers\//, '').replace(/\.html$/i, '.qmd')
  const deck = [...index.members, ...(index.decks || [])].find(member => member.item === root
    && (member.state === 'linked' || member.retainedIndexSlide))
  if (!deck) return null
  try {
    const dir = projectOutput(deck.name)
    const companion = readReaderCompanion(dir)
    if (companion?.root !== root) return null
    const primary = readProjectDocuments(dir)
      .filter(document => document.manifest.document?.format === 'slides')
      .flatMap(document => document.manifest.pages.filter(page => pageRootOf(document, page) === root))[0]
    if (!primary || !statSync(resolveContainedPath(dir, primary.file)).isFile()) return null
    const reader = readerCompanionPage(companion, primary)
    if (statSync(resolveContainedPath(dir, reader.file)).isFile()) {
      return `/docs/${encodeURIComponent(deck.name)}/${filePath.split('/').map(encodeURIComponent).join('/')}`
    }
  } catch {
    return null
  }
  return null
}

// Keep the authored title when its reader is missing, and keep the slide
// link independent. Retain the original HTML around the affected anchors.
export function bookIndexReaderLinks(html, name, { collections, projectOutput = outputDir }) {
  const index = primaryIndex(name, collections)
  if (!index || !html.includes('readers/decks/')) return html
  const edits = []
  const visit = node => {
    const location = node.sourceCodeLocation
    if (node.tagName === 'a' && location?.startTag && location?.endTag) {
      const match = node.attrs.find(attr => attr.name === 'href')?.value.match(indexReaderHref)
      if (match) {
        const path = indexReaderPath(index, match[1], projectOutput)
        if (path) {
          const href = `${path}${match[2] || ''}`.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
          edits.push({ ...location.attrs.href, replacement: `href="${href}"` })
        } else {
          edits.push({ ...location.startTag, replacement: '' }, { ...location.endTag, replacement: '' })
        }
      }
    }
    for (const child of node.childNodes || []) visit(child)
  }
  visit(parse(html, { sourceCodeLocationInfo: true }))
  for (const { startOffset, endOffset, replacement } of edits.sort((a, b) => b.startOffset - a.startOffset)) {
    html = html.slice(0, startOffset) + replacement + html.slice(endOffset)
  }
  return html
}

export function bookMemberRedirect(name, filePath, { collections = [], outputRoot = null, projectOutput = outputDir } = {}) {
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
  const index = primaryIndex(name, collections)
  if (index && indexReaderHref.test(filePath)) return indexReaderPath(index, filePath, projectOutput)
  const target = bookMemberDocPath(filePath, collections, { from: name, indexOwner: name })
  return target && !target.startsWith(`/docs/${encodeURIComponent(name)}/`) ? target : null
}
