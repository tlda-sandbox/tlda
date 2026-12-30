import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, posix } from 'node:path'
import MarkdownIt from 'markdown-it'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig } from '../../shared/quarto-project-config.mjs'
import { boundProjectSet, deriveBookCollections, hasRetainedBookPage, resolveBookMember, retainedArchivedBookPage } from './book-collections.mjs'
import { listProjects, readProject, readQuartoConfigAtRevision, sourceLifecycleStore } from './project-store.mjs'
import { projectRevisionStatus } from './source-lifecycle.mjs'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { resolveContainedPath } from './path-containment.mjs'

const markdown = new MarkdownIt()
const NATIVE_METADATA_KEYS = ['title', 'number-sections', 'number-offset', 'output-file']
// Not a Quarto key: the course's release mark, which a book's own pre-render
// reads to decide whether to link a member (qtm285's `generate-index.py`
// withholds every schedule link whose document lacks `ready: true`). An absent
// member is present in the render only as this stand-in, so without the mark
// it reads as never released -- measured 2026-11-06 on `index`: Homework 6,
// an active item on its own branch, could not be linked however it was
// marked. Carried as authored; an unmarked member stays unmarked.
const RELEASE_METADATA_KEYS = ['ready']

function checkedPath(path) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\')
      || path.includes('\0') || posix.normalize(path) !== path || path.split('/').includes('..')) {
    throw new Error(`[quarto] invalid book metadata path ${JSON.stringify(path)}`)
  }
  return path
}

/** Only the native book index's title/heading/numbering/target inputs and the release mark, never a lesson body. */
export function bookRenderMetadata(source, label) {
  const text = String(source)
  const front = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/)
  const authored = front ? parseYaml(front[1]) : {}
  const metadata = {}
  for (const key of [...NATIVE_METADATA_KEYS, ...RELEASE_METADATA_KEYS]) {
    if (authored?.[key] !== undefined) metadata[key] = authored[key]
  }
  // A format-specific output-file is not a document-wide output-file. Preserve
  // the nesting, and omit all execution, includes and extension configuration.
  if (authored?.format && typeof authored.format === 'object') {
    for (const [format, options] of Object.entries(authored.format)) {
      const kept = Object.fromEntries(NATIVE_METADATA_KEYS
        .filter(key => options?.[key] !== undefined).map(key => [key, options[key]]))
      if (Object.keys(kept).length) (metadata.format ??= {})[format] = kept
    }
  }
  const body = front ? text.slice(front[0].length) : text
  const headingToken = markdown.parse(body, {}).find(token => token.type === 'heading_open' && token.tag === 'h1')
  const heading = headingToken ? body.split(/\r?\n/).slice(...headingToken.map).join('\n') : ''
  const titles = [metadata.title, ...Object.values(metadata.format || {}).map(options => options.title)]
  if (!titles.some(title => typeof title === 'string' && title.trim()) && !heading) {
    throw new Error(`[quarto] ${label}: accepted source has no readable title or first H1 for native book metadata`)
  }
  return { metadata, heading }
}

/** Server-side read, bound by the RPC relay to this carrier's build job. */
export async function readLinkedBookRenderMetadata(name, sourceRevision, paths, { primary: primaryOverride } = {}) {
  if (!Array.isArray(paths)) throw new Error(`[quarto] ${name}: book metadata paths must be an array`)
  if (!paths.length) return []
  const lifecycle = await sourceLifecycleStore(name)
  const config = await readQuartoConfigAtRevision(name, sourceRevision)
  const members = new Set(bookRootsFrom(config?.parsed))
  const project = await readProject(name)
  const row = lifecycle.listRevisionLifecycles(name).find(row => row.sourceRevision === sourceRevision)
  const declared = row?.liveRoots ?? (project.documentRoots || [])
  const normalizeRoot = entry => String(typeof entry === 'string' ? entry : entry?.path || '').replace(/\\/g, '/').replace(/^\.?\/+/, '')
  const normalizedRoots = [...new Set(declared.map(normalizeRoot).filter(Boolean))]
  const roots = new Set(normalizedRoots)
  const qmdRoots = normalizedRoots.filter(root => /\.qmd$/i.test(root))
  const bookCandidateRoots = qmdRoots.length ? qmdRoots : normalizedRoots
  const meta = await (await lifecycle.gitRepository()).readCommitMeta(sourceRevision)
  const buildTree = parseBuildTreeTrailer(meta?.message)
  const revision = buildTree && await lifecycle.readRevision(buildTree)
  if (!revision) throw new Error(`[quarto] ${name} at ${sourceRevision}: named build tree is unavailable for book metadata`)
  const present = new Set(revision.files.map(entry => entry.path))
  for (const path of paths) {
    checkedPath(path)
    if (!members.has(path) || roots.has(path) || present.has(path)) {
      throw new Error(`[quarto] ${name} at ${sourceRevision}: ${path} is not an absent, independently linked book member`)
    }
  }
  let primary = null
  const resolvePrimary = async () => {
    primary ??= (await deriveBookCollections({ primary: primaryOverride })).collections.find(collection => collection.primary) || { members: [] }
    return primary
  }
  // An unlisted Quarto document inside a book repo (e.g. a homework absent from
  // `_quarto.yml`'s `book.chapters`) would otherwise fall through into the
  // non-member path below, behave like a competing book owner, and fail with a
  // confusing error about an unrelated completed book member. Refuse explicitly
  // while leaving the primary book owner and listed book members unaffected.
  const unlistedInConfig = members.size > 0 ? bookCandidateRoots.filter(root => !members.has(root)) : []
  if (unlistedInConfig.length) {
    const book = await resolvePrimary()
    if (name !== book.owner) {
      const configName = config?.rel || '_quarto.yml'
      const configLabel = configName === '_quarto.yml' ? '_quarto.yml' : `${configName} (_quarto.yml)`
      const pathsText = unlistedInConfig.join(', ')
      const verb = unlistedInConfig.length === 1 ? 'is' : 'are'
      const countLabel = `${members.size} ${members.size === 1 ? 'entry' : 'entries'}`
      throw new Error(
        `[quarto] ${name} at ${sourceRevision}: ${pathsText} ${verb} not listed in ${configLabel} `
        + `(book.chapters has ${countLabel} at ${config?.configRevision || sourceRevision}), `
        + `so ${name} cannot render as a member of this Quarto book. `
        + `Add ${pathsText} to book.chapters in ${configLabel}, or configure it outside the book `
        + '(for example as a RevealJS deck or in _quarto-supplemental.yml).',
      )
    }
  }
  const records = new Map((await listProjects()).map(record => [record.name, record]))
  const boundProjects = boundProjectSet()
  const result = []
  for (const path of new Set(paths)) {
    let member = resolveBookMember(path, { records, boundProjects })
    // The book itself, or a project in it such as its index.
    const inPrimaryBook = async () => {
      const book = await resolvePrimary()
      return name === book.owner || book.members.some(entry => entry.name === name && entry.state === 'linked')
    }
    if (member.record?.archived && member.record.completedBook) {
      const book = await resolvePrimary()
      if (await inPrimaryBook() && book.members.some(entry => entry.item === path && entry.name === member.name && entry.completed)) {
        member = resolveBookMember(path, { records, boundProjects, owner: book.owner, primary: book.owner })
      }
    }
    // The primary book's projects can still render a released page after archival.
    // Only its metadata survives here. Archive still removes the project
    // from navigation and the release mark must be explicit in the source.
    const archivedPage = Boolean(retainedArchivedBookPage(member, path)) && await inPrimaryBook()
    // A closed editing checkout retains its page and accepted source. The
    // member's own root identity and accepted revision supply this metadata;
    // a machine-local checkout binding supplies neither.
    if (!archivedPage && (member.state !== 'linked'
      || (!boundProjects?.has(member.name) && !hasRetainedBookPage(member.name, path)))) {
      // Fallback for an unlinked book member (`no-project`): if the caller
      // belongs to the primary book (and is not the owner itself), read the
      // stand-in metadata from `primary.owner`'s accepted revision/build tree.
      const archivedMatch = [...records.values()].some(record => record.archived && !record.completedBook
        && (record.documentRoots || []).some(root => (typeof root === 'string' ? root : root?.path) === path))
      if (member.state === 'no-project' && !member.record?.archived && !archivedMatch) {
        const book = await resolvePrimary()
        const callerInPrimary = Boolean(book.owner) && book.owner !== name
          && book.members.some(entry => entry.name === name && entry.state === 'linked')
        if (callerInPrimary) {
          const ownerStore = await sourceLifecycleStore(book.owner)
          const ownerAccepted = projectRevisionStatus(ownerStore.listRevisionLifecycles(book.owner)).sourceRevision
          const ownerMeta = ownerAccepted && (await (await ownerStore.gitRepository()).readCommitMeta(ownerAccepted))
          const ownerBuildTree = parseBuildTreeTrailer(ownerMeta?.message)
          const ownerSource = (ownerAccepted && (await ownerStore.readRevisionFiles(ownerAccepted, [path])).get(path))
            || (ownerBuildTree && (await ownerStore.readRevisionFiles(ownerBuildTree, [path])).get(path))
          if (ownerSource) {
            result.push({
              path,
              project: book.owner,
              sourceRevision: ownerAccepted,
              ...bookRenderMetadata(ownerSource.toString('utf8'), `${book.owner} at ${ownerAccepted}`),
            })
            continue
          }
        }
      }
      // If the project added its root only in its own branch's `_quarto.yml`
      // without being listed in the primary book's `_quarto.yml`, name the
      // missing primary-book listing rather than blaming an unrelated completed
      // or archived book member. Competing book carriers (whose root IS in the
      // primary book's chapters, such as `index.qmd`) keep the existing refusal.
      const book = await resolvePrimary()
      if (book.owner && book.owner !== name && bookCandidateRoots.length) {
        const primaryItems = new Set((book.members || []).map(entry => entry.item))
        const unlistedInPrimary = bookCandidateRoots.filter(root => !primaryItems.has(root))
        if (unlistedInPrimary.length && primaryItems.has(path)) {
          const pathsText = unlistedInPrimary.join(', ')
          const verb = unlistedInPrimary.length === 1 ? 'is' : 'are'
          throw new Error(
            `[quarto] ${name} at ${sourceRevision}: ${pathsText} ${verb} not listed in primary book ${book.owner}'s _quarto.yml `
            + `(book.chapters at ${book.manifestConfigRevision || book.manifestRev}), `
            + `so ${name} cannot resolve primary-book member metadata for ${path} (member state: ${member.state}). `
            + `Add ${pathsText} to book.chapters in ${book.owner}'s _quarto.yml (or merge ${name} into main) and rebuild.`,
          )
        }
      }
      throw new Error(`[quarto] ${name}: ${path} has no readable, root-matching linked project (${member.state})`)
    }
    const memberStore = await sourceLifecycleStore(member.name)
    const accepted = projectRevisionStatus(memberStore.listRevisionLifecycles(member.name)).sourceRevision
    const source = accepted && (await memberStore.readRevisionFiles(accepted, [path])).get(path)
    if (!source) throw new Error(`[quarto] ${name}: ${member.name}/${path} accepted metadata is unavailable at ${accepted || 'no accepted revision'}`)
    const input = bookRenderMetadata(source.toString('utf8'), `${member.name} at ${accepted}`)
    if (archivedPage && input.metadata.ready !== true) {
      throw new Error(`[quarto] ${name}: ${path} has no readable, root-matching linked project (no-project). Archived ${member.name} at ${accepted} lacks ready: true`)
    }
    result.push({ path, project: member.name, sourceRevision: accepted, ...input })
  }
  return result
}

/** Render-only files. Every exit removes them before staging or source publication. */
export async function withBookRenderMetadata(projectDir, declaredRoots, inputs, render) {
  if (!inputs.length) return render()
  const config = findQuartoProjectConfigSync(projectDir, { eligible: isAnyProjectConfig, fallback: true })
  const members = new Set(bookRootsFrom(config?.parsed))
  const created = []
  try {
    for (const input of inputs) {
      const path = checkedPath(input.path)
      if (!members.has(path) || declaredRoots.includes(path)) {
        throw new Error(`[quarto] ${path}: metadata cannot replace a declared/compiled root or an undeclared member`)
      }
      const full = resolveContainedPath(projectDir, path)
      if (existsSync(full)) throw new Error(`[quarto] ${path}: refusing to replace existing source with book metadata`)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, `---\n${stringifyYaml(input.metadata)}---\n${input.heading || ''}\n`, { flag: 'wx' })
      created.push(full)
    }
    return await render()
  } finally {
    const failures = []
    for (const path of created) {
      try { rmSync(path) } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError(failures, `[quarto] failed to remove temporary book metadata: ${failures.map(error => error.message).join('; ')}`)
  }
}
