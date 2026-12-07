import { parseQmdReferences } from './classroom-submission.mjs'

export const FRONT_MATTER_BLOCK = /^---\r?\n([\s\S]*?)\r?\n---/
const R_SOURCE_CALL = /(?:^|[^\w.])source\s*\(\s*(['"])([^'"]+)\1/g
const R_READ_CSV_CALL = /(?:^|[^\w.])read\.csv\s*\(\s*(?:file\s*=\s*)?(['"])([^'"]+)\1/g
const R_CHUNK_OPEN = /^```\{r[^}]*\}\s*$/
const R_CHUNK_CLOSE = /^```\s*$/
const EVAL_FALSE = /^#\|\s*eval\s*:\s*false/i

function unquoteScalar(raw) {
  const s = String(raw || '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim()
  }
  return s
}

// File paths a document's front matter names for the render header. Supports
// inline values, plain path items (`- macros.html`), and mapping items
// (`- file: macros.html` / `file: macros.html`), even when interleaved with
// multi-line inline `text:` blocks.
export function frontMatterHeaderFiles(text) {
  const fm = String(text || '').match(FRONT_MATTER_BLOCK)?.[1]
  if (!fm) return []
  const files = []
  let inHeaderIndent = null
  let inTextIndent = null
  for (const line of fm.split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue
    const indent = line.length - line.trimStart().length
    const trimmed = line.trimStart()
    if (inTextIndent !== null) {
      if (indent > inTextIndent) continue
      inTextIndent = null
    }
    if (inHeaderIndent !== null && indent <= inHeaderIndent) {
      inHeaderIndent = null
    }
    const headerStart = trimmed.match(/^include-in-header\s*:\s*(.*)$/)
    if (headerStart) {
      const rest = headerStart[1].trim()
      if (!rest) {
        inHeaderIndent = indent
      } else if (rest.startsWith('[') && rest.endsWith(']')) {
        for (const entry of rest.slice(1, -1).split(',')) {
          const ref = unquoteScalar(entry)
          if (ref && !ref.includes(':') && !ref.startsWith('{')) files.push(ref)
        }
      } else {
        const ref = unquoteScalar(rest)
        if (ref && !ref.includes(':') && !ref.startsWith('{')) files.push(ref)
      }
      continue
    }
    if (inHeaderIndent === null) continue
    const textStart = trimmed.match(/^(?:-\s+)?text\s*:\s*(.*)$/)
    if (textStart) {
      if (!textStart[1] || /^[|>][-+]?$/.test(textStart[1].trim())) {
        inTextIndent = indent
      }
      continue
    }
    const fileMapping = trimmed.match(/^(?:-\s+)?file\s*:\s*(.+)$/)
    if (fileMapping) {
      const ref = unquoteScalar(fileMapping[1])
      if (ref) files.push(ref)
      continue
    }
    const plainItem = trimmed.match(/^-\s+(.+)$/)
    if (plainItem) {
      const ref = unquoteScalar(plainItem[1])
      if (ref && !ref.includes(':') && !ref.startsWith('{')) files.push(ref)
    }
  }
  return files
}

// The selection one list.files call declares, or null when it declares
// anything beyond the named literals this loader models: only the directory
// itself may be positional, and pattern/recursive/all.files/ignore.case
// must be literal when present. A sourced directory loads through its full
// paths, so full.names must be literal TRUE; any other value resolves the
// listing's names beside the document instead. include.dirs and no.. do
// not change which files are selected and are accepted as declared.
function listFilesSelection(args) {
  const tokens = []
  let depth = 0
  let quoted = null
  let token = ''
  for (const ch of args) {
    if (quoted) { token += ch; if (ch === quoted) quoted = null; continue }
    if (ch === '"' || ch === "'") { quoted = ch; token += ch; continue }
    if (ch === '(') depth += 1
    if (ch === ')') depth -= 1
    if (ch === ',' && depth === 0) { tokens.push(token); token = ''; continue }
    token += ch
  }
  if (token.trim()) tokens.push(token)
  let patternText = null
  let ignoreCase = false
  let recursive = false
  let allFiles = false
  let fullNames = false
  for (const raw of tokens) {
    const named = raw.match(/^\s*([A-Za-z_.][\w.]*)\s*=\s*([\s\S]*?)\s*$/)
    if (!named) return null
    const [, name, value] = named
    if (name === 'include.dirs' || name === 'no..') continue
    if (name === 'full.names') {
      if (!/^(?:TRUE|T)$/.test(value)) return null
      fullNames = true
      continue
    }
    if (name === 'pattern') {
      const literal = value.match(/^(['"])(.*)\1$/)?.[2]
      if (literal === undefined) return null
      patternText = literal
      continue
    }
    if (name === 'recursive' || name === 'all.files' || name === 'ignore.case') {
      if (!/^(?:TRUE|T|FALSE|F)$/.test(value)) return null
      const flag = value === 'TRUE' || value === 'T'
      if (name === 'recursive') recursive = flag
      else if (name === 'all.files') allFiles = flag
      else ignoreCase = flag
      continue
    }
    return null
  }
  if (!fullNames) return null
  let pattern = null
  if (patternText !== null) {
    try { pattern = new RegExp(patternText, ignoreCase ? 'i' : '') } catch { return null }
  }
  return { pattern, recursive, allFiles }
}

// Preserve offsets while excluding quoted text and comments from call sites.
// Quote state spans lines in the same R chunk.
function rCodeMask(line, state) {
  let mask = ''
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (state.quote) {
      mask += ' '
      if (state.escaped) state.escaped = false
      else if (ch === '\\') state.escaped = true
      else if (ch === state.quote) state.quote = null
    } else if (ch === '#') {
      mask += ' '.repeat(line.length - i)
      break
    } else if (ch === '"' || ch === "'" || ch === '`') {
      state.quote = ch
      mask += ' '
    } else mask += ch
  }
  // A trailing escape consumed the line break, not the next line's first char.
  state.escaped = false
  return mask
}

// Literal paths R chunks load: sourced files, CSV inputs, and list.files directories
// whose listing actually flows into source() — assigned (optionally through
// sort()) and later sourced directly or element-wise in a for loop, or
// listed inline in such a loop. An unsourced listing carries nothing, and a
// listing declaring a selection this loader does not model is skipped
// rather than read as the defaults. Literals only, like the sourced-file
// following elsewhere; computed paths are not resolved.
function rLiteralReferences(text) {
  const files = []
  const listings = []
  const sourced = []
  let inChunk = false
  let suppressed = false
  const csvLexical = { quote: null, escaped: false }
  let at = 0
  for (const line of text.split('\n')) {
    at += 1
    if (!inChunk) {
      if (R_CHUNK_OPEN.test(line)) {
        inChunk = true
        suppressed = false
        csvLexical.quote = null
        csvLexical.escaped = false
      }
      continue
    }
    if (R_CHUNK_CLOSE.test(line)) { inChunk = false; continue }
    if (EVAL_FALSE.test(line)) { suppressed = true; continue }
    if (suppressed) continue
    const csvCode = rCodeMask(line, csvLexical)
    for (const match of line.matchAll(R_READ_CSV_CALL)) {
      const callAt = match.index + match[0].indexOf('read.csv')
      if (csvCode.slice(callAt, callAt + 8) !== 'read.csv') continue
      const ref = match[2]
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) files.push(ref)
    }
    if (line.trimStart().startsWith('#')) continue
    for (const [, , ref] of line.matchAll(R_SOURCE_CALL)) files.push(ref)
    const loop = line.match(/\bfor\s*\(\s*([A-Za-z_.][\w.]*)\s+in\s+([A-Za-z_.][\w.]*)\s*\)/)
    for (const match of line.matchAll(/\bsource\s*\(\s*([A-Za-z_.][\w.]*)\s*\)/g)) {
      sourced.push({ variable: loop && match[1] === loop[1] ? loop[2] : match[1], at })
    }
    const assignment = line.match(/^\s*([A-Za-z_.][\w.]*)\s*(?:=|<-)\s*(?:sort\s*\(\s*)?list\.files\s*\(\s*(['"])([^'"]+)\2\s*(?:,([^)]*))?\)/)
    if (assignment) listings.push({ variable: assignment[1], dir: assignment[3], args: assignment[4] || '', at })
    const inline = line.match(/\bfor\s*\(\s*([A-Za-z_.][\w.]*)\s+in\s+list\.files\s*\(\s*(['"])([^'"]+)\2\s*(?:,([^)]*))?\)\s*\)\s*source\s*\(\s*\1\s*\)/)
    if (inline) listings.push({ variable: null, dir: inline[3], args: inline[4] || '', at })
  }
  const directories = []
  for (const listing of listings) {
    if (listing.variable !== null && !sourced.some(event => event.variable === listing.variable && event.at >= listing.at)) continue
    const selection = listFilesSelection(listing.args)
    if (!selection) continue
    directories.push({ dir: listing.dir, ...selection })
  }
  return { files, directories }
}

// Every file one document names that a handout derived from it needs beside
// it: the images and includes of its prose, its declared filters and header
// files, and the literal paths its R chunks load. Handout derivation carries
// these, and classroom setup stages them into the source project the
// derivation later reads, so both follow this one reading.
export function handoutDocumentReferences(text) {
  const { images, includes, filters } = parseQmdReferences(text)
  const r = rLiteralReferences(text)
  return { images, includes, filters, headers: frontMatterHeaderFiles(text), rFiles: r.files, rDirectories: r.directories }
}
