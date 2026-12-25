/**
 * Stage one built paper, at one accepted revision, as an immutable read-only
 * snapshot for the standalone Classroom reader.
 *
 * The bytes come from the addresses that already serve them, as in
 * publish-class-site.mjs: the server's project record, its document manifest,
 * its rendered pages and PDF, and the pinned history source for each Lean file
 * a page cites. The contents use just the section titles and positions from
 * SyncTeX, completing clipped headings against the same pinned TeX revision.
 * Neither the TeX nor the source mappings are copied into the publication.
 * The staged tree is the explicit list below plus the reader application.
 *
 * Staging is not publication. This writes a fresh local directory and returns
 * it with a digest of every file; putting it anywhere a visitor can reach is a
 * separate operation that needs the owner's approval of that exact snapshot.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { DOMParser } from '@xmldom/xmldom'
import { parseFragment } from 'parse5'
import { renderPublishedShell } from '../../server/lib/publish-copy.mjs'
import { buildInlineKatexCss } from '../../server/lib/katex-inline-css.mjs'
import { crefDisplay } from '../../shared/cref-display.mjs'
import { paperHeading } from '../../shared/paper-heading.mjs'
import { leadingTexHeading } from '../../shared/tex-outline-parser.mjs'
import { readOriginManifest } from '../../shared/origin-document.mjs'
import { paperTargetLink } from '../../shared/paper-target-link.mjs'

const COMMIT = /^[0-9a-f]{40}$/
const DIGEST = /^[0-9a-f]{64}$/
const READING = /<metadata id="tlda-lean-reading">([^<]*)<\/metadata>/
// The published manifest is built field by field, nested records included, so
// nothing else the server says about the project can ride along.
function publishedRecord(record, revision, selected) {
  const text = (value, name) => {
    if (typeof value !== 'string' || !value) throw new Error(`Paper snapshot: the project record has no ${name}; nothing staged`)
    return value
  }
  const count = (value, name) => {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Paper snapshot: the project record's ${name} is ${JSON.stringify(value)}; nothing staged`)
    return value
  }
  const targets = selected.map(target => ({
    texBase: text(target.texBase, 'target name'), pages: count(target.pages, 'target page count'),
  }))
  return {
    pages: targets.reduce((total, target) => total + target.pages, 0),
    name: text(record.name, 'name'),
    title: text(record.title || record.name, 'title'),
    // The project may also contain documents in other formats.
    format: 'svg',
    sourceFormat: 'tex',
    renderer: 'latex',
    documentFormat: 'paged',
    targets,
    sourceRevision: revision,
  }
}
// The separate page list, likewise built field by field: pages and the view
// kind the reader needs. Source mapping, renderer details and anything else
// the build records stay out.
function publishedDocumentManifest(manifest, project, targets) {
  if (manifest?.view?.kind !== 'svg-pages' || !Array.isArray(manifest.pages) || !manifest.pages.length) {
    throw new Error(`Paper snapshot: ${project}'s document manifest describes ${manifest?.view?.kind || 'no'} view with ${manifest?.pages?.length ?? 0} pages, not SVG pages; nothing staged`)
  }
  const size = (value, name) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new Error(`Paper snapshot: ${project}'s document manifest gives ${name} as ${JSON.stringify(value)}; nothing staged`)
    return value
  }
  return {
    version: 1,
    kind: 'tlda-document',
    pages: targets.flatMap(({ texBase, pages }) => {
      const listed = manifest.pages.filter(page => page?.file?.startsWith?.(`${texBase}-page-`))
      if (listed.length !== pages) throw new Error(`Paper snapshot: ${project}'s document manifest lists ${listed.length} pages named ${texBase}-page-N.svg, but target ${texBase} has ${pages}; nothing staged`)
      return listed.map(({ file, width, height }, index) => {
        if (!safePath(file) || file.includes('/') || file !== `${texBase}-page-${index + 1}.svg`) throw new Error(`Paper snapshot: ${project}'s document manifest names ${texBase} page ${index + 1} as ${JSON.stringify(file)}; nothing staged`)
        return { file, width: size(width, `page ${index + 1} width`), height: size(height, `page ${index + 1} height`) }
      })
    }),
    view: { kind: 'svg-pages' },
  }
}
export const REFERENCES_FILE = 'references.json'
// A TeX reference written in a Lean file, as the reading headers write them.
export const LEAN_REFERENCE = /\\(?:[cC]ref|ref|eqref|autoref)\{([^{}]+)\}/g
export const PAPER_SNAPSHOT_FILE = 'paper-snapshot.json'
export const UPSTREAM_FILE = 'upstream.json'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const safePath = path => typeof path === 'string' && !!path && !/[\\\0]/.test(path) && !path.startsWith('/')
  && path.split('/').every(part => part && part !== '.' && part !== '..' && !part.startsWith('.'))

function unescapeXml(text) {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&')
}

// The reader inserts the built page into an HTML element. Inspect that same
// parse tree before staging any bytes for inline display.
function checkInlinePage(file, source, page, links) {
  const refuse = what => { throw new Error(`Paper snapshot: ${file} contains ${what}; nothing staged`) }
  const roots = parseFragment(source).childNodes.filter(node => node.nodeName !== '#comment' && !(node.nodeName === '#text' && !node.value.trim()))
  if (roots.length !== 1 || roots[0].tagName !== 'svg') refuse('content outside a single SVG page')
  const box = node => (node.attrs.find(a => a.name === 'viewBox')?.value ?? '').trim().split(/[\s,]+/).map(Number)
  const [, minY, , height] = box(roots[0])
  const pending = [...roots]
  while (pending.length) {
    const node = pending.pop()
    if (!node.tagName) continue
    const tag = node.tagName.toLowerCase()
    if (page && tag === 'view') {
      const id = node.attrs.find(attr => attr.name === 'id')?.value
      const [, y, , h] = box(node)
      if (id && height > 0 && h > 0 && Number.isFinite(y - minY)) {
        page.views ??= []
        page.views.push([id, (y - minY) / height, h / height])
      }
    }
    if (node.namespaceURI !== 'http://www.w3.org/2000/svg' || ['script', 'foreignobject', 'set', 'animate', 'animatetransform', 'animatemotion'].includes(tag)) refuse(`<${node.tagName}>`)
    for (const { name, value } of node.attrs) {
      if (/^on/i.test(name)) refuse(`<${node.tagName}> with attribute ${name}`)
      if (name !== 'href') continue
      const url = value.trim().replace(/[\t\r\n]/g, '')
      if (links && tag === 'a') {
        const link = paperTargetLink(url)
        if (link) links.push(link)
      }
      if (/^(?:javascript:|data:text\/html)/i.test(url)) refuse(`<${node.tagName}> with unsafe ${name}`)
      if ((tag === 'use' || tag === 'image') && !url.startsWith('#') &&
          !(tag === 'image' && /^data:image\/(?:png|jpeg|gif|webp);base64,/i.test(url))) refuse(`<${node.tagName}> referencing an external resource`)
    }
    for (const child of node.childNodes) pending.push(child)
  }
}

// Older page-info records predate the declaration list. The headings in
// their published section still carry the same anchors as current builds.
function publishedLeanEntries(html, target) {
  const entries = []
  const visit = node => {
    if (node.tagName === 'span') {
      const attrs = Object.fromEntries(node.attrs.map(a => [a.name, a.value]))
      if (attrs.id?.startsWith('lean-label-') && attrs['data-lean-label']) {
        entries.push({ target: attrs['data-lean-target'] || target, label: attrs['data-lean-label'] })
      }
    }
    for (const child of node.childNodes || []) visit(child)
  }
  visit(parseFragment(html))
  return entries
}

/** The Lean reading record a rendered page carries, or null. */
export function pageReading(svg) {
  const match = READING.exec(svg)
  if (!match) return null
  return JSON.parse(unescapeXml(match[1]))
}

function referenceName(record) {
  if (!record) return null
  return crefDisplay({ type: record.cref, name: record.crefName, number: record.number })
    || (record.envName && record.number ? `${record.envName} ${record.number}` : null)
}

// SyncTeX keeps a line's first occurrence. A running head can precede the
// printed section by several pages of figures. Use the label's page only
// when the numbered heading itself is unambiguous there.
function printedHeading(title, number, svg) {
  const compact = s => s.normalize('NFKC').replace(/\s+/gu, '')
  const wanted = compact(`${number}${title}`)
  const page = new DOMParser().parseFromString(svg, 'image/svg+xml')
  const matches = Array.from(page.getElementsByTagName('text')).filter(node => compact(node.textContent) === wanted)
  if (matches.length !== 1 || !matches[0].hasAttribute('y')) return null
  const y = Number(matches[0].getAttribute('y'))
  return Number.isFinite(y) ? y : null
}

async function paperContents({ lines, target, theoremMap, readMain, svgAt }) {
  const rows = []
  const labels = Object.values(theoremMap ?? {})
  let main
  for (const [key, { content, page, y }] of Object.entries(lines)) {
    if (typeof content !== 'string' || !/^\s*\\(?:sub){0,2}section\b/.test(content) || /[\r\n]/.test(content)) continue
    if (!Number.isSafeInteger(page) || page < 1 || page > target.pages || !Number.isFinite(y)) continue
    let heading = leadingTexHeading(content)
    // extract-synctex-lookup truncates at 80 characters. Only plain line
    // numbers index this target's main file, never an input file's lines.
    if (!heading && content.length === 80 && /^\d+$/.test(key)) {
      main ??= (await readMain()).split(/\r?\n/)
      const line = main[Number(key) - 1]
      if (!line?.startsWith(content)) throw new Error(`Paper snapshot: ${target.texBase} heading on page ${page} differs from its pinned line ${key}; nothing staged`)
      heading = leadingTexHeading(line)
    }
    if (!heading) continue
    const title = paperHeading(heading.title, { findLabel: label => theoremMap?.[label], pdfText: true })
    if (!title) continue
    const row = { title, level: heading.level, page, y }
    const [file, lineNumber] = key.includes(':') ? key.split(':') : [target.mainFile, key]
    const line = Number(lineNumber)
    const label = labels.find(item => item?.file === file && (item.line === line || item.line === line + 1)
      && item.number && Number.isSafeInteger(item.page) && item.page > 0 && item.page <= target.pages)
    if (label && (label.page !== page || y < 0)) {
      const printedY = printedHeading(title, label.number, svgAt(label.page))
      if (printedY !== null) {
        row.page = label.page
        row.y = printedY
      }
    }
    rows.push(row)
  }
  return rows.sort((a, b) => a.page - b.page || a.y - b.y)
}

function paperFeedbackOrigin(value) {
  if (value === '') return ''
  const origin = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null
  if (!origin || !/^https:\/\/[^/?#@\\\s]+\/?$|^http:\/\/127\.0\.0\.1:\d+\/?$/.test(value)) {
    throw new Error('Paper snapshot: --feedback-origin requires an HTTPS origin or http://127.0.0.1:port without credentials, path, query or fragment')
  }
  return origin.origin
}

export async function stagePaperSnapshot({ serverUrl, project, revision, basePath, distDir, headers = {}, fetchImpl = fetch, into = null, includeUpstream = [], target: texBase = null, pdf = null, licenseKey = '', feedbackOrigin = '' }) {
  const feedbackHttp = paperFeedbackOrigin(feedbackOrigin)
  if (!/^[a-z0-9][a-z0-9-]*$/.test(project || '')) throw new Error(`Paper snapshot: invalid project name ${JSON.stringify(project)}; nothing staged`)
  if (!COMMIT.test(revision || '')) throw new Error(`Paper snapshot: the revision must be a full 40-character commit, got ${JSON.stringify(revision)}; nothing staged`)
  if (typeof basePath !== 'string' || !basePath.startsWith('/') || !basePath.endsWith('/')) throw new Error(`Paper snapshot: basePath must be an absolute path ending in /, got ${JSON.stringify(basePath)}; nothing staged`)
  const server = serverUrl.replace(/\/$/, '')
  const at = path => `${server}${path}`
  const get = async (path, what, optional = false) => {
    const url = at(path)
    const response = await fetchImpl(url, { headers, redirect: 'error', cache: 'no-store' })
    if (optional && response.status === 404) return null
    if (!response.ok) throw new Error(`Paper snapshot: ${what} returned HTTP ${response.status} at ${url}; nothing staged`)
    return Buffer.from(await response.arrayBuffer())
  }
  const docs = path => `/docs/${encodeURIComponent(project)}/${path.split('/').map(encodeURIComponent).join('/')}`
  const record = async () => JSON.parse((await get(`/api/projects/${encodeURIComponent(project)}`, 'the project record')).toString('utf8'))
  const readSource = async file => {
    const query = new URLSearchParams({ version: revision, file })
    const pinned = JSON.parse(await get(`/api/projects/${encodeURIComponent(project)}/history/shadow/source?${query}`, `the source ${file}`))
    if (pinned.project !== project || pinned.version !== revision || pinned.sourceRevision !== revision || pinned.file !== file) {
      throw new Error(`Paper snapshot: history returned ${pinned.project}@${pinned.version} ${pinned.file} (source ${pinned.sourceRevision}), expected ${project}@${revision} ${file}; nothing staged`)
    }
    return pinned
  }

  const before = await record()
  if (before.sourceRevision !== revision) {
    throw new Error(`Paper snapshot: ${project} serves revision ${before.sourceRevision || '(none)'} (build ${before.buildStatus || 'unknown'}), not the requested ${revision}; nothing staged`)
  }
  // Recorded targets are a LaTeX build's; the manifest check below refuses
  // anything but SVG pages.
  if (before.buildStatus !== 'success' || !Array.isArray(before.targets) || !before.targets.length) {
    throw new Error(`Paper snapshot: ${project} is not a successfully built TeX paper (buildStatus ${before.buildStatus}, ${before.targets?.length ?? 0} targets); nothing staged`)
  }
  // A project may build other papers. Only the explicit order determines
  // which roots form a pair and where the appendix begins.
  const names = before.targets.map(candidate => candidate.texBase)
  if (texBase === null && names.length !== 1) {
    throw new Error(`Paper snapshot: ${project} builds ${names.length} documents (${names.join(', ')}); name one with --target; nothing staged`)
  }
  const order = Array.isArray(texBase) ? texBase : [texBase ?? names[0]]
  if (order.length < 1 || order.length > 2 || new Set(order).size !== order.length) {
    throw new Error(`Paper snapshot: expected one target or two distinct ordered targets, received ${JSON.stringify(order)}; nothing staged`)
  }
  if (pdf !== null && order.length !== 2) throw new Error('Paper snapshot: --pdf requires two ordered targets; nothing staged')
  let offset = 0
  const selected = order.map(name => {
    const chosen = before.targets.find(candidate => candidate.texBase === name)
    if (!chosen) throw new Error(`Paper snapshot: ${project} builds no target ${JSON.stringify(name)}; its targets are ${names.join(', ')}; nothing staged`)
    const root = { ...chosen, offset }
    offset += chosen.pages
    return root
  })
  const [target] = order
  const published = publishedRecord(before, revision, selected)
  const files = new Map()
  const put = (path, bytes) => {
    if (!safePath(path)) throw new Error(`Paper snapshot: refusing unsafe published path ${JSON.stringify(path)}; nothing staged`)
    if (files.has(path) && !files.get(path).equals(bytes)) throw new Error(`Paper snapshot: two different files claim ${path}; nothing staged`)
    files.set(path, bytes)
  }

  // The paper is the document at the origin of the project's build output,
  // composed from its per-root manifests (shared/origin-document.mjs).
  const origin = await readOriginManifest(async path => {
    const url = at(docs(path))
    const response = await fetchImpl(url, { headers, redirect: 'error', cache: 'no-store' })
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`Paper snapshot: ${path} returned HTTP ${response.status} at ${url}; nothing staged`)
    return response.json()
  })
  if (!origin) throw new Error(`Paper snapshot: ${project} serves no built document (no document index or manifest under ${at(docs(''))}); nothing staged`)
  const documentManifest = publishedDocumentManifest(origin, project, selected)
  const links = []
  // Every citation, with the producing input and digest its page records.
  const citations = []
  for (const [index, page] of documentManifest.pages.entries()) {
    const svg = await get(docs(page.file), `page ${index + 1} (${page.file})`)
    const source = svg.toString('utf8')
    checkInlinePage(page.file, source, page, links)
    const reading = pageReading(source)
    if (reading) {
      if (reading.project !== project || reading.revision !== revision || reading.sourceRevision !== revision) {
        throw new Error(`Paper snapshot: page ${page.file} records reading for ${reading.project}@${reading.revision}, not ${project}@${revision}; nothing staged`)
      }
      for (const entry of reading.entries || []) {
        if (!safePath(entry.path) || !/^checks\/.+\.lean$/.test(entry.path) || !DIGEST.test(entry.sha256 || '')) {
          throw new Error(`Paper snapshot: page ${page.file} cites an invalid Lean file record ${JSON.stringify(entry.path)}; nothing staged`)
        }
        if (!COMMIT.test(reading.input || '')) throw new Error(`Paper snapshot: page ${page.file} records no producing input for ${entry.path}; nothing staged`)
        citations.push({ page: page.file, label: entry.label, path: entry.path, sha256: entry.sha256, input: reading.input, startLine: entry.startLine, endLine: entry.endLine,
          mappings: Array.isArray(entry.check?.mappings) ? entry.check.mappings : [] })
      }
    }
    put(page.file, svg)
  }

  // The source a citation opens is the file at that same revision. Every
  // citation is checked against what produced it: one published file per
  // path, so citations of one path must agree on input and digest, and a
  // disagreement refuses rather than keeping whichever came last.
  const cited = new Map()
  for (const citation of citations) {
    const seen = cited.get(citation.path)
    if (seen && (seen.input !== citation.input || seen.sha256 !== citation.sha256)) {
      throw new Error(`Paper snapshot: ${citation.path} is cited as input ${seen.input} SHA-256 ${seen.sha256} (${seen.page} ${seen.label}) and as input ${citation.input} SHA-256 ${citation.sha256} (${citation.page} ${citation.label}); nothing staged`)
    }
    if (!seen) cited.set(citation.path, citation)
  }
  for (const [path, { sha256: expected, input }] of cited) {
    const pinned = await readSource(path)
    if (pinned.input !== input) {
      throw new Error(`Paper snapshot: the history source for ${path} answered ${pinned.project}@${pinned.version} input ${pinned.input}, not ${project}@${revision} input ${input}; nothing staged`)
    }
    const bytes = Buffer.from(String(pinned.content), 'utf8')
    if (sha256(bytes) !== expected) throw new Error(`Paper snapshot: ${path} at ${revision} has SHA-256 ${sha256(bytes)}, but the paper cites ${expected}; nothing staged`)
    // A cited range must lie in the file it cites; a range past its end is a
    // fault in the project's build, and the paper is not published with it.
    const text = bytes.toString('utf8')
    const lastLine = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length
    for (const citation of citations.filter(candidate => candidate.path === path)) {
      if (!Number.isSafeInteger(citation.startLine) || !Number.isSafeInteger(citation.endLine) || citation.startLine < 1 || citation.startLine > citation.endLine || citation.endLine > lastLine) {
        throw new Error(`Paper snapshot: ${citation.page} ${citation.label} cites lines ${citation.startLine}–${citation.endLine} of ${path}, which has ${lastLine} lines; nothing staged`)
      }
    }
    put(`source/${path}`, bytes)
  }

  const upstream = await stageUpstreamPages({ citations, includeUpstream, project, at, headers, fetchImpl, put })

  const readPdf = name => get(docs(`${name}.pdf`), `the PDF for ${name}`)
  if (order.length === 1) {
    put(`${target}.pdf`, await readPdf(target))
  } else {
    const { joinPaperPdfs, paperPdfLinks } = await import('./join-paper-pdfs.mjs')
    const joined = pdf !== null ? await readFile(pdf) : Buffer.from(await joinPaperPdfs(
      await Promise.all(order.map(async target => ({ target, bytes: await readPdf(target) })))))
    const wanted = new Map()
    for (const link of links) {
      const root = selected.find(t => t.texBase === link.target)
      if (root) wanted.set(`${link.target}:${link.anchor}`, root)
    }
    const compiled = await paperPdfLinks(joined, selected, wanted)
    if (compiled.size) documentManifest.destinations = Object.fromEntries(compiled)
    put(`${target}.pdf`, joined)
  }

  // The build keeps the column index beside the primary target, including
  // when the document being published is a supplement. Publish only the
  // selected targets' sections and the declaration locations they contain.
  const primary = before.targets[0].texBase
  const columnDir = `${primary}-paper-lean/`
  const indexUrl = at(docs(`${primary}-paper-lean-sections.json`))
  const index = await fetchImpl(indexUrl, { headers, redirect: 'error', cache: 'no-store' })
  const column = []
  if (index.status !== 404) {
    if (!index.ok) throw new Error(`Paper snapshot: the Lean column index returned HTTP ${index.status} at ${indexUrl}; nothing staged`)
    const available = await index.json()
    let sections = order.flatMap(name => available.filter(section => section.target === name))
    // The column can contain only unpaired paper items. Hide it only when
    // the same build confirms that for every selected section target.
    // Page citations above open independently of the column.
    if (sections.length) {
      const bytes = await get(docs(`${primary}-paper-lean.json`), 'the Lean correspondence', true)
      const record = bytes && JSON.parse(bytes)
      if (record?.project === project && record.revision === revision && Array.isArray(record.rows)) {
        const unpaired = name => {
          const rows = record.rows.filter(row => !row.repeat && row.target === name)
          return rows.length > 0 && rows.every(row => row.lean?.pairing === 'none')
        }
        if ([...new Set(sections.map(section => section.target))].every(unpaired)) sections = []
      }
    }
    if (sections.length) {
      const info = JSON.parse((await get(docs('page-info.json'), 'the column page information')).toString('utf8'))
      for (const section of sections) {
        const target = section.target
        if (!safePath(section.file) || dirname(section.file) + '/' !== columnDir || !section.file.endsWith('.md')) {
          throw new Error(`Paper snapshot: ${target}'s Lean section names an invalid file ${JSON.stringify(section.file)}; nothing staged`)
        }
        const file = section.file.replace(/\.md$/, '.html')
        const page = info.find(row => row.file === file && row.tldaRole === 'paper-lean')
        if (!page || !Number.isFinite(page.width) || !Number.isFinite(page.height) || !(page.width > 0 && page.height > 0)) {
          throw new Error(`Paper snapshot: ${file} has no published column geometry; nothing staged`)
        }
        const html = (await get(docs(file), `the Lean section ${file}`)).toString('utf8')
        // build-markdown's stylesheet is normally on a CDN. The snapshot
        // carries that renderer's KaTeX stylesheet and fonts together.
        const local = html.replace(/<link rel="stylesheet" href="https:\/\/cdn\.jsdelivr\.net\/npm\/katex@[^"/]+\/dist\/katex\.min\.css">/,
          '<link rel="stylesheet" href="../paper-lean-katex.css">')
        if (local !== html && !files.has('paper-lean-katex.css')) put('paper-lean-katex.css', Buffer.from(buildInlineKatexCss()))
        put(file, Buffer.from(local))
        column.push({ file, width: page.width, height: page.height, page: section.page, target,
          entries: page.paperLeanEntries?.map(({ target, label }) => ({ target, label })) ?? publishedLeanEntries(html, target) })
      }
    }
  }
  if (column.length) put('paper-lean-sections.json', Buffer.from(`${JSON.stringify(column, null, 2)}\n`))

  const referred = new Set(citations.map(citation => citation.label))
  for (const [path, bytes] of files) {
    if (!path.startsWith('source/')) continue
    for (const match of bytes.toString('utf8').matchAll(LEAN_REFERENCE)) referred.add(match[1])
  }
  const contents = []
  const references = Object.create(null)
  for (const root of selected) {
    const { texBase, offset } = root
    // A build with no indexed theorem can omit this file. A failed read,
    // including a permissions failure, still stops publication.
    const map = await get(docs(`${texBase}-theorem-map.json`), 'the theorem map', true)
    const theoremMap = map ? JSON.parse(map) : {}
    const lookup = await get(docs(`${texBase}-lookup.json`), 'the section lookup', true)
    if (lookup) {
      const headings = await paperContents({
        lines: JSON.parse(lookup).lines ?? {}, target: root, theoremMap,
        svgAt: page => files.get(documentManifest.pages[offset + page - 1].file).toString('utf8'),
        readMain: async () => {
          const file = root.mainFile
          if (!safePath(file) || !file.endsWith('.tex')) throw new Error(`Paper snapshot: ${texBase} has no valid main TeX path for completing a heading; nothing staged`)
          return (await readSource(file)).content
        },
      })
      contents.push(...headings.map(row => ({ ...row, page: offset + row.page })))
    }
    // Only the names and positions used by cited Lean passages leave the build.
    const labels = Object.create(null)
    for (const label of [...referred].sort()) {
      const item = theoremMap[label]
      if (!Number.isSafeInteger(item?.page) || item.page < 1 || item.page > root.pages) continue
      const name = referenceName(item)
      labels[label] = { page: offset + item.page, ...(name ? { name } : {}) }
    }
    references[texBase] = labels
  }
  if (contents.length) documentManifest.contents = contents
  put('document-manifest.json', Buffer.from(`${JSON.stringify(documentManifest, null, 2)}\n`))

  // Last, after every read from the project: the same successful build of the
  // same revision is still the one served. Anything read above could
  // otherwise belong to a later build.
  const after = await record()
  if (after.sourceRevision !== revision) throw new Error(`Paper snapshot: ${project} moved from ${revision} to ${after.sourceRevision} while staging; nothing staged`)
  if (after.buildStatus !== 'success' || after.lastBuild !== before.lastBuild) {
    throw new Error(`Paper snapshot: ${project} was rebuilt while staging (build ${before.lastBuild} → ${after.lastBuild}, status ${after.buildStatus}); nothing staged`)
  }

  if (column.length) published.leanSections = 'paper-lean-sections.json'
  put('manifest.json', Buffer.from(`${JSON.stringify({ documents: { [project]: published } }, null, 2)}\n`))
  put(REFERENCES_FILE, Buffer.from(`${JSON.stringify(order.length === 1 ? references[target] : references, null, 2)}\n`))
  put(UPSTREAM_FILE, Buffer.from(`${JSON.stringify(upstream.rows, null, 2)}\n`))
  put('page-info.json', Buffer.from(`${JSON.stringify(documentManifest.pages.map(({ file, width, height }) => ({ file, width, height })), null, 2)}\n`))

  const staged = await stagePaperFiles({ files, into, distDir, basePath, project, revision, order, licenseKey, feedbackHttp })
  return { ...staged, cited: citations.map(({ mappings, ...citation }) => citation),
    upstream: upstream.rows, upstreamSkipped: upstream.skipped }
}

// Update the reader of a previously published snapshot without asking today's
// build for the older paper. Only the files recorded in that edition travel.
export async function restagePaperReader({ from, into, distDir, basePath, licenseKey = '', feedbackOrigin = '' }) {
  const prior = JSON.parse(await readFile(join(from, PAPER_SNAPSHOT_FILE), 'utf8'))
  const { project, revision, target, targets, files: inventory } = prior
  if (prior.kind !== 'tlda-paper-snapshot' || prior.version !== 1 || !COMMIT.test(revision)
      || !/^[a-z0-9][a-z0-9-]*$/.test(project) || !Array.isArray(inventory)
      || prior.rootSha256 !== sha256(JSON.stringify(inventory))) {
    throw new Error(`Paper snapshot: invalid edition or file inventory in ${from}; nothing staged`)
  }
  if (!basePath?.startsWith('/') || !basePath.endsWith('/')) throw new Error(`Paper snapshot: invalid base path ${basePath}`)
  const files = new Map()
  for (const { path, sha256: expected } of inventory) {
    if (!safePath(path)) throw new Error(`Paper snapshot: invalid published path ${path} in ${from}`)
    if (path.startsWith('assets/') || ['app.html', 'icon-192.png', 'deepgram-capture-worklet.js'].includes(path)) continue
    const bytes = await readFile(join(from, path))
    if (sha256(bytes) !== expected) throw new Error(`Paper snapshot: ${path} differs from the published inventory in ${from}`)
    files.set(path, bytes)
  }
  // The digest covers the file list. Check the edition fields outside that
  // list against the paper manifest whose bytes we just verified.
  const order = targets ?? [target]
  const record = JSON.parse(files.get('manifest.json') ?? '{}').documents?.[project]
  if (record?.sourceRevision !== revision || !Array.isArray(order) || !order.length || order[0] !== target
      || record.targets?.length !== order.length || order.some((name, i) => name !== record.targets[i].texBase)) {
    throw new Error(`Paper snapshot: ${project}@${revision} with targets ${JSON.stringify(order)} differs from the manifest in ${from}`)
  }
  return stagePaperFiles({ files, into, distDir, basePath, project, revision, order, licenseKey,
    feedbackHttp: paperFeedbackOrigin(feedbackOrigin) })
}

async function stagePaperFiles({ files, into, distDir, basePath, project, revision, order, licenseKey, feedbackHttp }) {
  const [target] = order
  // Everything is written to a fresh directory and moved to --into only once
  // the snapshot is complete, so a failure leaves --into as it was: absent or
  // empty, never holding part of a snapshot.
  if (into) {
    const existing = await readdir(into).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    if (existing.length) throw new Error(`Paper snapshot: ${into} is not empty; staging needs a clean directory`)
    await mkdir(dirname(into), { recursive: true })
  }
  const staging = await mkdtemp(into ? join(dirname(into), `.${basename(into)}.staging-`) : join(tmpdir(), `tlda-paper-${project}-`))
  try {
    for (const [path, bytes] of files) {
      const destination = join(staging, ...path.split('/'))
      await mkdir(dirname(destination), { recursive: true })
      await writeFile(destination, bytes)
    }
    await stageReaderShell({ staging, distDir, basePath, project, revision, licenseKey, feedbackHttp })
    const inventory = await snapshotInventory(staging)
    const snapshot = { version: 1, kind: 'tlda-paper-snapshot', project, revision, target, ...(order.length === 2 ? { targets: order } : {}), files: inventory,
      rootSha256: sha256(JSON.stringify(inventory)) }
    await writeFile(join(staging, PAPER_SNAPSHOT_FILE), `${JSON.stringify(snapshot, null, 2)}\n`)
    if (!into) return { staging, snapshot }
    await rmdir(into).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rename(staging, into)
    return { staging: into, snapshot }
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}

// The other projects' passages a cited claim's author mappings name, for
// read-in-place. Only projects the stager names in includeUpstream, and of
// those only the one page holding each mapped label, at the upstream's head
// when staged: the one revision a mapping can name, pinned by its history
// path so a later head cannot change it. Read with the stager's own
// credential through the existing source-head and history routes. A mapping that is not
// included, refused, or not found at exactly one place stages nothing at all
// (no row, no file, no revision) and is reported only to the stager.
async function stageUpstreamPages({ citations, includeUpstream, project, at, headers, fetchImpl, put }) {
  const included = new Set(includeUpstream)
  for (const name of included) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name === project) throw new Error(`Paper snapshot: --include-upstream ${JSON.stringify(name)} is not another project's name; nothing staged`)
  }
  const mapped = new Map()
  for (const citation of citations) {
    for (const mapping of citation.mappings) {
      if (typeof mapping?.project !== 'string' || typeof mapping?.label !== 'string' || !mapping.label) continue
      mapped.set(`${mapping.project}:${mapping.label}`, { project: mapping.project, label: mapping.label })
    }
  }
  const rows = [], skipped = []
  const read = async path => {
    const response = await fetchImpl(at(path), { headers, redirect: 'error', cache: 'no-store' })
    return { status: response.status, ok: response.ok, bytes: response.ok ? Buffer.from(await response.arrayBuffer()) : null }
  }
  for (const { project: up, label } of [...mapped.values()].sort((a, b) => `${a.project}:${a.label}`.localeCompare(`${b.project}:${b.label}`))) {
    const skip = reason => { skipped.push({ project: up, label, reason }) }
    if (!included.has(up)) { skip('not included (--include-upstream)'); continue }
    const base = `/api/projects/${encodeURIComponent(up)}`
    const head = await read(`${base}/source-head`)
    if (!head.ok) { skip(`source-head answered HTTP ${head.status}`); continue }
    const revision = JSON.parse(head.bytes.toString('utf8'))?.revision
    if (!COMMIT.test(revision || '')) { skip('no accepted source'); continue }
    const rev7 = revision.slice(0, 7)
    const meta = await read(`${base}/history/shadow/${rev7}/meta`)
    if (!meta.ok) { skip(`the head's labels answered HTTP ${meta.status}`); continue }
    const targets = JSON.parse(meta.bytes.toString('utf8'))?.targets || []
    const hits = targets.flatMap(target => (Array.isArray(target.labels) ? target.labels : []).filter(entry => entry.label === label).map(entry => ({ texBase: target.texBase, ...entry })))
    if (hits.length !== 1) { skip(hits.length ? `the label is defined ${hits.length} times at the head` : 'the label is not at the head'); continue }
    const [hit] = hits
    const name = `${hit.texBase}-page-${hit.page}.svg`
    if (!safePath(name) || name.includes('/') || !Number.isSafeInteger(hit.page) || hit.page < 1) { skip('the head names an unusable page'); continue }
    const page = await read(`/docs/${encodeURIComponent(up)}/history/shadow-${rev7}/${encodeURIComponent(name)}`)
    if (!page.ok) { skip(`the page answered HTTP ${page.status}`); continue }
    // The page as drawn, without the build's metadata about its sources.
    const svg = Buffer.from(page.bytes.toString('utf8').replace(/<metadata\b[^>]*>[\s\S]*?<\/metadata>/g, ''))
    const file = `upstream/${up}@${rev7}/${name}`
    put(file, svg)
    const number = typeof hit.number === 'string' ? hit.number : null
    const y = value => Number.isFinite(value) ? value : null
    rows.push({ project: up, label, revision, number, page: hit.page, file, sha256: sha256(svg), yTop: y(hit.yTop), yBottom: y(hit.yBottom) })
  }
  return { rows, skipped }
}

// The standalone Classroom reader, as the existing course copy carries it:
// the built application and one shell holding this destination's config.
async function stageReaderShell({ staging, distDir, basePath, project, revision, licenseKey, feedbackHttp }) {
  const shellSource = join(distDir, 'classroom.html')
  if (!existsSync(shellSource)) throw new Error(`Paper snapshot: ${distDir} holds no classroom.html; run the client build first`)
  // Only the files the reader shell reaches: its own tags, then every built
  // file a reached file names by path. The writing app's bundle and anything
  // else in the build stay out. Classroom's in-page PDF renderer (pdf.js, its
  // worker, fonts and wasm) is reachable from the shared bundle but a paper
  // never runs it: the paper's PDF is a download link. It is not followed.
  const pdfRenderer = path => path.startsWith('assets/pdfjs/') || /^assets\/(?:pdfPages|pdf\.worker\.min)-[^/]+$/.test(path)
  const assets = await readerClosure(distDir, shellSource, pdfRenderer, basePath)
  await stageReaderAssets({ assets, distDir, staging, basePath })
  const config = {
    name: `paper:${project}@${revision.slice(0, 12)}`,
    database: { http: '', ws: '' },
    store: { http: feedbackHttp, ws: '' },
    licenseKey,
    pages: 'files',
    frontend: 'classroom',
    publication: 'paper',
    basePath,
  }
  await writeFile(join(staging, 'app.html'), renderPublishedShell(await readFile(shellSource, 'utf8'), config))
}

const REFERENCE = /(?:["'`(]|\bsrc=|\bhref=)\s*["']?((?:\.{1,2}\/|\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:js|mjs|css|woff2?|ttf|otf|wasm|png|svg|json))(?=["'`?#]|\s*\))/g

// A reference resolved to the one exact path in the build it means:
// root-relative ("/x", or "assets/x" as Vite's preload list writes it,
// relative to the build root) or relative to the file that names it ("./x",
// "../x", or a bare name, as new URL(name, import.meta.url) writes it).
// Never a match on a file name alone, and never a second guess: an
// "assets/" reference the build root does not hold refuses the snapshot.
function resolveReference(reference, from, built) {
  const fromDir = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : ''
  const rootRelative = reference.startsWith('/') || reference.startsWith('assets/')
  const parts = []
  for (const part of (rootRelative ? reference.replace(/^\//, '') : fromDir + reference).split('/')) {
    if (part === '..') { if (!parts.length) return null; parts.pop() } else if (part && part !== '.') parts.push(part)
  }
  const path = parts.join('/')
  if (built.has(path)) return path
  if (reference.startsWith('assets/')) throw new Error(`Paper snapshot: ${from} preloads ${reference}, which the build root does not hold; nothing staged`)
  return null
}

export async function readerClosure(distDir, shellSource, excluded, basePath) {
  const built = new Set()
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && !/\.(?:map|gz|br|html)$/.test(entry.name) && entry.name !== '.DS_Store') built.add(relative(distDir, path).split(sep).join('/'))
    }
  }
  await walk(distDir)
  const reached = new Set()
  const pending = [{ from: relative(distDir, shellSource).split(sep).join('/'), text: await readFile(shellSource, 'utf8') }]
  while (pending.length) {
    const { from, text } = pending.pop()
    for (const match of text.matchAll(REFERENCE)) {
      // A build for this publication already spells its root assets with
      // the destination prefix. They still live at assets/ in dist.
      const reference = match[1].startsWith(basePath + 'assets/') ? match[1].slice(basePath.length) : match[1]
      const path = resolveReference(reference, from, built)
      if (!path || reached.has(path) || excluded(path)) continue
      reached.add(path)
      if (/\.(?:js|mjs|css)$/.test(path)) pending.push({ from: path, text: await readFile(join(distDir, path), 'utf8') })
    }
  }
  return reached
}

export async function stageReaderAssets({ assets, distDir, staging, basePath }) {
  for (const path of assets) {
    const source = join(distDir, path), destination = join(staging, path)
    await mkdir(dirname(destination), { recursive: true })
    if (path.endsWith('.css') && basePath !== '/') {
      // The shell rebases its links, but each stylesheet also addresses its
      // own fonts and images. Retarget only files this snapshot carries.
      const css = await readFile(source, 'utf8')
      const rebased = css.replace(/(\burl\(\s*["']?|@import\s*["'])(\/assets\/[^\s"')?#]+)/gi,
        (original, start, url) => url.startsWith(basePath + 'assets/') || !assets.has(url.slice(1))
          ? original : `${start}${basePath}${url.slice(1)}`)
      await writeFile(destination, rebased)
    } else await cp(source, destination)
  }
}

export async function snapshotInventory(root) {
  const out = []
  async function walk(dir) {
    for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) {
        const bytes = await readFile(path)
        out.push({ path: relative(root, path).split(sep).join('/'), size: (await stat(path)).size, sha256: sha256(bytes) })
      }
    }
  }
  await walk(root)
  return out.filter(file => file.path !== PAPER_SNAPSHOT_FILE)
}
