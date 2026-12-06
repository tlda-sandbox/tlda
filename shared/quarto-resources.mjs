import { posix } from 'node:path'

const VFS_SCRIPT_RE = /<script\b[^>]*\btype\s*=\s*(?:"vfs-file"|'vfs-file')[^>]*>([\s\S]*?)<\/script>/gi
const EXTERNAL_REF_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i

export function isExternalResourceRef(ref) {
  return EXTERNAL_REF_RE.test(String(ref || '').trim())
}

function flattenResourceStrings(value, out) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed) out.push(trimmed)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) flattenResourceStrings(item, out)
  }
}

/**
 * Extract relative resource paths from `r-wasm/live`'s `<script type="vfs-file">`
 * base64 JSON payload(s) embedded in rendered HTML.
 */
export function extractVfsResourcesFromHtml(html) {
  const out = []
  const seen = new Set()
  VFS_SCRIPT_RE.lastIndex = 0
  let match
  while ((match = VFS_SCRIPT_RE.exec(String(html || '')))) {
    const encoded = match[1].replace(/\s+/g, '')
    if (!encoded) continue
    let parsed
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
    } catch {
      continue
    }
    const items = []
    flattenResourceStrings(parsed, items)
    for (const item of items) {
      if (seen.has(item)) continue
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

/**
 * Extract declared document/WebR/Pyodide resource entries from parsed YAML
 * front matter or `_metadata.yml`. `project.resources` is intentionally
 * excluded: project-level publication copies stay with the course config.
 */
export function declaredResourcesFromMetadata(metadata) {
  const specific = []
  const general = []
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return { specific, general }
  }
  flattenResourceStrings(metadata.webr?.resources, specific)
  flattenResourceStrings(metadata.pyodide?.resources, specific)
  flattenResourceStrings(metadata.resources, general)
  if (metadata.format && typeof metadata.format === 'object' && !Array.isArray(metadata.format)) {
    for (const fmt of Object.values(metadata.format)) {
      if (!fmt || typeof fmt !== 'object' || Array.isArray(fmt)) continue
      flattenResourceStrings(fmt.webr?.resources, specific)
      flattenResourceStrings(fmt.pyodide?.resources, specific)
      flattenResourceStrings(fmt.resources, general)
    }
  }
  return {
    specific: [...new Set(specific)],
    general: [...new Set(general)],
  }
}

export function normalizePosixRel(rel) {
  const clean = posix.normalize(String(rel || '').replace(/\\/g, '/').replace(/^\.?\/+/, '').replace(/\/+$/, ''))
  return clean === '.' ? '' : clean
}

/**
 * True when `dirRel` is a broad directory (e.g. `resources: [data]`) that
 * already has narrower specific resources (e.g. `webr.resources: [data/ca.csv]`)
 * nested under it. Skipping the broad directory prevents duplicating unrelated
 * files from a shared data folder.
 */
export function isResourceDirCoveredBySpecific(dirRel, specificRels) {
  const dir = normalizePosixRel(dirRel)
  for (const item of specificRels) {
    const specific = normalizePosixRel(item)
    if (!specific) continue
    if (!dir || specific === dir || specific.startsWith(`${dir}/`)) return true
  }
  return false
}
