import { readFileSync, existsSync, readdirSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join, dirname, isAbsolute, posix } from 'node:path'
import { randomUUID } from 'node:crypto'
import { unzipSync } from 'fflate'
import { resolveContainedPath } from './path-containment.mjs'
import { projectRevisionStatus } from './project-revision-status.mjs'
import { normalizeDocumentManifest } from './document-manifest.mjs'
import { isSupportedRenderDependency } from '../../cli/lib/html-artifact-files.mjs'

const AUTHORED_SOURCE_RE = /\.(?:qmd|rmd|tex|ipynb)$/i

function listHtmlFiles(root, prefix = '') {
  if (!existsSync(root)) return []
  const found = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) found.push(...listHtmlFiles(join(root, entry.name), rel))
    else if (entry.isFile() && /\.html?$/i.test(entry.name)) found.push(rel)
  }
  return found.sort()
}

function solutionMetadataFiles(bookPageFile, title) {
  const page = { file: bookPageFile, width: 1041, height: 1000, format: 'html', title, variant: 'solutions' }
  const manifest = normalizeDocumentManifest({
    version: 1,
    kind: 'tlda-document',
    source: { format: 'html', renderer: 'identity' },
    document: { format: 'html' },
    pages: [page],
    assets: [],
    sourceMapping: 'none',
    view: {
      kind: 'html-pages',
      capabilities: { presentation: false, sourceMapping: false, searchableText: false },
    },
  })
  return { page, manifest }
}

/** Existing files, read in place. No project registration or source lifecycle. */
export function classroomFiles({ filesRoot, roomsRoot, store }) {
  for (const [key, value] of Object.entries({ filesRoot, roomsRoot })) {
    if (typeof value !== 'string' || !isAbsolute(value)) throw new Error(`${key} must be an explicit absolute storage directory`)
  }
  const documentName = name => {
    if (typeof name !== 'string' || !name || /[/\\\0]/.test(name) || name === '.' || name === '..') throw new Error('Invalid document name')
    return name
  }
  const projectDir = name => resolveContainedPath(filesRoot, documentName(name))
  const roomDirectory = room => resolveContainedPath(roomsRoot, documentName(String(room).replace(/^doc-/, '')))
  const readJson = (filename, missing = null) => {
    try { return JSON.parse(readFileSync(filename, 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return missing; throw error }
  }
  const knownDocument = name => !!store.submissionDocumentOwner(name)
    || store.assignmentsForHandoutDoc(name).length > 0
    || store.assignmentsForSolutionBearingDoc(name).some(assignment => assignment.solutionsDocKey === name)
  const readProject = name => {
    documentName(name)
    if (!knownDocument(name)) return null
    const received = store.submissionArtifact(name)
    if (received) return { name, title: received.title || name, format: 'html', buildStatus: 'success', received: true }
    return readJson(join(projectDir(name), 'project.json'))
  }
  const readPages = name => {
    const received = store.submissionArtifact(name)
    if (received) return [{ file: received.pagePath, width: 1041, height: 1000, format: 'html', title: received.title || name }]
    return readJson(join(projectDir(name), 'output', 'page-info.json'), [])
  }
  // Reads a private solution directory under filesRoot before it is linked to an assignment.
  const readSolutionProject = name => {
    try { documentName(name) } catch { return null }
    const dir = projectDir(name)
    if (!existsSync(dir)) return null
    const meta = readJson(join(dir, 'project.json'))
    const pages = readJson(join(dir, 'output', 'page-info.json'), null)
    const pageFiles = Array.isArray(meta?.pageFiles) && meta.pageFiles.length
      ? meta.pageFiles
      : Array.isArray(pages) && pages.length
        ? pages.map(page => page?.file).filter(Boolean)
        : listHtmlFiles(join(dir, 'output'))
    if (!meta && !pages && !pageFiles.length) return null
    return { ...(meta || {}), name, title: meta?.title || name, format: meta?.format || 'html', pageFiles }
  }
  const ensureSolutionMetadata = (name, bookPageFile, title = name) => {
    const dir = projectDir(name)
    const outputRoot = join(dir, 'output')
    const normalized = String(bookPageFile).replace(/^_book\//, '')
    const { page, manifest } = solutionMetadataFiles(normalized, title)
    if (!existsSync(join(outputRoot, 'page-info.json'))) {
      writeFileSync(join(outputRoot, 'page-info.json'), JSON.stringify([page], null, 2))
    }
    if (!existsSync(join(outputRoot, 'document-manifest.json'))) {
      writeFileSync(join(outputRoot, 'document-manifest.json'), JSON.stringify(manifest, null, 2))
    }
    if (!existsSync(join(dir, 'project.json'))) {
      writeFileSync(join(dir, 'project.json'), JSON.stringify({ name, title, format: 'html', pageFiles: [normalized] }, null, 2))
    }
  }
  const placeSolutionArchive = (name, archiveBytes, { title = name, pageFile = null } = {}) => {
    documentName(name)
    let entries
    try { entries = unzipSync(archiveBytes instanceof Uint8Array ? archiveBytes : new Uint8Array(archiveBytes)) }
    catch (error) { throw Object.assign(new Error(`Solution archive is not a valid ZIP: ${error.message}`), { status: 400 }) }
    const files = new Map()
    for (const [rawName, bytes] of Object.entries(entries)) {
      if (!rawName || rawName.endsWith('/') || rawName.startsWith('__MACOSX/')) continue
      if (rawName.includes('\\') || rawName.includes('\0') || rawName.startsWith('/')) {
        throw Object.assign(new Error(`Unsupported path in solution archive: ${rawName}`), { status: 400 })
      }
      const normalized = posix.normalize(rawName)
      if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
        throw Object.assign(new Error(`Unsupported path in solution archive: ${rawName}`), { status: 400 })
      }
      const base = posix.basename(normalized)
      if (base === '.DS_Store' || normalized.split('/').some(part => part === '.git')) continue
      if (AUTHORED_SOURCE_RE.test(normalized)) {
        throw Object.assign(new Error(`Solution archives must contain rendered HTML and assets, not authored source (${normalized})`), { status: 400 })
      }
      if (!isSupportedRenderDependency(normalized)) continue
      files.set(normalized, Buffer.from(bytes))
    }
    const htmlFiles = [...files.keys()].filter(file => /\.html?$/i.test(file)).sort()
    const topLevelHtml = htmlFiles.filter(file => !file.includes('/'))
    let bookPageFile = String(pageFile || '').trim().replace(/^_book\//, '')
    if (bookPageFile) {
      if (bookPageFile.startsWith('/') || bookPageFile.split('/').includes('..') || !/\.html?$/i.test(bookPageFile)) {
        throw Object.assign(new Error('bookPageFile must be a relative HTML path'), { status: 400 })
      }
      if (!files.has(bookPageFile)) {
        throw Object.assign(new Error(`"${bookPageFile}" was not found in the solution archive`), { status: 400, pages: htmlFiles })
      }
    } else if (htmlFiles.length === 1) {
      bookPageFile = htmlFiles[0]
    } else if (topLevelHtml.length === 1) {
      bookPageFile = topLevelHtml[0]
    } else {
      throw Object.assign(new Error(
        htmlFiles.length
          ? `Solution archive has ${htmlFiles.length} HTML pages; name one with --page / bookPageFile`
          : 'Solution archive contains no HTML page',
      ), { status: 400, pages: htmlFiles })
    }
    const dir = projectDir(name)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const stage = join(dir, `.output-stage-${randomUUID()}`)
    const outputRoot = join(dir, 'output')
    const previous = join(dir, `.output-prev-${randomUUID()}`)
    mkdirSync(stage, { recursive: true, mode: 0o700 })
    try {
      for (const [rel, bytes] of files) {
        const dest = resolveContainedPath(stage, rel)
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
        writeFileSync(dest, bytes, { mode: 0o600 })
      }
      const { page, manifest } = solutionMetadataFiles(bookPageFile, title)
      writeFileSync(join(stage, 'page-info.json'), JSON.stringify([page], null, 2), { mode: 0o600 })
      writeFileSync(join(stage, 'document-manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 })
      const hadOutput = existsSync(outputRoot)
      if (hadOutput) renameSync(outputRoot, previous)
      try {
        renameSync(stage, outputRoot)
      } catch (swapError) {
        if (hadOutput && existsSync(previous) && !existsSync(outputRoot)) renameSync(previous, outputRoot)
        throw swapError
      }
      if (hadOutput) rmSync(previous, { recursive: true, force: true })
      const projectTmp = join(dir, `.project-${randomUUID()}.json`)
      writeFileSync(projectTmp, JSON.stringify({ name, title, format: 'html', pageFiles: [bookPageFile] }, null, 2), { mode: 0o600 })
      renameSync(projectTmp, join(dir, 'project.json'))
    } catch (error) {
      rmSync(stage, { recursive: true, force: true })
      throw error
    }
    return { solutionsDocKey: name, bookPageFile, filesWritten: files.size }
  }
  const submissionBuild = name => {
    const project = readProject(name)
    if (!project) return { buildStatus: 'missing', buildAt: null }
    const journal = readJson(join(projectDir(name), '.source-lifecycle', 'operations.json'), {})
    const rows = Object.values(journal.revisionLifecycle || {}).filter(row => row?.project === name)
    const status = projectRevisionStatus(rows)
    return { buildStatus: status.status, buildAt: project.lastBuildSuccess || project.lastBuild || null }
  }
  return { filesRoot, roomsRoot, documentName, projectDir, roomDirectory, knownDocument, readProject, readPages,
    readSolutionProject, ensureSolutionMetadata, placeSolutionArchive,
    sourceDir: name => join(projectDir(name), 'source'), submissionBuild,
    hasToc: name => existsSync(join(projectDir(name), 'output', 'toc.json')) }
}
