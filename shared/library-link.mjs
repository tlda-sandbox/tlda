// The link that opens a Library source file (and optionally focuses one item):
//   /?project=NAME&library=FILE[#ID]
// FILE is a project-relative .md, .markdown, or .qmd path (including scratch/).

function isSafeRelativeFile(file) {
  return typeof file === 'string'
    && file.length > 0
    && !/[\\\0\r\n]/.test(file)
    && !/^[a-z]:\//i.test(file)
    && !file.startsWith('/')
    && !file.split('/').some(part => !part || part === '.' || part === '..')
}

export function isLibrarySourceExtension(file) {
  return /\.(?:qmd|md|markdown)$/i.test(String(file || ''))
}

export function isLibraryCandidateFile(file) {
  if (!isSafeRelativeFile(file) || !isLibrarySourceExtension(file)) return false
  const parts = file.split('/')
  if (parts.slice(0, -1).some(dir => /^(?:\.|_output$|_site$|_book$|_freeze$|_extensions$|site_libs$|node_modules$)|_(?:files|cache)$/.test(dir))) {
    return false
  }
  return true
}

/**
 * Pick the default offstage library file for a project when `sourceFile` is empty.
 * Decks preserve exact existing single-`.qmd` behavior by returning `hostDeckFile`.
 */
export function pickDefaultLibraryFile(files, hostDeckFile = '', isDeck = false) {
  if (isDeck && hostDeckFile) return hostDeckFile.replace(/^\.\//, '')
  const candidates = (Array.isArray(files) ? files : [])
    .map(f => String(f || '').replace(/^\.\//, ''))
    .filter(isLibraryCandidateFile)
    .sort((a, b) => a.localeCompare(b))
  const exactRoot = candidates.find(f => /^library\.(?:md|markdown|qmd)$/i.test(f))
  if (exactRoot) return exactRoot
  const dottedSibling = candidates.find(f => /(?:^|\/)[^/]+\.library\.(?:md|markdown|qmd)$/i.test(f))
  if (dottedSibling) return dottedSibling
  const namedLibrary = candidates.find(f => /(?:^|\/)library\.(?:md|markdown|qmd)$/i.test(f))
  if (namedLibrary) return namedLibrary
  const scratchLibrary = candidates.find(f => /^scratch\/.*library.*\.(?:md|markdown|qmd)$/i.test(f))
  if (scratchLibrary) return scratchLibrary
  return ''
}

/**
 * @param {string} href
 * @param {string} base
 * @returns {{ project: string, file: string, itemId: string | null } | null}
 */
export function libraryLinkTarget(href, base) {
  let url
  let origin
  try {
    url = new URL(href, base)
    origin = new URL(base).origin
  } catch {
    return null
  }
  const project = url.searchParams.get('project')
  const file = url.searchParams.get('library')
  if (url.origin !== origin || url.pathname !== '/' || !project || !isSafeRelativeFile(file) || !isLibrarySourceExtension(file)) {
    return null
  }
  const rawHash = url.hash ? url.hash.slice(1) : ''
  let itemId = null
  if (rawHash) {
    try {
      itemId = decodeURIComponent(rawHash).trim() || null
    } catch {
      itemId = rawHash.trim() || null
    }
  }
  return { project, file, itemId }
}

/**
 * @param {{ project: string, file: string, itemId?: string | null }} input
 */
export function buildLibraryLinkHref({ project, file, itemId = null }) {
  const params = new URLSearchParams()
  params.set('project', String(project || ''))
  params.set('library', String(file || '').replace(/^\.\//, ''))
  const hash = itemId ? `#${encodeURIComponent(String(itemId))}` : ''
  return `/?${params.toString()}${hash}`
}
