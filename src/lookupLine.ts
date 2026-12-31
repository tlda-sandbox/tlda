import type { LookupData, LookupEntry } from './synctexLookup'

function normalizeTexPath(path: string | null | undefined): string {
  return String(path || '').trim().replace(/^\.\//, '')
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx >= 0 ? path.slice(idx + 1) : path
}

/**
 * All source files belonging to a single unmerged TeX lookup (its root
 * `meta.texFile`, declared `meta.inputFiles`, and any `file:line` keys).
 */
export function collectTexLookupDocumentFiles(lookup: LookupData | null | undefined): string[] {
  if (!lookup) return []
  const files = new Set<string>()
  const own = normalizeTexPath(lookup.meta?.texFile)
  if (own) files.add(own)
  for (const input of lookup.meta?.inputFiles || []) {
    const norm = normalizeTexPath(input)
    if (norm) files.add(norm)
  }
  for (const key of Object.keys(lookup.lines || {})) {
    const colon = key.indexOf(':')
    if (colon > 0) {
      const norm = normalizeTexPath(key.slice(0, colon))
      if (norm) files.add(norm)
    }
  }
  return [...files]
}

function groupContainsTexFile(group: string[], candidate: string, allGroups: string[][]): boolean {
  if (group.includes(candidate)) return true
  // Only allow bare SyncTeX basenames (`intro.tex`) to match a unique subpath (`sections/intro.tex`);
  // a directory-qualified candidate (`notes/intro.tex`, `notes/main.tex`) requires exact membership.
  if (candidate.includes('/')) return false
  const base = basenameOf(candidate)
  if (!base) return false
  const matchingEntries = allGroups.flat().filter(entry => entry === candidate || basenameOf(entry) === base)
  const distinctEntries = new Set(matchingEntries)
  if (distinctEntries.size !== 1) return false
  return group.some(entry => basenameOf(entry) === base)
}

/**
 * True when `fileA` and `fileB` belong to the same TeX document (a root and
 * its `\input`/`\include` graph), false for separate TeX targets or side files.
 */
export function filesShareTexDocument(
  lookup: LookupData | null | undefined,
  fileA: string | null | undefined,
  fileB: string | null | undefined,
): boolean {
  const a = normalizeTexPath(fileA)
  const b = normalizeTexPath(fileB)
  if (!a || !b) return false
  if (a === b) return true
  if (!lookup) return false
  const groups = lookup.meta?.documentFileGroups?.length
    ? lookup.meta.documentFileGroups.map(group => group.map(normalizeTexPath).filter(Boolean))
    : [collectTexLookupDocumentFiles(lookup)]
  return groups.some(group => groupContainsTexFile(group, a, groups) && groupContainsTexFile(group, b, groups))
}

/**
 * A line's entry, by its bare key (one document) or qualified with a file (a
 * merged project lookup, where every key names its file). A bare reference
 * means the lookup's own document, the first one merged.
 */
export function lookupLineEntry(lookup: LookupData, line: number, file?: string | null): LookupEntry | undefined {
  const own = String(file || lookup.meta?.texFile || '').replace(/^\.\//, '')
  return lookup.lines[String(line)] ?? (own ? lookup.lines[`${own}:${line}`] : undefined)
}

/**
 * The lookup with every file named by its path in the project. SyncTeX leaves
 * `intro.tex` for `sections/intro.tex`, so a place in a file kept in a folder
 * matched nothing. A name that two files share stays as it is.
 */
export function withProjectPaths(lookup: LookupData, projectFiles: string[]): LookupData {
  const paths = new Map<string, string | null>()
  for (const path of projectFiles) paths.set(basenameOf(path), paths.has(basenameOf(path)) ? null : path)
  const place = (file: string) => (!file || file.includes('/') || projectFiles.includes(file) ? file : paths.get(file) || file)
  const { meta } = lookup
  return {
    meta: {
      ...meta,
      texFile: place(normalizeTexPath(meta?.texFile)),
      inputFiles: meta?.inputFiles?.map(file => place(normalizeTexPath(file))),
      documentFileGroups: meta?.documentFileGroups?.map(group => group.map(file => place(normalizeTexPath(file)))),
    },
    lines: Object.fromEntries(Object.entries(lookup.lines || {}).map(([key, entry]) => {
      const colon = key.indexOf(':')
      return [colon > 0 ? place(normalizeTexPath(key.slice(0, colon))) + key.slice(colon) : key, entry]
    })),
  }
}
