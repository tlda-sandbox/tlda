// The notebook site: a repository whose `site/` folder is published as is.
// Each paper is a staged paper snapshot in `site/<path>/`, the latest version
// pushed. A frozen edition keeps an earlier pushed version, byte for byte apart
// from its address, in `site/editions/<path>/<rev12>/`.
//
// `notebook.json` at the repository root holds what the published index says
// about the papers: the author and page title, each paper's title and labels,
// and the label key. Optional groupBy ("series" or "group") lets the reader
// switch from newest edits to sections named by that field on each paper.
// It is seeded once from the hand-written index, so the
// approved wording survives the generated index replacing that page.
//
// `site/notebook-index.json` is what the index page reads. It is written from
// the repository's own history (an edition counts from the first commit on the
// pushed branch that carries it) and from the server's edit history for each
// paper up to its newest published revision, never past it.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { PAPER_SNAPSHOT_FILE, readerClosure, snapshotInventory, stageReaderAssets } from './publish-paper-snapshot.mjs'
import { notebookTags, readNotebookTags } from './notebook-tags.mjs'

const execFileAsync = promisify(execFile)

export const CONFIG_FILE = 'notebook.json'
export const INDEX_DATA_FILE = 'notebook-index.json'
export const EDITIONS_DIR = 'editions'
export const SITE_DIR = 'site'
const INDEX_SHELLS = [['notebook-index.html', 'index.html'], ['notebook-compare.html', 'compare.html']]
const RESERVED = new Set([EDITIONS_DIR, 'assets'])
const PATH_NAME = /^[a-z0-9][a-z0-9-]*$/
const REVISION = /^[0-9a-f]{40}$/
const TEXT_FILE = /\.(?:html|css|js|mjs|json|svg|txt)$/

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const rev12 = revision => revision.slice(0, 12)

// ── Seeding the configuration from the hand-written index ────────────────

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
function decodeText(html) {
  const text = html.replace(/<[^>]*>/g, '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity) => {
    if (entity[0] === '#') return String.fromCodePoint(entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10))
    const value = ENTITIES[entity.toLowerCase()]
    if (value === undefined) throw new Error(`Notebook index: the hand-written index uses the entity ${whole}, which seeding does not read; nothing seeded`)
    return value
  })
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Read the hand-written index's wording into a configuration: its header as
 * the author, its h1 as the title, each section heading as a label on the
 * papers listed under it, and each paper's own title. A heading over more than
 * one paper is also that paper's series, shown with its title, so "Part I"
 * names its work on its own.
 */
export function seedConfigFromIndex(html) {
  const one = (pattern, what) => {
    const matches = [...html.matchAll(pattern)]
    if (matches.length !== 1) throw new Error(`Notebook index: the hand-written index has ${matches.length} ${what}; seeding needs exactly one; nothing seeded`)
    return decodeText(matches[0][1])
  }
  const author = one(/<header[^>]*>([\s\S]*?)<\/header>/gi, '<header> elements')
  const title = one(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '<h1> headings')
  const labels = [], papers = []
  for (const section of html.matchAll(/<section[^>]*>([\s\S]*?)<\/section>/gi)) {
    const heading = [...section[1].matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)]
    if (heading.length !== 1) throw new Error(`Notebook index: a section of the hand-written index has ${heading.length} <h2> headings; nothing seeded`)
    const label = decodeText(heading[0][1])
    const articles = [...section[1].matchAll(/<h3[^>]*>\s*<a\s+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h3>/gi)]
    if (!articles.length) throw new Error(`Notebook index: the section "${label}" lists no paper; nothing seeded`)
    labels.push({ name: label })
    for (const [, href, name] of articles) {
      const match = href.match(/^([a-z0-9][a-z0-9-]*)\/app\.html$/)
      if (!match) throw new Error(`Notebook index: the paper link ${JSON.stringify(href)} is not <path>/app.html; nothing seeded`)
      papers.push({ path: match[1], title: decodeText(name), ...(articles.length > 1 ? { series: label } : {}), labels: [label] })
    }
  }
  const config = { version: 1, author, title, labels, papers }
  validateConfig(config)
  return config
}

export function validateConfig(config) {
  const fail = message => { throw new Error(`Notebook index: ${CONFIG_FILE}: ${message}`) }
  if (config?.version !== 1) fail('version must be 1')
  for (const key of ['author', 'title']) if (typeof config[key] !== 'string' || !config[key].trim()) fail(`${key} must be nonempty text`)
  if (config.intro !== undefined && (typeof config.intro !== 'string' || !config.intro.trim())) fail('intro must be nonempty text when supplied')
  if (config.bylineLink !== undefined) {
    const { label, href, icon } = config.bylineLink ?? {}
    if (typeof label !== 'string' || !label.trim()) fail('bylineLink.label must be nonempty text')
    if (typeof href !== 'string' || !URL.canParse(href) || new URL(href).protocol !== 'https:') fail('bylineLink.href must be an HTTPS URL')
    if (icon !== undefined && (typeof icon !== 'string' || !/^[\w-]+\.svg$/.test(icon))) fail('bylineLink.icon must name an SVG file at the site root')
  }
  if (config.groupBy !== undefined && !['group', 'series'].includes(config.groupBy)) fail('groupBy must be "group" or "series" when supplied')
  if (!Array.isArray(config.labels) || !Array.isArray(config.papers)) fail('labels and papers must be lists')
  const names = new Set()
  for (const label of config.labels) {
    if (typeof label?.name !== 'string' || !label.name.trim()) fail('every label needs a name')
    if (names.has(label.name)) fail(`the label "${label.name}" is listed twice`)
    if (label.description !== undefined && (typeof label.description !== 'string' || !label.description.trim())) fail(`the label "${label.name}" has an empty description; leave it out instead`)
    names.add(label.name)
  }
  const paths = new Set()
  for (const paper of config.papers) {
    if (!PATH_NAME.test(paper?.path || '') || RESERVED.has(paper.path)) fail(`${JSON.stringify(paper?.path)} is not a usable paper folder name`)
    if (paths.has(paper.path)) fail(`the paper folder "${paper.path}" is listed twice`)
    paths.add(paper.path)
    if (typeof paper.title !== 'string' || !paper.title.trim()) fail(`"${paper.path}" needs a title`)
    if (paper.coauthors !== undefined && (typeof paper.coauthors !== 'string' || !paper.coauthors.trim())) fail(`"${paper.path}" needs nonempty text for coauthors when supplied`)
    if (paper.arxiv !== undefined && (typeof paper.arxiv !== 'string' || !paper.arxiv.trim())) fail(`"${paper.path}" needs nonempty text for arxiv when supplied`)
    if (paper.series !== undefined && (typeof paper.series !== 'string' || !paper.series.trim())) fail(`"${paper.path}" has an empty series; leave it out instead`)
    if (paper.group !== undefined && (typeof paper.group !== 'string' || !paper.group.trim())) fail(`"${paper.path}" needs nonempty text for group when supplied`)
    if (!Array.isArray(paper.labels)) fail(`"${paper.path}" needs a labels list`)
    for (const label of paper.labels) if (!names.has(label)) fail(`"${paper.path}" has the label "${label}", which the label list does not define`)
  }
  if (config.inbox === undefined) return
  if (!Array.isArray(config.inbox)) fail('inbox must be a list')
  for (const [index, entry] of config.inbox.entries()) {
    for (const key of ['title', 'author', 'href']) {
      if (typeof entry?.[key] !== 'string' || !entry[key].trim()) fail(`inbox entry ${index + 1} needs ${key}`)
    }
    const url = URL.parse(entry.href)
    if (!url || !['http:', 'https:'].includes(url.protocol)) fail(`inbox entry ${index + 1} needs an HTTP or HTTPS link`)
  }
}

export async function readConfig(repo) {
  const file = join(repo, CONFIG_FILE)
  let config
  try { config = JSON.parse(await readFile(file, 'utf8')) } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`Notebook index: ${file} does not exist. Seed it once from the hand-written index with \`notebook-index seed --repo ${repo}\` before the generated index replaces that page`)
    throw new Error(`Notebook index: ${file} is not readable JSON: ${error.message}`)
  }
  validateConfig(config)
  return config
}

// ── Editions on disk ─────────────────────────────────────────────────────

async function readJson(file) { return JSON.parse(await readFile(file, 'utf8')) }

/** One staged paper folder: what it holds and how to read it. */
async function readEdition(siteDir, folder) {
  const dir = join(siteDir, ...folder.split('/'))
  const snapshot = await readJson(join(dir, PAPER_SNAPSHOT_FILE))
  if (snapshot?.kind !== 'tlda-paper-snapshot' || !REVISION.test(snapshot.revision || '')) throw new Error(`Notebook index: ${folder}/${PAPER_SNAPSHOT_FILE} is not a paper snapshot record`)
  const documents = (await readJson(join(dir, 'manifest.json'))).documents || {}
  const record = documents[snapshot.project]
  if (Object.keys(documents).length !== 1 || record?.sourceRevision !== snapshot.revision) {
    throw new Error(`Notebook index: ${folder}/manifest.json does not identify the single recorded paper ${snapshot.project}@${snapshot.revision}`)
  }
  const roots = snapshot.targets || [snapshot.target]
  const targets = record.targets
  if (!Array.isArray(targets) || !targets.length || targets.length !== roots.length || roots[0] !== snapshot.target
      || targets.some((t, i) => t.texBase !== roots[i] || !Number.isSafeInteger(t.pages) || t.pages < 1)
      || targets.reduce((sum, t) => sum + t.pages, 0) !== record.pages) {
    throw new Error(`Notebook index: ${folder}/manifest.json does not account for ${record.pages} pages in ${JSON.stringify(roots)}`)
  }
  const pdfs = (await readdir(dir)).filter(name => name.endsWith('.pdf'))
  if (pdfs.length > 1) throw new Error(`Notebook index: ${folder} holds ${pdfs.length} PDFs (${pdfs.join(', ')}); a paper folder holds at most one`)
  return { folder, project: snapshot.project, revision: snapshot.revision, targets, pages: record.pages, pdf: pdfs[0] ? `${folder}/${pdfs[0]}` : null }
}

async function frozenFolders(siteDir, path) {
  const dir = join(siteDir, EDITIONS_DIR, path)
  if (!existsSync(dir)) return []
  const entries = (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
  return entries.map(entry => `${EDITIONS_DIR}/${path}/${entry.name}`).sort()
}

// ── The pushed record ────────────────────────────────────────────────────

async function git(repo, args) {
  const { stdout } = await execFileAsync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

const SNAPSHOT_PATH = new RegExp(`^${SITE_DIR}/(?:([a-z0-9][a-z0-9-]*)|${EDITIONS_DIR}/([a-z0-9][a-z0-9-]*)/[0-9a-f]{12})/${PAPER_SNAPSHOT_FILE.replace('.', '\\.')}$`)

/**
 * When each paper revision first reached `ref`: the commit date of the oldest
 * commit on `ref` whose tree carries that revision for that paper, live or
 * frozen. Keep the publishing project too. A later edition at the same
 * notebook path may come from a different project after a paper split.
 */
export async function pushedRevisions(repo, ref) {
  await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => {
    throw new Error(`Notebook index: ${repo} has no ${ref}; fetch it first, or name the pushed branch with --ref`)
  })
  const log = await git(repo, ['log', '--reverse', '--format=C %H %cI', '--name-only', '--diff-filter=AMR', ref, '--', SITE_DIR])
  const first = new Map()
  let commit = null
  for (const line of log.split('\n')) {
    if (line.startsWith('C ')) { const [, hash, date] = line.split(' '); commit = { hash, date }; continue }
    const match = line.match(SNAPSHOT_PATH)
    if (!match || !commit) continue
    const path = match[1] || match[2]
    const { revision, project } = JSON.parse(await git(repo, ['show', `${commit.hash}:${line}`]))
    const key = `${path}@${revision}`
    if (!first.has(key)) first.set(key, { date: commit.date, project })
  }
  return first
}

// ── Edit history up to a published revision ─────────────────────────────

/**
 * One paper's edits as dots, up to and including the published revision.
 *
 * The newest accepted source revision after `revision` bounds the history:
 * nothing from that time on is the published paper, so nothing from then on
 * leaves the server. The last edit kept is checked against the server's own
 * record of which source revision it belongs to. Pages are numbered as the
 * edition numbers them; edits to a document the edition does not carry are
 * left out. When the project no longer builds any of the edition's documents,
 * there are no page positions to give, and the edits are reported unavailable
 * rather than placed on the wrong pages.
 *
 * Returns { lastEdit, edits, unavailable }. Dots carry a time and pages only.
 */
export async function readEditHistory({ fetchJson, project, revision, targets, versions }) {
  const base = `/api/projects/${encodeURIComponent(project)}`
  const at = versions.findIndex(version => version.hash === revision)
  if (at < 0) throw new Error(`${project}: revision ${rev12(revision)} is not among the ${versions.length} newest accepted source revisions`)
  const lastEdit = versions[at].timestamp
  const nextRevisionAt = at > 0 ? versions[at - 1].timestamp : Infinity
  const newer = new Set(versions.slice(0, at).map(version => version.hash))

  const { projects } = await fetchJson('/api/projects/history/shadow/changelog/batch', {
    method: 'POST', body: { projects: [project], texBases: targets.map(t => t.texBase) }, timeoutMs: 60000,
  })
  const changelog = projects?.[project]
  if (!changelog || changelog.error) throw new Error(`${project}: the edit history is unavailable: ${changelog?.error || 'the server returned no changelog'}`)
  const kept = changelog.commits.filter(commit => commit.timestamp < nextRevisionAt).sort((a, b) => a.timestamp - b.timestamp)
  if (!kept.length) return { lastEdit, edits: null, unavailable: `${project} has no recorded edits up to ${rev12(revision)}` }

  const config = await fetchJson(base)
  const current = Array.isArray(config.targets) && config.targets.length ? config.targets : null
  const last = kept.at(-1)
  // A paper split or rebuild can reuse an earlier render. If the edition
  // itself displayed this version, it is a safe cutoff even when the
  // project no longer has the original render's source tree.
  let check = config.builtSaves?.find(save => save.sourceRevision === revision && save.shadowVersion === last.hash)
  for (const texBase of new Set([...targets, ...(current || [])].map(target => target.texBase))) {
    if (check) break
    check = await fetchJson(`${base}/history/shadow/source?version=${last.hash}&file=${encodeURIComponent(`${texBase}.tex`)}`).catch(() => null)
  }
  if (!check?.sourceRevision) throw new Error(`${project}: the server could not say which source revision the last edit kept (${new Date(last.timestamp).toISOString()}) belongs to; nothing written`)
  if (newer.has(check.sourceRevision)) throw new Error(`${project}: the last edit kept (${new Date(last.timestamp).toISOString()}) belongs to ${rev12(check.sourceRevision)}, newer than the published ${rev12(revision)}; nothing written`)

  if (!current) return { lastEdit, edits: null, unavailable: `${project} reports no document targets, so its edits have no page positions` }
  const ranges = new Map()
  let offset = 0
  for (const target of current) { ranges.set(target.texBase, { from: offset + 1, to: offset + target.pages }); offset += target.pages }
  let editionOffset = 0
  const mapped = []
  for (const target of targets) {
    const range = ranges.get(target.texBase)
    if (range) mapped.push({ ...range, shift: editionOffset - range.from + 1, pages: target.pages, editionFrom: editionOffset + 1 })
    editionOffset += target.pages
  }
  if (!mapped.length) {
    return {
      lastEdit,
      edits: null,
      unavailable: `The ${project} changelog uses the current page maps for ${current.map(t => t.texBase).join(' and ')}. They do not cover ${targets.map(t => t.texBase).join(' and ')} in edition ${rev12(revision)}.`,
    }
  }
  const editionPage = page => {
    for (const range of mapped) {
      if (page >= range.from && page <= range.to) {
        const local = page + range.shift
        return local < range.editionFrom + range.pages ? local : null
      }
    }
    return null
  }
  const commits = kept.flatMap(commit => {
    const changedPages = [...new Set(commit.changedPages.map(editionPage).filter(page => page !== null))].sort((a, b) => a - b)
    return changedPages.length ? [{ timestamp: commit.timestamp, changedPages }] : []
  })
  const unmapped = targets.filter(target => !ranges.has(target.texBase)).map(target => target.texBase)
  return {
    lastEdit,
    edits: commits.length ? { totalPages: editionOffset, commits } : null,
    unavailable: commits.length ? null : `${project} has no edits placed on the edition's pages up to ${rev12(revision)}`,
    ...(unmapped.length ? { note: `The current ${project} changelog has no page positions for ${unmapped.join(' and ')} in edition ${rev12(revision)}.` } : {}),
  }
}

// ── The index data ───────────────────────────────────────────────────────

// The grouped view follows the editor's order, independently of last edit.
// Keep just the paths here so both views use the same papers and editions.
export function notebookGrouping({ groupBy, papers }) {
  if (!groupBy) return
  const groups = new Map()
  const other = []
  for (const paper of papers) {
    const name = paper[groupBy]?.trim()
    if (!name) {
      other.push(paper.path)
      continue
    }
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push(paper.path)
  }
  if (!groups.size) return
  if (other.length) groups.set('Other papers', [...(groups.get('Other papers') ?? []), ...other])
  return { by: groupBy, sections: Array.from(groups, ([name, paths]) => ({ name, paths })) }
}

/**
 * Everything the index page shows, from the configuration, the editions on
 * disk, the pushed record and the server's edit history.
 *
 * Only a new live edition staged with an explicit `publishingAt` can be
 * absent from `ref`. A revision `ref` once carried whose
 * files are gone is listed without a link, so the timeline still says the
 * day it was pushed.
 */
export async function buildIndexData({ repo, ref = 'origin/main', fetchJson, publishingAt }) {
  if (publishingAt !== undefined && (!/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d\d:\d\d)$/.test(publishingAt) || !Number.isFinite(Date.parse(publishingAt)))) {
    throw new Error(`Notebook index: invalid publication timestamp ${JSON.stringify(publishingAt)}. Expected an ISO timestamp with a time zone.`)
  }
  const config = await readConfig(repo)
  const siteDir = join(repo, SITE_DIR)
  const pushed = await pushedRevisions(repo, ref)
  const report = { unpushed: [], notKept: [], editHistory: [] }
  const tags = await readNotebookTags(repo)
  const paths = new Map()
  const papers = []
  for (const paper of config.papers) {
    const live = await readEdition(siteDir, paper.path).catch(error => {
      if (error.code === 'ENOENT') throw new Error(`Notebook index: ${CONFIG_FILE} lists "${paper.path}", but ${SITE_DIR}/${paper.path} holds no staged paper`)
      throw error
    })
    paths.set(live.project, paper.path)
    const frozen = []
    for (const folder of await frozenFolders(siteDir, paper.path)) {
      const edition = await readEdition(siteDir, folder)
      if (folder.split('/').at(-1) !== rev12(edition.revision)) throw new Error(`Notebook index: ${folder} holds revision ${rev12(edition.revision)}; a frozen edition's folder is named by its revision`)
      frozen.push(edition)
    }
    // A revision kept frozen is read there, at its permanent address.
    const byRevision = new Map([[live.revision, live], ...frozen.map(edition => [edition.revision, edition])])
    const editions = [...byRevision.values()].map(edition => {
      const publication = pushed.get(`${paper.path}@${edition.revision}`)
      if (publication && publication.project !== edition.project) {
        throw new Error(`Notebook index: ${edition.folder}@${edition.revision} is from ${edition.project}, but ${ref} records ${publication.project}`)
      }
      if (!publication) {
        if (!publishingAt || edition !== live) {
          throw new Error(`Notebook index: ${edition.folder}@${edition.revision} has no publication in ${ref}. No index data written.`)
        }
        report.unpushed.push(`${edition.folder} (${rev12(edition.revision)})`)
      }
      return { revision: edition.revision, publishedAt: publication?.date ?? publishingAt, href: `${edition.folder}/app.html`, pdf: edition.pdf, pages: edition.pages }
    })
    for (const key of pushed.keys()) {
      const [path, revision] = key.split('@')
      if (path !== paper.path || byRevision.has(revision)) continue
      report.notKept.push(`${path} ${rev12(revision)}`)
      editions.push({ revision, publishedAt: pushed.get(key).date, href: null, pdf: null })
    }
    editions.sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt))

    let history, versions
    try {
      ({ versions } = await fetchJson(`/api/projects/${encodeURIComponent(live.project)}/history/source-revisions?limit=2000`))
      history = await readEditHistory({ fetchJson, project: live.project, revision: live.revision, targets: live.targets, versions })
    } catch (error) {
      throw new Error(`Notebook index: ${paper.path}: ${error.message}`)
    }
    for (const edition of editions) {
      if (!edition.href) continue
      const { project } = byRevision.get(edition.revision)
      const source = project === live.project ? versions
        : (await fetchJson(`/api/projects/${encodeURIComponent(project)}/history/source-revisions?limit=2000`)).versions
      const found = source.find(version => version.hash === edition.revision)
      if (!found) throw new Error(`Notebook index: ${paper.path}: revision ${rev12(edition.revision)} is not among the newest accepted source revisions of ${project}`)
      edition.lastEdit = found.timestamp
    }
    if (history.unavailable || history.note) report.editHistory.push(`${paper.path}: ${history.unavailable || history.note}`)
    papers.push({
      path: paper.path,
      title: paper.title,
      ...(paper.coauthors ? { coauthors: paper.coauthors } : {}),
      ...(paper.arxiv ? { arxiv: paper.arxiv } : {}),
      ...(paper.series ? { series: paper.series } : {}),
      labels: paper.labels,
      lastEdit: history.lastEdit,
      editions,
      edits: history.edits,
    })
  }
  papers.sort((a, b) => b.lastEdit - a.lastEdit)
  const labels = config.labels.map(({ name, description }) => ({
    name,
    description: description ?? config.papers.filter(p => p.labels.includes(name)).map(p => p.title).join(' · '),
  }))
  const inbox = (config.inbox || []).map(({ title, author, href }) => ({ title, author, href }))
  const data = {
    version: 1, author: config.author, title: config.title, intro: config.intro, bylineLink: config.bylineLink,
    labels, papers, grouping: notebookGrouping(config), ...(inbox.length ? { inbox } : {}),
  }
  // Published readers use "reading" to enable their own navigation bar.
  // Index-only tags belong to the existing label filter instead.
  if (tags) data[tags.index_only ? 'labelTags' : 'reading'] = notebookTags(tags, paths)
  return { data, report }
}

export async function writeIndexData(repo, data) {
  const file = join(repo, SITE_DIR, INDEX_DATA_FILE)
  await writeFile(file, `${JSON.stringify(data, null, 2)}\n`)
  return file
}

// ── Freezing an edition ──────────────────────────────────────────────────

function readerBase(html, folder) {
  const match = html.match(/window\.__TLDA_CONFIG__=(\{.*?\})<\/script>/s)
  const basePath = match ? JSON.parse(match[1]).basePath : null
  if (typeof basePath !== 'string' || !basePath.startsWith('/') || !basePath.endsWith('/')) throw new Error(`Notebook index: ${folder}/app.html names no reader base path`)
  return basePath
}

/**
 * Keep the paper now in `site/<path>/` as a frozen edition at
 * `site/editions/<path>/<rev12>/`, before a later revision replaces it.
 *
 * The copy is the pushed snapshot: its record must match the folder exactly.
 * Only the reader's absolute address changes, in its shell and stylesheets;
 * the copy's record then lists the rewritten files' hashes. Nothing is
 * restaged, so the frozen edition keeps the reader it was published with.
 */
export async function freezeEdition({ repo, path }) {
  if (!PATH_NAME.test(path || '') || RESERVED.has(path)) throw new Error(`Notebook index: ${JSON.stringify(path)} is not a paper folder name`)
  const siteDir = join(repo, SITE_DIR)
  const live = join(siteDir, path)
  const snapshot = await readJson(join(live, PAPER_SNAPSHOT_FILE))
  if (snapshot?.kind !== 'tlda-paper-snapshot' || !REVISION.test(snapshot.revision || '')) throw new Error(`Notebook index: ${SITE_DIR}/${path} holds no paper snapshot record`)
  const folder = `${EDITIONS_DIR}/${path}/${rev12(snapshot.revision)}`
  const into = join(siteDir, ...folder.split('/'))
  if (existsSync(into)) {
    const kept = await readJson(join(into, PAPER_SNAPSHOT_FILE))
    if (kept.revision !== snapshot.revision) throw new Error(`Notebook index: ${folder} holds ${rev12(kept.revision)}, not ${rev12(snapshot.revision)}`)
    return { folder, revision: snapshot.revision, already: true }
  }

  const actual = await snapshotInventory(live)
  const recorded = new Map(snapshot.files.map(file => [file.path, file]))
  const differences = [
    ...actual.filter(file => recorded.get(file.path)?.sha256 !== file.sha256).map(file => recorded.has(file.path) ? `changed ${file.path}` : `extra ${file.path}`),
    ...snapshot.files.filter(file => !actual.some(other => other.path === file.path)).map(file => `missing ${file.path}`),
  ]
  if (differences.length) throw new Error(`Notebook index: ${SITE_DIR}/${path} does not match its snapshot record (${differences.length}: ${differences.slice(0, 6).join(', ')}${differences.length > 6 ? ', …' : ''}); nothing frozen`)

  const oldBase = readerBase(await readFile(join(live, 'app.html'), 'utf8'), `${SITE_DIR}/${path}`)
  if (!oldBase.endsWith(`/${path}/`)) throw new Error(`Notebook index: ${SITE_DIR}/${path}/app.html reads from ${oldBase}, which is not that folder's address; nothing frozen`)
  const newBase = `${oldBase.slice(0, -(path.length + 1))}${folder}/`
  const replacements = [[oldBase, newBase], [encodeURIComponent(oldBase), encodeURIComponent(newBase)]]

  await mkdir(dirname(into), { recursive: true })
  const staging = await mkdtemp(join(dirname(into), `.${rev12(snapshot.revision)}.staging-`))
  try {
    const leftovers = []
    for (const file of actual) {
      const target = join(staging, ...file.path.split('/'))
      await mkdir(dirname(target), { recursive: true })
      await cp(join(live, file.path), target)
      if (!TEXT_FILE.test(file.path)) continue
      const text = await readFile(target, 'utf8')
      if (file.path === 'app.html' || file.path.endsWith('.css')) {
        const rebased = replacements.reduce((value, [from, to]) => value.split(from).join(to), text)
        if (rebased !== text) await writeFile(target, rebased)
        if (replacements.some(([from]) => rebased.includes(from))) leftovers.push(file.path)
      } else if (replacements.some(([from]) => text.includes(from))) leftovers.push(file.path)
    }
    if (leftovers.length) throw new Error(`Notebook index: ${leftovers.join(', ')} in ${SITE_DIR}/${path} name ${oldBase} where freezing does not rewrite it; nothing frozen`)
    const files = await snapshotInventory(staging)
    const record = { ...snapshot, files, rootSha256: sha256(JSON.stringify(files)) }
    await writeFile(join(staging, PAPER_SNAPSHOT_FILE), `${JSON.stringify(record, null, 2)}\n`)
    await rename(staging, into)
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
  return { folder, revision: snapshot.revision, basePath: newBase, already: false }
}

// ── Staging the index page ───────────────────────────────────────────────

/** The one address the papers are served under, e.g. `/notebook/`. */
export async function siteBasePath(repo) {
  const config = await readConfig(repo)
  const bases = new Set()
  for (const paper of config.papers) {
    const base = readerBase(await readFile(join(repo, SITE_DIR, paper.path, 'app.html'), 'utf8'), `${SITE_DIR}/${paper.path}`)
    if (!base.endsWith(`/${paper.path}/`)) throw new Error(`Notebook index: ${SITE_DIR}/${paper.path}/app.html reads from ${base}, not from its own folder`)
    bases.add(base.slice(0, -(paper.path.length + 1)))
  }
  if (bases.size !== 1) throw new Error(`Notebook index: the papers are served under ${bases.size} different addresses (${[...bases].join(', ')})`)
  return [...bases][0]
}

/**
 * Put the built index and compare pages at the site root, with the built
 * files they reach under `assets/`, addressed from `basePath`. The index's
 * data must already be written. Existing files under `assets/` are left; a
 * paper folder's own copy of the reader is separate and untouched.
 */
export async function stageIndexPages({ repo, distDir, basePath }) {
  if (typeof basePath !== 'string' || !basePath.startsWith('/') || !basePath.endsWith('/')) throw new Error(`Notebook index: the site address must be an absolute path ending in /, got ${JSON.stringify(basePath)}`)
  await readConfig(repo)
  const siteDir = join(repo, SITE_DIR)
  if (!existsSync(join(siteDir, INDEX_DATA_FILE))) throw new Error(`Notebook index: ${SITE_DIR}/${INDEX_DATA_FILE} is missing; write the index data first`)
  const assets = new Set()
  const shells = []
  for (const [built, staged] of INDEX_SHELLS) {
    const source = join(distDir, built)
    if (!existsSync(source)) throw new Error(`Notebook index: ${distDir} holds no ${built}; build the client with the notebook inputs first`)
    for (const path of await readerClosure(distDir, source, () => false, basePath)) assets.add(path)
    // Vite injects the build machine's app endpoints into every entry page.
    // The static index and comparison page read only the published files.
    const html = (await readFile(source, 'utf8')).replace(/<script>\s*window\.__TLDA_CONFIG__\s*=.*?<\/script>\s*/gs, '')
    if (html.includes('__TLDA_CONFIG__')) throw new Error(`${source} still contains the build machine's app configuration, so the notebook pages were not staged`)
    shells.push({ html, staged })
  }
  await stageReaderAssets({ assets, distDir, staging: siteDir, basePath })
  for (const { html, staged } of shells) {
    const rebased = html.replace(/(\b(?:src|href)\s*=\s*)(["'])\/(?!\/)([^"']*)\2/gi, (whole, attribute, quote, reference) =>
      reference.startsWith(basePath.slice(1)) ? whole : `${attribute}${quote}${basePath}${reference}${quote}`)
    await writeFile(join(siteDir, staged), rebased)
  }
  return { pages: shells.map(shell => shell.staged), assets: [...assets].sort() }
}
