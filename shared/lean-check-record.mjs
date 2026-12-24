// A Lean check record is evidence, never authority: what one real Lean run
// reported about the endpoints of a companion file's reading blocks. It is
// written beside the companion as `<companion>.lean-check.json` by the
// `scripts/lean-check.mjs` producer, and read by the paper's Lean reading
// metadata to show each attached claim's status.
//
// {
//   "version": 1, "toolchain": "leanprover/lean4:v4.x.y", "file": "<companion path>",
//   "sha256": "<sha256 of the companion bytes checked>", "revision": "<source revision, if known>",
//   "checkedAt": "<ISO time>", "ok": true, "error": "<first Lean error, with position>"?,
//   "endpoints": [ { "label": "<tex label>", "name": "<fully qualified decl>",
//     "statement": "<Lean's pretty-printed type>", "axioms": ["..."], "sorry": false,
//     "provedBy": "<fully qualified theorem proving a def endpoint>"?,
//     "error": "<first Lean error in this endpoint, with position>"?,
//     "mappings": [ { "project": "<project>", "label": "<its tex label>", "declaration": "<Lean name>"? } ]? } ],
//   "uses": { "edges": { "<decl>": ["<decl it rests on>", ...] }, "conclusions": { "<endpoint>": ["..."] }?,
//     "assumed": true?, "truncated": false }?
//   "notations": [ { "line": 1, "start": 0, "end": 1, "expansion": "<term>", "type": "<unfolded type>", "elaboratedType": "<type before unfolding>"?, "head": "<constant>"? } ]?
//   "aliasBodies": { "<fully qualified declaration>": "<Lean's pretty-printed unfolded body>" }?
//   "terms": { "texts": ["<term : type>", ...], "at": [[line, start, endLine, end, textIndex], ...] }?
// }
// Notation ranges use 1-based lines and 0-based UTF-16 columns, end exclusive.
//
// `terms` is the type of every term Lean elaborated in the companion, by
// source range, in the same positions: what a reader's hover shows. Each text
// is Lean's own hover line for the term (`row : (n : ℕ) → Row n Ω`, a
// constant's signature), with `⋯` for a term Lean's hover does not print or
// that is long. Ranges nest; the smallest one holding a position is its term.
// The same `{ texts, at }` may instead be kept apart from the record, as a
// terms document naming the bytes it read (`leanTermsText`); a reader takes
// either through `leanTermsOf`.
//
// `uses` is what Lean reported each endpoint's statement rests on among the
// project's own declarations (outside Lean, Std and Mathlib): a definition's
// type and value, a structure's constructor, a theorem's statement, never a
// proof. With `assumed`, an endpoint's own edges are what its statement
// assumes (binder types and premises) and `conclusions` lists what it
// concludes. It is evidence about the Lean side only and changes no status.
//
// An endpoint with `provedBy` is a `def` stating the claim as a proposition,
// in a block with a `-- proved by:` line. Lean verified that `provedBy`
// proves it: applied to the def's own parameters, with no hypothesis or
// instance the def does not state, the theorem closes the goal `<def> <params>`.
// Its `statement` and `axioms` are then the theorem's.
//
// `mappings` are the author's `-- uses:` lines in the block, copied as
// written. They say which claim of another project the author maps this
// claim onto; they are not evidence, carry no revision, and never change
// the endpoint's status.

// The axioms every classical Lean proof may use. Anything else an endpoint
// depends on is a named external input, shown as assumed.
export const STANDARD_AXIOMS = new Set(['propext', 'Classical.choice', 'Quot.sound'])
const SORRY = 'sorryAx'

import { maskLeanBlockComments, maskLeanNonCode } from './symbolic-reading.mjs'

const isString = value => typeof value === 'string'

/** The record, or `{ error }` naming what is wrong with it. */
export function parseLeanCheckRecord(text) {
  let record
  try { record = JSON.parse(text) } catch (error) { return { error: `not JSON: ${error.message}` } }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return { error: 'not an object' }
  if (record.version !== 1) return { error: `unsupported version ${JSON.stringify(record.version)}` }
  if (!isString(record.toolchain) || !record.toolchain) return { error: 'missing toolchain' }
  if (!isString(record.file) || !record.file) return { error: 'missing file' }
  if (!isString(record.sha256) || !/^[a-f0-9]{64}$/.test(record.sha256)) return { error: 'missing or malformed sha256' }
  if (typeof record.ok !== 'boolean') return { error: 'missing ok' }
  if (!Array.isArray(record.endpoints)) return { error: 'missing endpoints' }
  for (const [index, endpoint] of record.endpoints.entries()) {
    if (!endpoint || typeof endpoint !== 'object') return { error: `endpoint ${index} is not an object` }
    if (!isString(endpoint.label) || !endpoint.label) return { error: `endpoint ${index} has no label` }
    if (!isString(endpoint.name) || !endpoint.name) return { error: `endpoint ${index} has no name` }
    if (endpoint.axioms !== undefined && !(Array.isArray(endpoint.axioms) && endpoint.axioms.every(isString))) {
      return { error: `endpoint ${index} has malformed axioms` }
    }
    if (endpoint.provedBy !== undefined && !(isString(endpoint.provedBy) && endpoint.provedBy)) {
      return { error: `endpoint ${index} has malformed provedBy` }
    }
    if (endpoint.mappings !== undefined && !(Array.isArray(endpoint.mappings) && endpoint.mappings.every(mapping =>
      mapping && typeof mapping === 'object' && isString(mapping.project) && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(mapping.project)
      && isString(mapping.label) && mapping.label && (mapping.declaration === undefined || isString(mapping.declaration))))) {
      return { error: `endpoint ${index} has malformed mappings` }
    }
  }
  if (record.uses !== undefined) {
    const edges = record.uses?.edges
    if (!edges || typeof edges !== 'object' || Array.isArray(edges)
      || !Object.values(edges).every(list => Array.isArray(list) && list.every(isString))) return { error: 'malformed uses' }
    const conclusions = record.uses.conclusions
    if (conclusions !== undefined && (!conclusions || typeof conclusions !== 'object' || Array.isArray(conclusions)
      || !Object.values(conclusions).every(list => Array.isArray(list) && list.every(isString)))) return { error: 'malformed uses conclusions' }
  }
  if (record.references !== undefined) {
    const { names, at } = record.references || {}
    if (!Array.isArray(names) || !names.every(isString) || !Array.isArray(at)
      || !at.every(ref => Array.isArray(ref) && ref.length === 4 && ref.every(Number.isSafeInteger) && ref[0] >= 1 && ref[1] >= 0 && ref[2] > ref[1] && ref[3] >= 0 && ref[3] < names.length)) {
      return { error: 'malformed references' }
    }
  }
  if (record.notations !== undefined && (!Array.isArray(record.notations) || !record.notations.every(use =>
    use && [use.line, use.start, use.end].every(Number.isSafeInteger)
    && use.line >= 1 && use.start >= 0 && use.end > use.start
    && isString(use.expansion) && use.expansion && isString(use.type) && use.type
    && (use.elaboratedType === undefined || (isString(use.elaboratedType) && use.elaboratedType))
    && (use.head === undefined || (isString(use.head) && use.head))))) return { error: 'malformed notations' }
  if (record.libraryReferences !== undefined) {
    const { names, modules, at } = record.libraryReferences || {}
    if (!Array.isArray(names) || !names.every(isString) || !Array.isArray(modules) || modules.length !== names.length || !modules.every(isString)
      || !Array.isArray(at) || !at.every(ref => Array.isArray(ref) && ref.length === 4 && ref.every(Number.isSafeInteger) && ref[0] >= 1 && ref[1] >= 0 && ref[2] > ref[1] && ref[3] >= 0 && ref[3] < names.length)) {
      return { error: 'malformed library references' }
    }
  }
  if (record.library !== undefined && (!record.library || typeof record.library !== 'object' || Array.isArray(record.library)
    || !Object.entries(record.library).every(([name, card]) => name && card && typeof card === 'object'
      && isString(card.module) && card.module && isString(card.path) && card.path && Number.isSafeInteger(card.line) && card.line >= 1
      && isString(card.keyword) && card.keyword && isString(card.signature) && card.signature
      && (card.doc === null || isString(card.doc))))) {
    return { error: 'malformed library' }
  }
  if (record.terms !== undefined && !validTerms(record.terms)) return { error: 'malformed terms' }
  if (record.aliasBodies !== undefined && (!record.aliasBodies || typeof record.aliasBodies !== 'object'
    || Array.isArray(record.aliasBodies) || !Object.entries(record.aliasBodies).every(([name, body]) => name && isString(body) && body))) {
    return { error: 'malformed alias bodies' }
  }
  return { record }
}

// Modules that are Lean's and its libraries', not the project's.
const STANDARD_MODULES = new Set(['Init', 'Lean', 'Std', 'Mathlib', 'Batteries', 'Aesop', 'Qq', 'ProofWidgets', 'Plausible', 'ImportGraph', 'LeanSearchClient', 'Lake'])

/**
 * What Lean resolved each name in a module to, from the `.ilean` file Lake
 * writes beside the module's build (the data go-to-definition reads): every
 * use of a constant outside Lean and its standard libraries, as
 * `{ names, at: [[line, startColumn, endColumn, nameIndex], ...] }`, lines
 * 1-based and columns in UTF-16 code units as Lean reports them. A use that
 * spans lines is left out: a name never does.
 */
export function leanReferencesFromIlean(ilean) {
  const names = [], index = new Map(), at = []
  for (const [key, value] of Object.entries(ilean?.references || {})) {
    let ident
    try { ident = JSON.parse(key)?.c } catch { continue }
    if (!ident?.n || STANDARD_MODULES.has(String(ident.m || '').split('.')[0])) continue
    for (const usage of value?.usages || []) {
      const [line, col, endLine, endCol] = usage
      if (![line, col, endLine, endCol].every(Number.isSafeInteger) || line !== endLine || endCol <= col) continue
      if (!index.has(ident.n)) { index.set(ident.n, names.length); names.push(ident.n) }
      at.push([line + 1, col, endCol, index.get(ident.n)])
    }
  }
  at.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  return { names, at }
}

/**
 * The uses `leanReferencesFromIlean` leaves out: constants of Mathlib and
 * Lean's other libraries, with the module each is declared in, as
 * `{ names, modules, at }` in the same positions. A reader opens them as
 * go-to-definition does, from the library's own source.
 */
export function leanLibraryReferencesFromIlean(ilean) {
  const names = [], modules = [], index = new Map(), at = []
  for (const [key, value] of Object.entries(ilean?.references || {})) {
    let ident
    try { ident = JSON.parse(key)?.c } catch { continue }
    if (!ident?.n || !ident.m || !STANDARD_MODULES.has(String(ident.m).split('.')[0])) continue
    for (const usage of value?.usages || []) {
      const [line, col, endLine, endCol] = usage
      if (![line, col, endLine, endCol].every(Number.isSafeInteger) || line !== endLine || endCol <= col) continue
      if (!index.has(ident.n)) { index.set(ident.n, names.length); names.push(ident.n); modules.push(String(ident.m)) }
      at.push([line + 1, col, endCol, index.get(ident.n)])
    }
  }
  at.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  return { names, modules, at }
}

/**
 * The status of one reading block's endpoint.
 *
 * - not-checked: no record, or no endpoint for the label.
 * - stale: the record checked other bytes than the companion holds now.
 * - check-failed: the run failed for this endpoint (it did not elaborate, or
 *   the run as a whole failed); never shown as partial.
 * - partial: it elaborated with an admitted gap (`sorryAx`), or the block
 *   covers only a named part of the claim (its header's `part` text).
 * - checked: otherwise; nonstandard axioms are listed in `assumes`.
 *
 * Every status carries the declaration name where one exists, and the checked
 * revision and toolchain where a record exists.
 */
export function leanCheckStatus({ record = null, label, part = '', currentSha256, currentRevision = null, declaration = null, uses = [], requireDeclaration = false }) {
  // Several blocks may read one label, each with its own theorem: the
  // endpoint is the one whose name is this block's declaration.
  const sameLabel = record?.endpoints.filter(item => item.label === label) || []
  const written = String(declaration || '').replace(/^_root_\./, '')
  const endpoint = ((sameLabel.length > 1 || requireDeclaration) && written
    ? sameLabel.find(item => item.name === written || item.name.endsWith(`.${written}`))
    : sameLabel[0]) || null
  const base = {
    label,
    name: endpoint?.name || declaration || null,
    // The theorem Lean verified proves a def endpoint, as the record names it.
    provedBy: endpoint?.provedBy || null,
    toolchain: record?.toolchain || null,
    checkedRevision: record?.revision || null,
    checkedSha256: record?.sha256 || null,
    checkedAt: record?.checkedAt || null,
    currentSha256,
    currentRevision,
    statement: endpoint?.statement || null,
    assumes: [],
    error: null,
    part: null,
    admitted: false,
    // The author's `-- uses:` mappings as the companion states them now,
    // whatever the status and with or without a record: statements, shown
    // with no checked revision, beside the evidence and apart from it.
    mappings: uses.map(({ project, label, declaration }) => ({ project, label, declaration: declaration || null })),
  }
  if (!endpoint) return { ...base, status: 'not-checked' }
  if (record.sha256 !== currentSha256) return { ...base, status: 'stale' }
  const error = endpoint.error || (record.ok ? null : record.error || 'the Lean run failed')
  if (error || !endpoint.statement) return { ...base, status: 'check-failed', error: error || `${endpoint.name} did not elaborate` }
  const axioms = endpoint.axioms || []
  const assumes = axioms.filter(name => name !== SORRY && !STANDARD_AXIOMS.has(name))
  const admitted = endpoint.sorry === true || axioms.includes(SORRY)
  if (admitted || part) {
    return { ...base, status: 'partial', assumes, part: part || null, admitted }
  }
  return { ...base, status: 'checked', assumes }
}

// Term places: `[line, start, endLine, end, textIndex]`, each naming a text.
const validTerms = terms => Boolean(terms) && Array.isArray(terms.texts) && terms.texts.every(isString) && Array.isArray(terms.at)
  && terms.at.every(row => Array.isArray(row) && row.length === 5 && row.every(Number.isSafeInteger)
    && row[0] >= 1 && row[1] >= 0 && row[2] >= row[0] && row[3] >= 0 && (row[2] > row[0] || row[3] > row[1])
    && row[4] >= 0 && row[4] < terms.texts.length)

// Indented JSON with the term places at `indent` one source line to a text
// line. They are most of the rows, and one number to a line would make the
// file several times larger.
function textWithTermPlaces(value, at, withPlaces, indent) {
  const byLine = new Map()
  for (const row of at) {
    if (!byLine.has(row[0])) byLine.set(row[0], [])
    byLine.get(row[0]).push(JSON.stringify(row))
  }
  const pad = ' '.repeat(indent)
  const rows = byLine.size ? `[\n${[...byLine.values()].map(line => `${pad}  ${line.join(',')}`).join(',\n')}\n${pad}]` : '[]'
  // A stand-in no text of the value can hold, replaced once the rest is laid out.
  let standIn = '\u0000terms-at'
  const rest = JSON.stringify(withPlaces([]))
  while (rest.includes(JSON.stringify(standIn).slice(1, -1))) standIn += '\u0000'
  return JSON.stringify(withPlaces(standIn), null, 2).replace(JSON.stringify(standIn), () => rows) + '\n'
}

/** The record as the text of its file. */
export function leanCheckRecordText(record) {
  if (!Array.isArray(record?.terms?.at)) return JSON.stringify(record, null, 2) + '\n'
  return textWithTermPlaces(record, record.terms.at, at => ({ ...record, terms: { ...record.terms, at } }), 4)
}

/**
 * A companion's terms kept apart from its record, as the text of their own
 * document: `{ version: 1, file, sha256, toolchain, texts, at }`, where
 * `sha256` is of the companion bytes Lean read.
 */
export function leanTermsText({ file, sha256, toolchain, terms }) {
  const document = { version: 1, file, sha256, toolchain, texts: terms.texts }
  return textWithTermPlaces(document, terms.at, at => ({ ...document, at }), 2)
}

/**
 * The terms Lean elaborated for the companion bytes with this `sha256`, as
 * `{ texts, at }`, or null: from the companion's check record where it
 * carries them for these bytes, else from a terms document, whose text
 * `read(sha256)` returns (or null). Where the terms are kept is the caller's;
 * terms about other bytes are never returned.
 */
export function leanTermsOf({ record = null, sha256, read = null }) {
  if (record?.terms && record.sha256 === sha256 && validTerms(record.terms)) return record.terms
  const text = read?.(sha256)
  if (!isString(text)) return null
  let document
  try { document = JSON.parse(text) } catch { return null }
  if (document?.version !== 1 || document.sha256 !== sha256 || !validTerms(document)) return null
  return { texts: document.texts, at: document.at }
}

/** The record's sibling path for a companion file. */
export function leanCheckRecordPath(companionPath) {
  return `${companionPath}.lean-check.json`
}

// A declaration a check can record: a theorem or lemma, as scripts/lean-check.mjs
// records them. A definition, structure or instance is not a claim, so a block
// of them has no endpoint and is read as source, never as a pending check;
// `example` names nothing. The one exception is a definition stating the
// claim as a proposition in a block with a `-- proved by:` line: the check
// records it through the theorem that line names.
const NAMED = /^(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|unsafe|partial|nonrec)\s+)*(?:theorem|lemma)\s+([^\s:({\[]+)/u
export const PROPOSITION_DEF = /^(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|nonrec)\s+)*(?:def|abbrev)\s+([^\s:({\[⦃]+)/u

// `-- proved by: <declaration> [from <Module>]` inside a block: the theorem
// that proves the block's `def`. The declaration is resolved as Lean resolves
// it in the def's namespace (or written in full, or with `_root_.`); `from`
// names the module that declares it when that is not the companion itself.
// The check verifies in Lean that the theorem proves the def in full
// generality, and records the theorem's axioms.
const PROVED_BY = /^\s*--\s*proved by:\s*(.*?)\s*$/
const PART = String.raw`(?:«[^«»\n]*»|[^\s.\x60«»()\[\]{}"',;:]+)`
const LEAN_NAME = new RegExp(`^${PART}(?:\\.${PART})*$`, 'u')
const MODULE_NAME = /^[^\s.`«»()[\]{}"',;:]+(?:\.[^\s.`«»()[\]{}"',;:]+)*$/u

/**
 * The block's `-- proved by:` lines, each `{ declaration, module? }`, or
 * `{ error }` for one that is not of that form.
 */
export function leanBlockProvedBy(content, { startLine, endLine }) {
  return maskLeanBlockComments(content).split('\n').slice(startLine - 1, endLine).flatMap(line => {
    const written = PROVED_BY.exec(line)?.[1]
    if (written === undefined) return []
    const [, declaration, module] = /^((?:«[^«»\n]*»|[^\s«»])+)(?:\s+from\s+(\S+))?$/u.exec(written) || []
    if (!declaration || !LEAN_NAME.test(declaration) || (module !== undefined && !MODULE_NAME.test(module))) {
      return [{ error: `\`-- proved by: ${written}\` is not \`-- proved by: <declaration>\` or \`-- proved by: <declaration> from <Module>\`` }]
    }
    return [{ declaration, ...(module ? { module } : {}) }]
  })
}

/**
 * The named declarations a reading block makes at top level, each with the
 * namespaces open where it stands. Read from the companion's text, so a claim
 * nobody has checked still names its endpoint. A block with a `-- proved by:`
 * line also counts its definitions.
 */
export function leanBlockDeclarations(content, { startLine, endLine }) {
  const lines = maskLeanNonCode(content).split('\n')
  const open = []
  for (const line of lines.slice(0, startLine - 1)) {
    const opened = /^\s*namespace\s+(\S+)/.exec(line)
    if (opened) { open.push(opened[1]); continue }
    const ended = /^\s*end\s+(\S+)/.exec(line)
    if (ended && open.at(-1) === ended[1]) open.pop()
  }
  const proved = leanBlockProvedBy(content, { startLine, endLine }).length > 0
  return lines.slice(startLine - 1, endLine).filter(line => !/^\s/.test(line)).map(line => NAMED.exec(line)?.[1] || (proved && PROPOSITION_DEF.exec(line)?.[1])).filter(Boolean)
    .map(name => name.startsWith('_root_.') ? name.slice('_root_.'.length) : [...open, name].join('.'))
}

/** The one named declaration a reading block makes; null when it makes none or several. */
export function leanBlockDeclaration(content, block) {
  const names = leanBlockDeclarations(content, block)
  return names.length === 1 ? names[0] : null
}
