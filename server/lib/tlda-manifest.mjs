import { existsSync, readFileSync, readdirSync } from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'

const DEFAULT_WIDTH = 1041
const DEFAULT_HEIGHT = 1200

export const BOOK_MANIFEST_FILES = ['tlda-manifest.json', 'halfass-manifest.json']
export const BOOK_MANIFEST_KIND_BY_FILE = {
  'tlda-manifest.json': 'tlda',
  'halfass-manifest.json': 'halfass-book',
}
const SUPPORTED_MANIFEST_KINDS = new Set(Object.values(BOOK_MANIFEST_KIND_BY_FILE))
const SUPPORTED_SOURCE_FORMATS = new Set(['qmd', 'md', 'ipynb'])

function normalizedRelativePath(value, field, manifestLabel) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Invalid ${manifestLabel}: ${field} must be a non-empty relative path`)
  }
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '')
  if (isAbsolute(normalized) || normalized.split('/').includes('..')) {
    throw new Error(`Invalid ${manifestLabel}: ${field} must stay inside the project`)
  }
  return normalized
}

export function pageInfoFromTldaManifest(manifest, { prefix = '', expectedKind = null, manifestLabel = 'tlda-manifest.json' } = {}) {
  const validKind = expectedKind
    ? manifest?.kind === expectedKind
    : SUPPORTED_MANIFEST_KINDS.has(manifest?.kind)
  if (manifest?.version !== 1 || !validKind || !Array.isArray(manifest.pages)) {
    const kindExpectation = expectedKind ? `kind "${expectedKind}"` : 'kind "tlda" or "halfass-book"'
    throw new Error(`Invalid ${manifestLabel}: expected version 1, ${kindExpectation}, and a pages array`)
  }
  return manifest.pages.map((page, index) => {
    if (!page || typeof page !== 'object') {
      throw new Error(`Invalid ${manifestLabel}: pages[${index}] must be an object`)
    }
    const file = normalizedRelativePath(page.file, `pages[${index}].file`, manifestLabel)
    if (!/\.html?$/i.test(file)) {
      throw new Error(`Invalid ${manifestLabel}: pages[${index}].file must be HTML`)
    }
    if (typeof page.title !== 'string' || !page.title.trim()) {
      throw new Error(`Invalid ${manifestLabel}: pages[${index}].title must be non-empty`)
    }
    const sourceFile = normalizedRelativePath(page.source?.file, `pages[${index}].source.file`, manifestLabel)
    const sourceFormat = page.source?.format
    const formatOk = manifest.kind === 'tlda'
      ? sourceFormat === 'qmd'
      : SUPPORTED_SOURCE_FORMATS.has(sourceFormat)
    if (page.source?.type !== 'project-source' || !formatOk) {
      throw new Error(`Invalid ${manifestLabel}: pages[${index}].source must identify project qmd source`)
    }
    return {
      file: prefix ? `${prefix}/${file}` : file,
      width: Number.isFinite(page.width) && page.width > 0 ? page.width : DEFAULT_WIDTH,
      height: Number.isFinite(page.height) && page.height > 0 ? page.height : DEFAULT_HEIGHT,
      title: page.title.trim(),
      format: sourceFormat,
      source: { type: 'project-source', format: sourceFormat, file: sourceFile },
    }
  })
}

/**
 * Every book manifest (`tlda-manifest.json` or `halfass-manifest.json`) under
 * `root`, in no particular order.
 *
 * Separate from `findTldaManifest` because a caller that RENDERS can create a
 * second one and needs to know which manifests it made, rather than only
 * learning afterwards that there is more than one.
 */
export function findTldaManifests(root) {
  const found = []
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (BOOK_MANIFEST_FILES.includes(entry.name)) found.push(path)
    }
  }
  visit(root)
  return found
}

export function findTldaManifest(root) {
  const found = findTldaManifests(root)
  if (found.length > 1) {
    const names = new Set(found.map(path => basename(path)))
    const label = names.size === 1 ? [...names][0] : `book manifest (${BOOK_MANIFEST_FILES.join(' / ')})`
    throw new Error(`Multiple ${label} files found: ${found.map(path => relative(root, path)).join(', ')}`)
  }
  return found[0] || null
}

export function readTldaManifest(root) {
  const path = findTldaManifest(root)
  if (!path) return null
  const manifestDir = dirname(path)
  const manifestName = basename(path)
  const expectedKind = BOOK_MANIFEST_KIND_BY_FILE[manifestName] || null
  const prefix = relative(root, manifestDir).replace(/\\/g, '/')
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  const pageInfo = pageInfoFromTldaManifest(parsed, {
    prefix,
    expectedKind,
    manifestLabel: manifestName,
  })
  for (const page of pageInfo) {
    const pagePath = resolve(root, page.file)
    if (!existsSync(pagePath) || !pagePath.startsWith(`${resolve(root)}/`)) {
      throw new Error(`Invalid ${manifestName}: rendered page not found: ${page.file}`)
    }
  }
  return { path, kind: parsed.kind, pageInfo }
}
