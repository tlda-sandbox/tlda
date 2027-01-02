// The paper beside its Lean (shared/paper-lean-correspondence.mjs), written
// once per attributed build as `<primary>-paper-lean.json` in the project's
// output. The TeX is the render input the build just compiled; the Lean
// companions and their check records are read only from the accepted tree,
// as the paper's Lean readings are.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { paperLeanCorrespondence, paperLeanStatementBlocks } from '../../shared/paper-lean-correspondence.mjs'
import { paperLeanAnchor } from '../../shared/paper-lean-anchor.mjs'
import { maskLeanNonCode } from '../../shared/symbolic-reading.mjs'
import { isCompanionPath } from '../../shared/tex-deps.mjs'
import { leanCheckRecordPath, leanTermsOf, parseLeanCheckRecord } from '../../shared/lean-check-record.mjs'
import { LEAN_IDENT, LEAN_NAME, leanBoundNames, leanDeclarationCard, leanDeclarationIndex, leanNotationsUsedBy, leanRestatement, leanScopeAt, leanVariablesAt, resolveLeanIdentifier } from '../../shared/lean-identifiers.mjs'
import { leanCodeBlockHtml } from './lean-source-page.mjs'

const normalizeRoot = root => String(root || '').replace(/\\/g, '/').replace(/^\.\/+/, '')
const stripExt = root => {
  const clean = normalizeRoot(root)
  const ext = extname(clean)
  return ext ? clean.slice(0, -ext.length) : clean
}

// A paper's TeX root, or a Quarto page. Single-root and top-level projects keep
// their bare basename stem; multi-root projects with subdirectories use a
// prefix-free path encoding (`_` -> `__`, `/` -> `_-`) so `ch1/index.qmd` and
// `ch2/index.qmd` never collide with each other or with `ch1_index.qmd`.
export function paperLeanStem(primary, roots = null) {
  const clean = normalizeRoot(primary)
  const list = Array.isArray(roots) && roots.length ? roots : [clean]
  const usesSubdir = list.length > 1 && list.some(r => normalizeRoot(r).includes('/'))
  if (!usesSubdir) return basename(clean, extname(clean))
  return stripExt(clean).replace(/_/g, '__').replace(/\//g, '_-')
}
export const paperLeanFile = (primary, roots = null) => `${paperLeanStem(primary, roots)}-paper-lean.json`

function companionPaths(srcDir) {
  const root = join(srcDir, 'checks')
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(srcDir, join(entry.parentPath ?? entry.path, entry.name)).split('\\').join('/'))
    .filter(isCompanionPath)
    .sort()
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }

/** Where each row's statement is drawn: its page and the label's vertical
 * extent there, from the target's source map. */
function clips(outDir, targets) {
  const out = new Map()
  for (const { target } of targets) {
    const map = readJson(join(outDir, `${target}-source-map.json`))
    for (const label of map?.labels || []) {
      if (Number.isSafeInteger(label.page) && Number.isFinite(label.yTop) && Number.isFinite(label.yBottom) && label.yBottom > label.yTop) {
        out.set(`${target}\u0000${label.label}`, { page: label.page, yTop: label.yTop, yBottom: label.yBottom })
      }
    }
  }
  return out
}

export async function writePaperLean({ name, srcDir, outDir, mainFiles, roots = null, sourceRevision, readingInput, readAcceptedReadings, readLeanTerms = null, log = () => {} }) {
  const file = join(outDir, paperLeanFile(mainFiles[0], roots))
  const paths = companionPaths(srcDir)
  if (!paths.length || !readAcceptedReadings || !/^[a-f0-9]{40}$/.test(sourceRevision || '') || !/^[a-f0-9]{40}$/.test(readingInput || '')) {
    rmSync(file, { force: true })
    writePaperLeanSections(outDir, mainFiles[0], [], roots)
    return null
  }
  const admitted = await readAcceptedReadings([...paths, ...paths.map(leanCheckRecordPath)])
  const companions = paths.filter(path => admitted.has(path)).map(path => ({ file: path, content: readFileSync(join(srcDir, path), 'utf8') }))
  const records = new Map(companions.map(c => c.file)
    .filter(path => admitted.has(leanCheckRecordPath(path)) && existsSync(join(srcDir, leanCheckRecordPath(path))))
    .map(path => [path, readFileSync(join(srcDir, leanCheckRecordPath(path)), 'utf8')]))
  let realRoot = null
  try { realRoot = realpathSync.native(srcDir) } catch { realRoot = null }
  const read = rel => {
    if (!realRoot || typeof rel !== 'string' || !rel || rel.startsWith('~/') || isAbsolute(rel)) return null
    let real
    try { real = realpathSync.native(resolve(realRoot, rel)) } catch { return null }
    const inside = relative(realRoot, real).replace(/\\/g, '/')
    if (!inside || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) return null
    try { return readFileSync(real, 'utf8') } catch { return null }
  }
  const targets = mainFiles.map((root, index) => {
    const target = index === 0 ? paperLeanStem(root, roots) : paperLeanStem(root)
    return { target, root, read, ...(extname(root) === '.qmd' ? { format: 'qmd' } : {}), body: index === 0, theoremMap: readJson(join(outDir, `${target}-theorem-map.json`)) || {} }
  })
  const { rows, reached, skipped } = paperLeanCorrespondence({ targets, companions, records })
  // What Lean resolved each name to, from records that checked these bytes,
  // and the type of each term it elaborated in them (a hover shows it), from
  // the record or from where `readLeanTerms` keeps terms apart from it.
  const leanRefs = new Map()
  for (const companion of companions) {
    const sha256 = createHash('sha256').update(companion.content).digest('hex')
    const parsed = records.has(companion.file) ? parseLeanCheckRecord(records.get(companion.file)).record : null
    const recorded = parsed?.sha256 === sha256 ? parsed : null
    const terms = leanTermsOf({ record: recorded, sha256, read: readLeanTerms })
    if (recorded?.references || recorded?.notations || recorded?.aliasBodies || terms) {
      leanRefs.set(companion.file, { ...recorded?.references, notations: recorded?.notations, aliasBodies: recorded?.aliasBodies,
        libraryReferences: recorded?.libraryReferences, library: recorded?.library, terms })
    }
  }
  const where = clips(outDir, targets)
  for (const row of rows) if (!row.repeat) row.clip = where.get(row.key) || null
  // A Quarto page is one long page: each statement is a place of its own on it.
  const anchored = targets[0].format === 'qmd'
  if (anchored) rows.filter(row => !row.repeat).sort((a, b) => a.order - b.order).forEach((row, index) => { row.place = index + 1 })
  const record = { project: name, revision: sourceRevision, input: readingInput, targets: targets.map(t => ({ target: t.target, root: t.root })), ...(anchored ? { anchored } : {}), reached, rows }
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(record))
  renameSync(tmp, file)
  // The same record as the document read beside the paper: one section per
  // paper page that has items, each to sit level with its page.
  writePaperLeanSections(outDir, mainFiles[0], paperLeanSections(record, { leanIndex: leanDeclarationIndex(companions), leanRefs, printedAt: printedAtPlaces(outDir, targets) }), roots)
  log(`Paper ⇄ Lean: ${reached} rows from the body results, ${rows.length - reached} not reached${skipped.length ? `; ${skipped.length} labelled item${skipped.length === 1 ? '' : 's'} with no environment or heading left out: ${skipped.join(', ')}` : ''}`)
  return record
}

// The sections live in one folder beside the paper's outputs, listed by an
// index the parts listing reads: `<primary>-paper-lean/<target>-p<page>.md`.
export const paperLeanSectionsDir = (primary, roots = null) => `${paperLeanStem(primary, roots)}-paper-lean`
export const paperLeanIndexFile = (primary, roots = null) => `${paperLeanStem(primary, roots)}-paper-lean-sections.json`

// A section's height on the canvas before it has rendered, in the Markdown
// column's pixels, from its text. It errs short: a rendered section grows to
// its content and the sections below move down (src/besidePaperRestack.ts),
// but one drawn too tall leaves the next section below its page.
export function estimateSectionHeight(markdown) {
  let height = 60, code = false, inStyle = false
  for (const line of String(markdown).split('\n')) {
    if (/^<(style|template)\b/.test(line)) { inStyle = true; continue }
    if (/^<\/(style|template)>/.test(line)) { inStyle = false; continue }
    if (inStyle) continue
    const trimmed = line.trim()
    if (!trimmed || trimmed === '<main>' || trimmed === '</main>') continue
    if (/^`{3,}/.test(line)) { code = !code; if (code) height += 20; continue }
    if (code) { height += 20 * Math.max(1, Math.ceil(line.length / 95)); continue }
    // Syntax-highlighted Lean code blocks wrap cleanly inside the 800 px column;
    // measure only visible text (never span markup) so estimates stay tight.
    if (line.includes('<span class="line')) {
      if (line.includes('<pre')) height += 16
      const visible = line.replace(/<[^>]+>/g, '')
      height += 20 * Math.max(1, Math.ceil(visible.length / 92))
      continue
    }
    if (/^## /.test(line)) { height += 48; continue }
    if (/^### /.test(line)) { height += 36; continue }
    const visible = line.replace(/<[^>]+>/g, '').trim()
    if (!visible) continue
    height += 24 * Math.max(1, Math.ceil(visible.length / 95))
  }
  return Math.round(height)
}

function writePaperLeanSections(outDir, primary, sections, roots = null) {
  const dir = join(outDir, paperLeanSectionsDir(primary, roots))
  rmSync(dir, { recursive: true, force: true })
  const index = join(outDir, paperLeanIndexFile(primary, roots))
  if (!sections.length) { rmSync(index, { force: true }); return }
  mkdirSync(dir, { recursive: true })
  const entries = sections.map(({ target, page, markdown, name, anchor }) => {
    const file = `${paperLeanSectionsDir(primary, roots)}/${name || `${target}-${anchor || `p${page ?? 'none'}`}`}.md`
    writeFileSync(join(outDir, file), markdown)
    return { file, target, page, ...(anchor ? { anchor } : {}), height: estimateSectionHeight(markdown) }
  })
  writeFileSync(index + '.tmp', JSON.stringify(entries))
  renameSync(index + '.tmp', index)
}

// A file and line, quietly: where the Lean is. Text, never a link: the Lean
// is read on the canvas, and nothing here opens a Lean file to edit.
const escapeHtml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const fileLine = (path, line) => `<span style="color: #6a737d; font-size: 0.85em;">${escapeHtml(path)}:${line}</span>`
const STATUS = { checked: '✓ checked', partial: '◐ partial', stale: '↻ stale', 'check-failed': '✗ check failed', 'not-checked': '○ not checked' }
// A block whose `-- >` quotes no longer read as the paper prints them: the
// pairing is stale, whatever Lean's check says of the Lean.
const PRINT_STALE = { differs: 'the printed statement changed since this Lean quoted it', unplaced: 'the quoted print is no longer found' }
const printStale = block => (block?.print && PRINT_STALE[block.print.status]) || null
const markedHtml = (text, changes = []) => {
  let out = '', at = 0
  for (const { start, end } of [...changes].sort((a, b) => a.start - b.start)) {
    if (start < at) continue
    out += escapeHtml(text.slice(at, start)) + `<mark style="background: rgba(154,91,0,0.18);">${escapeHtml(text.slice(start, end))}</mark>`
    at = end
  }
  return out + escapeHtml(text.slice(at))
}
// What changed: each quote as the Lean has it, against what the paper prints now.
function printChangesHtml(block, label) {
  const lines = (block.print?.changes || []).map(change => {
    const old = `<code>${markedHtml(change.quote, change.quoteChanges)}</code>`
    const now = change.paperText !== undefined
      ? `the paper now prints (line ${change.sourceLine}): <code>${markedHtml(change.paperText, change.paperChanges)}</code>`
      : `not found in what \\label{${escapeHtml(label)}} prints now`
    return `<div>Lean quoted (${escapeHtml(block.path)}:${change.line}): ${old}<br>${now}</div>`
  })
  return lines.length ? [`<div class="lean-print-change" style="font-size: 0.84em; color: #57606a; margin: 2px 0 8px; border-left: 2px solid #9a5b00; padding-left: 8px;">${lines.join('')}</div>`, ''] : []
}

// What the column once folded, always shown: a small label line, then the
// content. `close` ends it. This is a canvas, and folding makes things
// move.
const unfolded = (label, cls = '') => [`<div class="lean-unfolded${cls ? ` ${cls}` : ''}">`, `<p class="lean-unfolded-label">${label}</p>`, '']
const close = '</div>'

const PAIRING = { 'kind-mismatch': 'kind mismatch', fields: 'no block of its own: fields only', 'empty-header': 'Lean header with no declaration', none: 'no Lean counterpart' }
const LEAN_CONVENTION = /not printed|lean convention|lean wiring|not an assumption/i
const PAPER_TAG = /(?:^|[\s(,;])((?:[A-Za-z0-9_.\-]+\/)?[A-Za-z][A-Za-z0-9]*:[A-Za-z0-9_.\-]*[A-Za-z0-9_])/

function itemName(row) {
  if (row.name) return row.name
  const word = row.envName || (row.kind === 'equation' ? 'Eq.' : row.kind === 'section' ? 'Section' : '')
  const number = row.number ? (row.kind === 'equation' ? `(${row.number})` : row.number) : row.label
  return `${word} ${number}`.trim()
}

// A block's code without its header and quote lines: what Lean reads.
const leanCode = source => String(source).split('\n').filter(line => !/^\s*--\s*(-{4,}|>)/.test(line)).join('\n').trim()

/** Shorten repeated project-local namespace prefixes (`Root.Sub.Name` → `Name`)
 *  when unambiguous within the excerpt, returning both the shortened text and
 *  a tooltip map (`short` → `full`) so hovering shows the exact Lean name. */
export function shortenLeanNamespacesWithMap(text, rootNamespace, onShorten) {
  const tooltips = new Map()
  if (!rootNamespace || !text) return { text: String(text || ''), tooltips }
  const escaped = rootNamespace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`\\b${escaped}(?:\\.${LEAN_IDENT})+`, 'gu')
  const matches = [...String(text).matchAll(re)].map(m => m[0])
  if (!matches.length) return { text: String(text), tooltips }
  const byShort = new Map()
  for (const full of matches) {
    const short = full.split('.').at(-1)
    if (!byShort.has(short)) byShort.set(short, new Set())
    byShort.get(short).add(full)
  }
  const shortened = String(text).replace(re, (full, offset) => {
    const parts = full.split('.')
    const short = parts.at(-1)
    const display = byShort.get(short)?.size === 1 ? short : parts.slice(-2).join('.')
    if (display !== full) {
      tooltips.set(display, full)
      onShorten?.(offset, full.length, display.length)
    }
    return display
  })
  return { text: shortened, tooltips }
}

export const shortenLeanNamespaces = (text, rootNamespace) =>
  shortenLeanNamespacesWithMap(text, rootNamespace).text

/** True when a line holds only implicit `{...}` and typeclass `[...]` binders
 *  (optionally preceded by `∀`), which are Lean plumbing rather than math. */
function isImplicitBinderLine(line) {
  let s = line.trim()
  if (!s) return false
  if (s.startsWith('∀')) s = s.slice(1).trim()
  if (!s || (s[0] !== '{' && s[0] !== '[')) return false
  let i = 0, groups = 0
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++
    if (i >= s.length) break
    const open = s[i]
    if (open !== '{' && open !== '[') return false
    const close = open === '{' ? '}' : ']'
    let depth = 1
    i++
    while (i < s.length && depth > 0) {
      if (s[i] === open) depth++
      else if (s[i] === close) depth--
      i++
    }
    if (depth !== 0) return false
    groups++
  }
  return groups > 0
}

const PROOF_ELLIPSIS_LINE = /^\s*have\s+[A-Za-z_][A-Za-z0-9_']*\s*:=\s*⋯\s*;?\s*$/
const ANON_LET_LINE = /^\s*let\s+_\s*[:=]/

/** 0-based line index → plain-English hover explanation for boilerplate lines
 *  (dimmed at rest, restored to full opacity on hover so readers unfamiliar
 *  with Lean can still inspect them without clutter). */
function boilerplateLines(text, { isStructure = false } = {}) {
  const lines = String(text).split('\n')
  const dim = new Map()
  const PLUMBING_TIP = 'Lean typeclass / implicit-variable plumbing (hover to read clearly)'
  const INSTANCE_WIRING_TIP = 'Lean instance / probability-measure wiring (hover to read clearly)'
  const PROOF_WITNESS_TIP = 'Lean proof-term witness abbreviated by the pretty-printer (hover to read clearly)'
  const CONVENTION_TIP = 'Lean convention not printed in the paper (hover to read clearly)'
  let inWhere = false
  let dimField = false
  let anonLetIndent = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!isStructure) {
      const trimmed = line.trim()
      const indent = line.search(/\S/)
      if (anonLetIndent >= 0) {
        if (trimmed && indent > anonLetIndent) {
          dim.set(i, INSTANCE_WIRING_TIP)
          continue
        }
        anonLetIndent = -1
      }
      if (ANON_LET_LINE.test(line)) {
        dim.set(i, INSTANCE_WIRING_TIP)
        anonLetIndent = indent
        continue
      }
      if (isImplicitBinderLine(line)) dim.set(i, PLUMBING_TIP)
      else if (PROOF_ELLIPSIS_LINE.test(line)) dim.set(i, PROOF_WITNESS_TIP)
      continue
    }
    if (!inWhere) {
      if (isImplicitBinderLine(line)) dim.set(i, PLUMBING_TIP)
      if (/\bwhere\b/.test(line.replace(/--.*$/, ''))) inWhere = true
      continue
    }
    const fieldMatch = /^\s+([^\s:(]+)\s*:/.exec(line.replace(/--.*$/, ''))
    if (fieldMatch && !/^\s*\|/.test(line)) {
      const comment = /--(.*)$/.exec(line)?.[1] || ''
      dimField = LEAN_CONVENTION.test(comment) && !PAPER_TAG.test(comment)
      if (dimField) dim.set(i, CONVENTION_TIP)
    } else if (dimField && /^\s/.test(line)) {
      dim.set(i, CONVENTION_TIP)
    } else {
      dimField = false
    }
  }
  return dim.size ? dim : null
}

/** Extract the authored theorem/lemma signature up to its proof (`:=`), keeping
 *  author binder names and inline audit comments while dropping the docstring
 *  (rendered separately), raw `-- >` quote lines, and the proof body. */
export function authoredTheoremSignature(declarationText) {
  if (!declarationText) return null
  const text = String(declarationText).replace(/^\s*\/--[\s\S]*?-\/\s*/, '')
  const rawLines = text.split('\n')
  const codeLines = maskLeanNonCode(text).split('\n')
  let depth = 0
  let cutLine = -1, cutCol = -1
  let inLetOrHave = false, letIndent = -1
  for (let i = 0; i < codeLines.length; i++) {
    const c = codeLines[i]
    const trimmed = c.trim()
    const indent = c.search(/\S/)
    if (trimmed && inLetOrHave && indent <= letIndent && !/^(?:let|have)\b/.test(trimmed)) {
      inLetOrHave = false
    }
    if (/^(?:let|have)\b/.test(trimmed) && depth === 0) {
      inLetOrHave = true
      letIndent = indent
    }
    for (let j = 0; j < c.length; j++) {
      const ch = c[j]
      if (ch === '(' || ch === '[' || ch === '{') depth++
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1)
      else if (depth === 0 && ch === ':' && c[j + 1] === '=' && !inLetOrHave) {
        cutLine = i
        cutCol = j
        break
      }
    }
    if (cutLine >= 0) break
  }
  if (cutLine < 0) return null
  const kept = rawLines.slice(0, cutLine)
  const lastBefore = rawLines[cutLine].slice(0, cutCol).trimEnd()
  if (lastBefore) kept.push(lastBefore)
  const cleaned = kept.filter(line => !/^\s*--\s*(-{4,}|>)/.test(line)).join('\n').trim()
  return cleaned || null
}

/** A definition's own lines: without its docstring (shown as prose) and
 *  without the comments that follow it up to the next declaration. */
export function definitionText(declarationText) {
  if (!declarationText) return null
  const lines = String(declarationText).replace(/^\s*\/--[\s\S]*?-\/\s*/, '').split('\n')
  const end = lines.findIndex((line, i) => i > 0 && /^(?:--|\/-)/.test(line))
  return (end < 0 ? lines : lines.slice(0, end)).join('\n').trimEnd() || null
}

/** Extract leading `/-- ... -/` Lean docstring from a declaration's text. */
function extractDocstring(declarationText) {
  const match = /^\s*\/--([\s\S]*?)-\//.exec(String(declarationText || ''))
  if (!match) return null
  return match[1].replace(/\s+/g, ' ').trim() || null
}

/** Skip docstrings that merely restate the item's heading and title. */
function isRedundantDocstring(doc, row) {
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const d = norm(doc)
  if (!d || d.length <= 24) return true
  const heading = norm(`${itemName(row)} ${row.title || ''}`)
  return d === heading || d === norm(itemName(row))
}

// Lean is drawn as the app draws a Lean document (lean-source-page.mjs), as
// one HTML block: markdown-it ends an HTML block at a blank line, and an
// empty Lean line is a span, never a blank line. Wrapped for the 800 px column.
// `source: false` says no term of the file is placed on the excerpt: its text
// is Lean's printing (an elaborated statement), not lines of the file.
function renderLeanExcerpt(raw, { rootNamespace = null, isStructure = false, links = null, identify = null, sourceNotation = true, source = true } = {}) {
  const cleaned = isStructure ? leanCode(raw) : String(raw).replace(/\s+$/, '')
  const edits = []
  const { text: shortened, tooltips } = shortenLeanNamespacesWithMap(cleaned, rootNamespace,
    (offset, length, shown) => edits.push({ offset, length, shown }))
  const dimLines = boilerplateLines(shortened, { isStructure })
  return leanCodeBlockHtml(shortened, { wrap: true, dimLines, tooltips, links, identify: identify?.(cleaned, sourceNotation ? edits : null, source ? edits : null) })
}

// ------------------------------------------------- identifiers in an excerpt

// The label of a declaration's entry in the column's Lean definitions: a
// paper label never starts `lean:`.
const declarationLabel = qualified => `lean:${qualified}`

/**
 * The project declarations the column names that no item of it states. Each
 * is drawn in a preamble, so every name the column links goes to a place on
 * the canvas. `jump` returns the attributes of a link to its entry, enqueues
 * the entry, and records that `referrer` (the result or definition being
 * drawn) names it.
 */
function definitionsOnCanvas(index, target, leanRefs = null) {
  const queued = new Map()
  // Mathlib's and Lean's declarations the column names, from the check
  // records' `library`: each is drawn after the preamble, as its own
  // source gives it, so a library name opens like a project one.
  const library = new Map()
  for (const recorded of leanRefs?.values() || []) {
    for (const [name, card] of Object.entries(recorded.library || {})) if (!library.has(name)) library.set(name, card)
  }
  const libraryQueued = new Set()
  const proofs = new Set() // declarations drawn with their proof: what proves a result, its argument
  const names = new Map() // referrer → the declarations it names
  let byLine = null
  const references = new Map()
  return {
    index,
    target,
    queued,
    library,
    libraryQueued,
    proofs,
    names,
    referrer: null,
    aliasBody(qualified) {
      const decl = index.declarations.get(qualified)
      const bodies = leanRefs?.get(decl?.path)?.aliasBodies
      return bodies && Object.hasOwn(bodies, qualified) ? bodies[qualified] : null
    },
    // What Lean resolved each name in a companion to, by line, when its
    // check record carries the build's references for these exact bytes.
    references(path) {
      if (!references.has(path)) {
        const recorded = leanRefs?.get(path)
        const content = index.contents.get(path)
        if (!recorded || content === undefined) references.set(path, null)
        else {
          const lines = content.split('\n')
          const byLine = new Map()
          for (const [line, col, end, name] of recorded.at || []) {
            if (!byLine.has(line)) byLine.set(line, [])
            byLine.get(line).push({ text: (lines[line - 1] || '').slice(col, end), name: recorded.names[name] })
          }
          for (const [line, col, end, name] of recorded.libraryReferences?.at || []) {
            if (!byLine.has(line)) byLine.set(line, [])
            byLine.get(line).push({ text: (lines[line - 1] || '').slice(col, end), name: recorded.libraryReferences.names[name] })
          }
          const notations = new Map()
          for (const use of recorded.notations || []) {
            if (!notations.has(use.line)) notations.set(use.line, [])
            notations.get(use.line).push(use)
          }
          // The terms Lean elaborated, by the line each starts on.
          let terms = null
          if (recorded.terms) {
            terms = { texts: recorded.terms.texts, starting: new Map() }
            for (const row of recorded.terms.at) {
              if (!terms.starting.has(row[0])) terms.starting.set(row[0], [])
              terms.starting.get(row[0]).push(row)
            }
          }
          references.set(path, { lines, byLine, notations, terms, hasReferences: Boolean(recorded.at) })
        }
      }
      return references.get(path)
    },
    // A library name's link: to its entry after the preamble.
    libraryJump(name, from) {
      if (!library.has(name)) return null
      libraryQueued.add(name)
      return ` data-lean-jump-label="${escapeHtml(declarationLabel(name))}" data-lean-jump-target="${escapeHtml(target)}" data-lean-jump-page="" data-lean-from="${escapeHtml(from)}"`
    },
    jump(qualified, from, { proof = false } = {}) {
      if (!index.declarations.has(qualified)) return null
      if (!queued.has(qualified)) queued.set(qualified, null)
      if (proof) proofs.add(qualified)
      if (this.referrer) {
        if (!names.has(this.referrer)) names.set(this.referrer, new Set())
        names.get(this.referrer).add(qualified)
      }
      return ` data-lean-jump-label="${escapeHtml(declarationLabel(qualified))}" data-lean-jump-target="${escapeHtml(target)}" data-lean-jump-page="" data-lean-from="${escapeHtml(from)}"`
    },
    // The declaration at a file and line, for a name the record gives by place.
    at(path, line) {
      if (!byLine) {
        byLine = new Map()
        for (const decl of index.declarations.values()) byLine.set(`${decl.path}:${decl.line}`, decl.qualified)
      }
      return byLine.get(`${path}:${line}`) || null
    },
  }
}

/**
 * What a section needs to mark the project's own declarations in its Lean:
 * the project's declaration index, the column's item for each declaration a
 * block of it states, where the rest are drawn, and the cards the section's
 * identifiers have used.
 */
function sectionDefinitions(canvas, rowByDeclaration, rootNamespace) {
  return canvas ? { index: canvas.index, canvas, rowByDeclaration, rootNamespace, used: new Map() } : null
}

/** A name the record gives by file and line, linked to its declaration on the
 *  canvas when the project's index has one there, else as text. */
function placedName(defs, item, from, style) {
  const qualified = defs?.canvas.at(item.path, item.line)
  const go = qualified ? defs.canvas.jump(qualified, from) : null
  const tip = item.doc ? `${item.doc} (${item.path}:${item.line})` : `${item.path}:${item.line}`
  return `<span${go ? ' role="button" tabindex="0"' : ''}${go || ''} title="${escapeHtml(tip)}" style="${style}${go ? ' cursor: pointer;' : ''}">${escapeHtml(item.name)}</span>`
}

/** The `variable` lines Lean adds to a block's declaration, dimmed above it. */
function variablesHtml(defs, block, rootNamespace, from) {
  if (!defs || !block?.path) return []
  const line = block.declaration?.line || block.startLine
  const variables = leanVariablesAt(defs.index, block.path, line)
  // A block of several declarations is shown whole, so its notation is
  // what any of them uses.
  const shown = (block.declarations?.length > 1 ? block.source : block.declaration?.text || block.source) || ''
  const notations = leanNotationsUsedBy(defs.index, block.path, line, shown, { imported: true })
  if (!variables.length && !notations.length) return []
  const identify = excerptIdentifiers(defs, block, from)
  const out = []
  if (variables.length) out.push(`<div class="lean-vars" title="The variable lines in force here: Lean adds these binders to the declaration below.">`,
    renderLeanExcerpt(variables.join('\n'), { rootNamespace, identify, sourceNotation: false }), '</div>', '')
  // What a symbol in the statement stands for; its names link like any other.
  // A notation another file declares has its names read where it is written.
  if (notations.length) {
    const runs = []
    for (const n of notations) {
      if (runs.at(-1)?.path === n.path) runs.at(-1).lines.push(n.text)
      else runs.push({ path: n.path, line: n.line, lines: [n.text] })
    }
    out.push(`<div class="lean-vars" title="The notation in force here: what each symbol in the declaration below stands for.">`,
      ...runs.map(run => renderLeanExcerpt(run.lines.join('\n'), { rootNamespace, sourceNotation: false,
        identify: run.path === block.path ? identify : excerptIdentifiers(defs, { path: run.path, startLine: run.line, endLine: run.line, declaration: { line: run.line } }, from) })),
      '</div>', '')
  }
  return out
}

/**
 * For one block's excerpt: a function from the excerpt's text to the marker
 * of each identifier in it. An identifier is marked when, at the block's
 * place in its file, it names exactly one project declaration and the
 * excerpt does not bind that name itself. It names the reader's restatement
 * where the project has one. Clicking it goes to the column's item for the
 * declaration, else to its entry in the column's Lean definitions.
 */
function excerptIdentifiers(defs, block, from) {
  if (!defs || !block?.path) return null
  const declarationLine = block.declaration?.line || block.startLine
  const scope = leanScopeAt(defs.index, block.path, declarationLine)
  const own = (decl) => decl && decl.path === block.path && decl.line >= block.startLine && decl.line <= (block.endLine || block.startLine)
  const refs = defs.canvas.references(block.path)
  // A field access through a `variable` or a binder (`model.fit.Δ`, `t.μtilde`
  // for `(t : Fits)`), as Lean reads it: the variable's structure, then each
  // field's own structure, to the last name it reaches. Lean's recorded
  // references do not cover notation lines.
  let variableTypes = null
  let headerTypes = null
  const projection = (full, local = null) => {
    const parts = full.split('.')
    if (parts.length < 2) return null
    if (!variableTypes) {
      variableTypes = binderTypes(leanVariablesAt(defs.index, block.path, declarationLine).join('\n'), { latest: true })
      // The block's own binders: a notation written for it with hygiene
      // off (`P => u.law` above `structure PerUnitDGP (u : Units n Ω)`).
      headerTypes = binderTypes(block.source || block.declaration?.text || '')
    }
    // A name the excerpt binds is read by its own binder, else by none;
    // a free one is a variable, else the block's own binder.
    const type = local ? local.get(parts[0]) : variableTypes.get(parts[0]) ?? headerTypes.get(parts[0])
    let structure = type ? resolveLeanIdentifier(defs.index, type, scope) : null
    let found = null
    for (const name of parts.slice(1)) {
      // A field, or a declaration in the structure's namespace (`t.Δ` is
      // `Fits.Δ t`), which ends the walk.
      const field = structure && defs.index.declarations.get(`${structure}.${name}`)
      if (!field) break
      found = field.qualified
      if (field.kind !== 'field') break
      structure = fieldStructure(defs.index, field)
    }
    return found
  }
  // A notation symbol in force here (`Δ`) stands for its meaning: it goes
  // where the meaning's first name goes, as Lean's go-to-definition does.
  let symbols = null
  const symbolsKey = `${block.path}:${declarationLine}:${block.source || block.declaration?.text || ''}`
  const symbol = name => {
    if (!symbols) symbols = defs.symbols?.get(symbolsKey) || null
    if (!symbols) {
      symbols = new Map()
      ;(defs.symbols ||= new Map()).set(symbolsKey, symbols)
      // In source order, so a later notation of the same symbol wins; one
      // whose meaning begins with another notation (`D => repeat n po.D`)
      // goes where that one goes.
      for (const n of leanNotationsUsedBy(defs.index, block.path, declarationLine, block.source || block.declaration?.text || '', { imported: true })) {
        const head = meaningHead(n.rhs)
        // Its names are read where it is declared, which may be another file.
        const meaning = head && (resolveLeanIdentifier(defs.index, head, leanScopeAt(defs.index, n.path, n.line)) || resolveLeanIdentifier(defs.index, head, scope)
          || projection(head) || symbols.get(head))
        if (meaning) symbols.set(n.symbol, meaning)
        else symbols.delete(n.symbol)
      }
    }
    return symbols.get(name) || null
  }
  // The symbols that are not names, which the renderer reads whole, longest first.
  let unnamedSymbols = null
  const unnamed = () => {
    if (unnamedSymbols) return unnamedSymbols
    symbol('')
    const name = new RegExp(`^${LEAN_NAME}$`, 'u')
    return (unnamedSymbols = [...symbols.keys()].filter(s => !name.test(s)).sort((a, b) => b.length - a.length))
  }
  // The names the `variable` lines in force bind (`row`, `n`): in the
  // excerpt each is a local, whatever the project declares by that name.
  let variableBound = null
  const isVariable = name => (variableBound ||= leanBoundNames(leanVariablesAt(defs.index, block.path, declarationLine).join('\n'))).has(name)
  // A local's every use is a click that shows where it is bound and where
  // else the excerpt uses it (src/paperLeanJump.ts), as VS Code's
  // go-to-definition does for a local.
  const local = name => ` data-lean-bound="${escapeHtml(name)}"`
  return (text, edits, shortenings = null) => {
    const bound = leanBoundNames(text)
    // A field path after an application (`(row n).u.law`) is read from the
    // function's result type: `row : ∀ n, Row n …` gives `Row.u.law`. Each
    // place the excerpt writes the path must apply the same name.
    let typed = null
    let applied = null
    const appliedPath = full => {
      if (!applied) {
        // Each name written after `(f …).`, with the functions applied there.
        applied = new Map()
        const source = String(text)
        for (let at = source.indexOf(').'); at >= 0; at = source.indexOf(').', at + 2)) {
          NAME_AT.lastIndex = at + 2
          const name = NAME_AT.exec(source)?.[0]
          const open = source.lastIndexOf('(', at)
          if (!name || open < 0 || source.lastIndexOf(')', at - 1) > open) continue
          IDENT_AT.lastIndex = open + 1
          const head = IDENT_AT.exec(source)?.[0]
          if (!applied.has(name)) applied.set(name, new Set())
          applied.get(name).add(head && /\s/.test(source[open + 1 + head.length]) ? head : null)
        }
      }
      const heads = applied.get(full)
      if (!heads || heads.size !== 1) return null
      const head = [...heads][0]
      return !head ? null : bound.has(head) ? projection(`${head}.${full}`, typed ||= binderTypes(text)) : projection(`${head}.${full}`)
    }
    // A field path through a name the excerpt binds, by the type it binds it at.
    const boundPath = full => {
      if (!full.includes('.')) return null
      typed ||= binderTypes(text)
      return mark(projection(full, typed))
    }
    const textual = (_shown, full) => {
      if (bound.has(full.split('.')[0])) return boundPath(full) || mark(appliedPath(full)) || (full.includes('.') ? null : local(full))
      if (!full.includes('.') && isVariable(full)) return local(full)
      return mark(resolveLeanIdentifier(defs.index, full, scope) || projection(full) || symbol(full) || appliedPath(full))
    }
    textual.symbols = unnamed()
    textual.refs = written => commentRef(defs, written, from)
    if (!refs) return textual
    // Lean's own reading of the companion: each excerpt line found in the
    // file is linked by what Lean resolved its names to. A line not in the
    // file (an elaborated statement, which prints full names) is read as text.
    const at = sourceLines(refs.lines, String(text).split('\n'), declarationLine)
    // The type of each term Lean elaborated on those lines, for the hover.
    // The excerpt names its terms by a key; the section writes each distinct
    // set once (termTables): the `variable` lines above every declaration of
    // a file are the same excerpt with the same terms.
    if (refs.terms && shortenings) {
      const placed = excerptTerms(refs, text, shortenings, at, declarationLine, block.endLine || declarationLine,
        shown => shortenLeanNamespaces(shown, defs.rootNamespace))
      if (placed) {
        const json = JSON.stringify(placed)
        const tables = (defs.termTables ||= new Map())
        if (!tables.has(json)) tables.set(json, `t${tables.size}`)
        textual.terms = tables.get(json)
      }
    }
    const seen = new Map()
    const identify = refs.hasReferences ? (shown, full, line) => {
      const source = line === undefined ? null : at[line]
      if (!source) return textual(shown, full)
      const here = (refs.byLine.get(source) || []).filter(ref => ref.text === full || ref.text === shown)
      if (!here.length) {
        // Lean's reading of the path's components, where it recorded them,
        // is read one component at a time.
        const parts = full.split('.')
        if (parts.length > 1 && (refs.byLine.get(source) || []).some(ref => parts.includes(ref.text))) return null
        if (bound.has(parts[0])) return boundPath(full) || mark(appliedPath(full)) || (parts.length > 1 ? null : local(full))
        if (parts.length === 1 && isVariable(full)) return local(full)
        return mark(projection(full) || symbol(full) || appliedPath(full))
      }
      const key = `${line}\u0000${here[0].text}`
      const nth = seen.get(key) || 0
      seen.set(key, nth + 1)
      return mark(here[Math.min(nth, here.length - 1)].name)
    } : textual
    identify.components = true
    identify.symbols = textual.symbols
    identify.refs = textual.refs
    identify.terms = textual.terms
    if (edits && refs.notations.size) {
      // A use's card sits on the notation's own symbol (`P̂[`, not its `]`),
      // or, for a bracketed application, on the name applied.
      const inForce = new Set(leanNotationsUsedBy(defs.index, block.path, declarationLine, block.source || block.declaration?.text || '', { imported: true }).map(n => n.symbol))
      const anchor = (use, rawLine) => {
        const atom = rawLine.slice(use.start, use.end)
        if (inForce.has(atom.trim())) return { start: use.start, end: use.end, shown: atom }
        if (atom !== '(' && atom !== ')' || !use.head) return null
        let open = use.start
        if (atom === ')') {
          for (let depth = 0; open >= 0; open--) {
            if (rawLine[open] === ')') depth++
            else if (rawLine[open] === '(' && --depth === 0) break
          }
          if (open < 0) return null
        }
        let at = open + 1
        while (rawLine[at] === ' ' || rawLine[at] === '@') at++
        NAME_AT.lastIndex = at
        const name = NAME_AT.exec(rawLine)?.[0]
        // The name must be the application's own head, as Lean elaborated it.
        if (!name || name.split('.').at(-1) !== use.head.split('.').at(-1)) return null
        return { start: at, end: at + name.length, shown: name }
      }
      const ranges = notationExcerptRanges(refs, text, edits, declarationLine, block.endLine || declarationLine, anchor, (use, shown) => {
        const link = mark(use.head) || mark(symbol(shown))
        const type = use.elaboratedType && use.elaboratedType !== use.type ? `${use.elaboratedType} (= ${use.type})` : use.type
        return link && `${link} role="button" tabindex="0" data-lean-notation="${escapeHtml(`${shown} : ${type} := ${use.expansion}`)}"`
      })
      identify.notations = line => ranges.get(line) || []
    }
    return identify
  }
  // A resolved project declaration as a link: to its column item, else to
  // its preamble entry. Its reader's restatement stands for it where the
  // project has one.
  function mark(resolved) {
    if (resolved && !defs.index.declarations.has(resolved)) {
      const go = defs.canvas.libraryJump(resolved, from)
      return go ? ` data-lean-def="${escapeHtml(resolved)}"${go}` : null
    }
    if (!resolved) return null
    const restatement = leanRestatement(defs.index, resolved)
    const primary = restatement?.qualified || resolved
    const decl = defs.index.declarations.get(primary)
    if (own(decl) || own(defs.index.declarations.get(resolved))) return null
    if (!defs.used.has(primary)) defs.used.set(primary, { primary, original: restatement ? resolved : null, checkedAt: restatement?.checkedAt || null })
    // A field is read in its structure, which shows every field: the link
    // goes there, and a field has no entry of its own.
    const target = decl?.kind === 'field' && defs.index.declarations.has(decl.structure) ? decl.structure : primary
    const row = defs.rowByDeclaration.get(target) || defs.rowByDeclaration.get(primary) || defs.rowByDeclaration.get(resolved)
    const go = row
      ? ` data-lean-jump-label="${escapeHtml(row.label)}" data-lean-jump-target="${escapeHtml(row.target)}" data-lean-jump-page="${row.clip?.page ?? row.page ?? ''}" data-lean-from="${escapeHtml(from)}"`
      : defs.canvas.jump(target, from)
    return ` data-lean-def="${escapeHtml(primary)}"${go}`
  }
}

// The name a notation's meaning leads with, as Lean's go-to-definition
// reads it: inside a lambda, its body (`fun n => (row n).u.law` leads with
// `(row n).u.law`); a field path after an application is read through the
// applied function (`row.u.law`), whose type says what the path is.
function meaningHead(rhs) {
  let body = String(rhs).trim()
  for (let lambda; (lambda = LAMBDA.exec(body));) body = body.slice(lambda[0].length)
  const applied = APPLIED_PATH.exec(body)
  if (applied) return `${applied[1]}.${applied[2]}`
  return FIRST_NAME.exec(body)?.[0] || null
}
const LAMBDA = /^\(?\s*(?:fun|λ)(?![\p{L}\p{N}_'])[^]*?(?:=>|↦)\s*/u
const APPLIED_PATH = new RegExp(`^\\(+\\s*(${LEAN_IDENT})\\s[^()]*\\)\\.(${LEAN_NAME})`, 'u')
const FIRST_NAME = new RegExp(LEAN_NAME, 'u')

const NAME_AT = new RegExp(LEAN_NAME, 'uy')
const IDENT_AT = new RegExp(LEAN_IDENT, 'uy')
const FIELD_LINE = new RegExp(`^[ \\t]+(${LEAN_IDENT})[ \\t]*:(?!=)[ \\t]*(?:∀[^,\\n]*,[ \\t]*)?([^\\s(){}\\[\\],]+)`, 'gmu')
const binderTypesOf = new Map()

// The type each name in Lean text is bound at, by its head (`Units` for
// `(u : Units n Ω)`, `Row` for `(row : ∀ n, Row n …)`, a structure field's
// type in a `where` block). A name bound at two different types is null, or,
// with `latest` (`variable` commands, each shadowing the last), the last.
function binderTypes(text, { latest = false } = {}) {
  text = String(text)
  // The same block's text is read by each of its excerpts: once per build.
  const key = `${latest ? 1 : 0}${text}`
  const known = binderTypesOf.get(key)
  if (known) return known
  if (binderTypesOf.size > 2000) binderTypesOf.clear()
  const types = new Map()
  binderTypesOf.set(key, types)
  const bind = (name, type) => types.set(name, latest || !types.has(name) || types.get(name) === type ? type : null)
  const code = maskLeanNonCode(text)
  for (const m of code.matchAll(/[({⦃]\s*([^:(){}\[\]⦃⦄]+?)\s*:(?!=)\s*(?:∀[^,]*,\s*)?([^\s(){}\[\],⦃⦄]+)/gu)) {
    for (const name of m[1].trim().split(/\s+/)) bind(name, m[2])
  }
  for (const m of code.matchAll(FIELD_LINE)) bind(m[1], m[2])
  return types
}

// The structure a field's type names, or null: what a field access through
// it reads next. Once per field, for the column.
const fieldStructures = new WeakMap()
function fieldStructure(index, field) {
  let known = fieldStructures.get(index)
  if (!known) fieldStructures.set(index, known = new Map())
  if (known.has(field.qualified)) return known.get(field.qualified)
  const text = index.contents.get(field.path) || ''
  let start = 0
  for (let i = 1; i < field.line && start >= 0; i++) {
    const next = text.indexOf('\n', start)
    start = next < 0 ? -1 : next + 1
  }
  const end = text.indexOf('\n', start)
  const line = start < 0 ? '' : text.slice(start, end < 0 ? undefined : end)
  const head = /:\s*(?:∀[^,]*,\s*)?([^\s(){}\[\],:]+)/u.exec(line)?.[1]
  let structure = head ? resolveLeanIdentifier(index, head, leanScopeAt(index, field.path, field.line)) : null
  if (structure && index.declarations.get(structure)?.kind !== 'structure') structure = null
  known.set(field.qualified, structure)
  return structure
}

function notationExcerptRanges(refs, text, edits, firstLine, lastLine, anchor, link) {
  const ranges = new Map()
  let cursor = firstLine - 1
  let offset = 0
  for (const [index, line] of text.split('\n').entries()) {
    const startOfLine = offset
    offset += line.length + 1
    const wanted = line.trim()
    if (!wanted) continue
    // Only written lines in this declaration can have an elaborated use.
    const limit = Math.min(lastLine, refs.lines.length)
    let source = cursor
    for (; source < limit; source++) {
      const raw = refs.lines[source].trim()
      if (raw === wanted || (raw.startsWith(wanted) && /^\s*:=/.test(raw.slice(wanted.length)))) break
    }
    if (source >= limit) continue
    cursor = source + 1
    const raw = refs.lines[source]
    const indent = line.search(/\S/) - raw.search(/\S/)
    const displayColumn = col => {
      let result = col + indent
      const position = startOfLine + result
      for (const edit of edits) {
        if (edit.offset < startOfLine) continue
        if (edit.offset >= position) break
        if (edit.offset + edit.length > position) return null
        result += edit.shown - edit.length
      }
      return result
    }
    const placed = []
    for (const use of refs.notations.get(source + 1) || []) {
      const at = anchor(use, raw)
      if (!at || at.end + indent > line.length) continue
      const start = displayColumn(at.start), end = displayColumn(at.end)
      if (start === null || end === null || end <= start) continue
      const attrs = link(use, at.shown)
      if (attrs) placed.push({ start, end, attrs })
    }
    // In order, one card to a place.
    const here = []
    for (const range of placed.sort((a, b) => a.start - b.start)) {
      if (range.start >= (here.at(-1)?.end ?? 0)) here.push(range)
    }
    if (here.length) ranges.set(index, here)
  }
  return ranges
}

/**
 * The terms Lean elaborated in an excerpt, placed in the excerpt as it is
 * drawn: `{ texts, at: [[line, start, endLine, end, textIndex], ...] }`, lines
 * 0-based and columns in the drawn line's UTF-16 units, or null when it holds
 * none. `at` gives each excerpt line's line in the file; a line the excerpt
 * cut at its `:=` is found in the declaration by what is left of it.
 * `edits` are the excerpt's namespace shortenings, which move columns. A
 * term that starts or ends outside the excerpt, or inside a shortened name,
 * is left out. `shown` is how the excerpt writes a hover text.
 */
function excerptTerms(refs, text, edits, at, firstLine, lastLine, shown) {
  const limit = Math.min(lastLine, refs.lines.length)
  let cursor = firstLine - 1
  let offset = 0
  const placed = String(text).split('\n').map((line, index) => {
    const startOfLine = offset
    offset += line.length + 1
    let source = at[index] || 0, indent = 0
    const wanted = line.trim()
    if (!source && wanted) {
      for (let i = cursor; i < limit; i++) {
        const raw = refs.lines[i].trim()
        if (!raw.startsWith(wanted) || !/^\s*:=/.test(raw.slice(wanted.length))) continue
        source = i + 1
        indent = line.search(/\S/) - refs.lines[i].search(/\S/)
        break
      }
    }
    if (!source) return null
    if (source > cursor && source <= limit) cursor = source
    // A file column as the drawn line's, or null where it is not drawn.
    const column = col => {
      let result = col + indent
      if (result < 0 || result > line.length) return null
      const position = startOfLine + result
      for (const edit of edits) {
        if (edit.offset < startOfLine) continue
        if (edit.offset >= position) break
        if (edit.offset + edit.length > position) return null
        result += edit.shown - edit.length
      }
      return result
    }
    return { source, column }
  })
  const lineOf = new Map()
  placed.forEach((place, index) => { if (place && !lineOf.has(place.source)) lineOf.set(place.source, index) })
  const texts = [], indexOf = new Map(), rows = []
  placed.forEach((place, index) => {
    if (!place) return
    for (const [, start, endLine, end, text] of refs.terms.starting.get(place.source) || []) {
      const last = endLine === place.source ? index : lineOf.get(endLine)
      if (last === undefined || last < index) continue
      const from = place.column(start), to = placed[last].column(end)
      if (from === null || to === null || (last === index && to <= from)) continue
      const written = refs.terms.texts[text]
      if (!indexOf.has(written)) { indexOf.set(written, texts.length); texts.push(shown(written)) }
      rows.push([index, from, last, to, indexOf.get(written)])
    }
  })
  return rows.length ? { texts, at: rows } : null
}

/** For each excerpt line, the 1-based line of the file it is a copy of, or
 *  null: searched forward from the block's line, then in the whole file. */
function sourceLines(fileLines, excerptLines, from) {
  let cursor = Math.max(0, from - 1)
  return excerptLines.map(line => {
    const want = line.trimEnd()
    if (!want.trim()) return null
    let found = fileLines.findIndex((text, i) => i >= cursor && text.trimEnd() === want)
    if (found < 0) found = fileLines.findIndex(text => text.trimEnd() === want)
    if (found < 0) return null
    cursor = found + 1
    return found + 1
  })
}

const KEYWORD = { theorem: 'theorem', lemma: 'lemma', structure: 'structure', class: 'class', inductive: 'inductive', def: 'def', abbrev: 'abbrev', opaque: 'opaque', axiom: 'axiom', field: 'field' }

function aliasBodyHtml(defs, qualified) {
  const body = defs?.canvas.aliasBody(qualified)
  return body ? [`<div class="lean-alias-body"><span class="lean-doc">Unfolds to</span>`,
    leanCodeBlockHtml(body, { wrap: true }), '</div>', ''] : []
}

/** The terms a section's excerpts name by key (`data-lean-terms="t3"`), each
 * distinct set once: `<template data-lean-terms-of="t3">` holding its JSON.
 * The open tag stands alone on its line, so the JSON after it is an HTML
 * block's text and not Markdown. */
function termTables(defs) {
  if (!defs?.termTables?.size) return []
  const text = json => json.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return [[...defs.termTables].map(([json, key]) => `<template data-lean-terms-of="${key}">\n${text(json)}\n</template>`).join('\n'), '']
}

/** One `<template>` per declaration a section's identifiers name: the card a
 * hover shows. Its HTML carries its own styles: it is drawn outside the
 * section's page. An HTML block, so it holds no blank line. */
function definitionCards(defs, nameOf) {
  if (!defs?.used.size) return []
  // A card's names are links, as the column's are; a name first linked in a
  // card gets its card too, so the cards are drawn until none is new.
  const drawn = new Set()
  const cards = []
  for (let pending = [...defs.used.values()]; pending.length; pending = [...defs.used.values()].filter(u => !drawn.has(u.primary))) {
    for (const use of pending) {
      drawn.add(use.primary)
      cards.push(...definitionCard(defs, nameOf, use))
    }
  }
  return cards
}

function definitionCard(defs, nameOf, { primary, original, checkedAt }) {
  const quiet = 'color: #6a737d;'
  const link = 'cursor: pointer; border-bottom: 1px dotted #8b949e;'
  const card = leanDeclarationCard(defs.index, primary)
  if (!card) return []
  const at = (path, line) => `<span style="${quiet}">${escapeHtml(path)}:${line}</span>`
  const out = [`<template data-lean-def-card="${escapeHtml(primary)}">`]
  const structure = card.kind === 'field' ? `${escapeHtml(shortenLeanNamespaces(card.structure, defs.rootNamespace))}.` : ''
  out.push(`<div style="margin-bottom: 4px;"><span style="color: #c0607a;">${KEYWORD[card.keyword] || escapeHtml(card.keyword)}</span> <strong title="${escapeHtml(primary)}">${structure}${escapeHtml(card.name)}</strong> · ${at(card.path, card.line)}</div>`)
  if (original) {
    const decl = defs.index.declarations.get(original)
    const how = checkedAt ? `paired by <code>#restates</code> at ${at(checkedAt.path, checkedAt.line)}` : 'matched by its <code>Restated.</code> name'
    out.push(`<div style="${quiet} font-size: 0.9em; margin-bottom: 4px;">The reader's restatement of <span title="${escapeHtml(original)}">${escapeHtml(original.split('.').slice(-2).join('.'))}</span> · ${at(decl.path, decl.line)} · ${how}. Lean resolves the name to that original.</div>`)
  }
  const row = defs.rowByDeclaration.get(primary) || (original && defs.rowByDeclaration.get(original))
  if (row) out.push(`<div style="${quiet} font-size: 0.9em; margin-bottom: 4px;">In Paper ⇄ Lean as <span role="button" tabindex="0" data-lean-jump-label="${escapeHtml(row.label)}" data-lean-jump-target="${escapeHtml(row.target)}" data-lean-jump-page="${row.clip?.page ?? row.page ?? ''}" data-lean-from="" style="color: #1d4ed8; ${link}">${escapeHtml(nameOf(row.key))}</span></div>`)
  if (card.doc) out.push(`<div style="color: #4b5563; margin: 2px 0 6px; line-height: 1.45;">${escapeHtml(card.doc)}</div>`)
  // Its names resolved as its entry's are (definitionEntry): each one the
  // column's link to the declaration it names.
  const ns = primary.includes('.') ? primary.split('.')[0] : defs.rootNamespace
  const shown = card.kind === 'field' ? `${shortenLeanNamespaces(card.structure, ns)}.${card.name}` : shortenLeanNamespaces(primary, ns)
  const block = { path: card.path, startLine: card.line, endLine: card.endLine, declaration: { line: card.line, text: card.signature } }
  // Nothing hovers in a card's template: it carries no terms.
  out.push(renderLeanExcerpt(card.signature, { rootNamespace: ns, identify: excerptIdentifiers(defs, block, shown), source: false }))
  out.push(...aliasBodyHtml(defs, primary).filter(Boolean))
  if (card.more > 0) out.push(`<div style="${quiet} font-size: 0.85em; margin-top: 4px;">${card.more} more line${card.more === 1 ? '' : 's'} at ${at(card.path, card.line)}</div>`)
  out.push('</template>')
  return [out.join('\n'), '']
}

// Level with a claim, a section starts with the claim, and not with the column's title.
const ANCHORED_STYLE = `<style>
.tlda-chapter-title { display: none; }
body { padding-top: 0 !important; margin-top: 0 !important; }
.lean-item > h3 { font-size: 1em; font-weight: normal; margin: 0 0 8px; }
.lean-words > :first-child { margin-top: 0; }
</style>`
const SECTION_STYLE = `<style>
.lean-bp { opacity: 0.42; transition: opacity 0.15s ease; }
.lean-bp:hover { opacity: 1; }
.lean-ns { text-decoration: underline dotted rgba(100,116,139,0.45); text-underline-offset: 2px; }
.lean-uses { font-size: 0.84em; color: #57606a; margin: 4px 0 10px; line-height: 1.8; }
.lean-use-chip { display: inline-block; padding: 0 6px; margin: 0 4px 2px 0; border-radius: 4px; background: rgba(100,116,139,0.09); color: #24292f; cursor: pointer; }
.lean-use-chip:hover { background: rgba(37,99,235,0.14); color: #1d4ed8; }
.lean-doc { font-size: 0.88em; color: #4b5563; margin: 2px 0 8px; line-height: 1.45; }
.lean-vars { opacity: 0.55; transition: opacity 0.15s ease; margin-bottom: 4px; }
.lean-vars:hover { opacity: 1; }
/* Nothing in the column folds: a fold opening grew its section and moved
   everything below it on the canvas. What was folded is a labelled block. */
.lean-unfolded { margin: 6px 0 10px; padding-left: 10px; border-left: 2px solid rgba(100,116,139,0.22); }
.lean-unfolded-label { color: #374151; font-size: 0.9em; padding: 2px 0; margin: 0 0 4px; }
.lean-link { border-bottom: 1px dotted rgba(37,99,235,0.22); }
/* A name that opens is drawn in the paper's link color, so what clicks is
   seen before it is hovered. The dark theme inverts the frame, keeping the hue. */
.lean-def { cursor: pointer; color: #2f7d8f !important; }
.lean-def:hover { text-decoration: underline; text-underline-offset: 2px; background: rgba(8,145,178,0.08); border-radius: 2px; }
.lean-item:hover .lean-link { border-bottom-color: rgba(37,99,235,0.6); }
.lean-map { margin: 6px 0 12px; font-size: 0.84em; color: #374151; }
.lean-map-head { color: #57606a; margin-bottom: 3px; }
.lean-map table { border-collapse: collapse; width: 100%; }
.lean-map td { padding: 2px 8px 2px 0; vertical-align: top; border-top: 1px solid rgba(100,116,139,0.12); }
.lean-map td.lean-map-lean { font-family: 'SF Mono', 'Fira Mono', monospace; font-size: 0.95em; color: #24292f; overflow-wrap: anywhere; }
.lean-map td:nth-child(3) { width: 34%; }
.lean-map tr { transition: background 0.12s ease; }
.lean-accept { display: inline-block; min-width: 4.5em; font-size: 0.84em; font-weight: 600; white-space: nowrap; }
td.lean-accept { width: 4.5em; }
.lean-map .explained { color: #57606a; font-style: italic; }
.lean-map .agree { color: #1a7f37; } .lean-map .differ { color: #9a5b00; font-weight: 600; } .lean-map .quiet { color: #6a737d; }
</style>`

function dominantNamespace(record) {
  const counts = new Map()
  for (const row of record.rows || []) {
    for (const block of row.lean?.blocks || []) {
      const name = block.check?.name || block.name || ''
      const dot = name.indexOf('.')
      if (dot > 0) {
        const root = name.slice(0, dot)
        counts.set(root, (counts.get(root) || 0) + 1)
      }
    }
  }
  let best = null, bestCount = 0
  for (const [root, count] of counts) {
    if (count > bestCount) { best = root; bestCount = count }
  }
  return best
}

const isCompactEquationStub = (row, folded) =>
  row.kind === 'equation' && row.lean.pairing === 'none' && !(folded.get(row.key)?.length)

/** One item: what Lean states for it, its status and where the block is. */
/** What the check record says about a theorem's edges against the paper's. */
function edgeMarks(edges, nameOf) {
  if (!edges) return []
  if (!edges.measured) return ['<span style="color: #6a737d;">○ edges not measured: no fresh check record of what its statement uses</span>']
  const list = keys => keys.map(k => escapeHtml(nameOf(k))).join(', ')
  const marks = []
  if (edges.paperOnly.length) marks.push(`<span style="color: #9a5b00; font-weight: 600;">≠ the paper cites, Lean's statement does not use:</span> ${list(edges.paperOnly)}`)
  if (edges.leanOnly.length) marks.push(`<span style="color: #9a5b00; font-weight: 600;">≠ Lean's statement uses, the paper does not cite:</span> ${list(edges.leanOnly)}`)
  if (edges.unmapped.length) marks.push(`<span style="color: #6a737d;">cited with no Lean counterpart:</span> ${list(edges.unmapped)}`)
  if (!edges.paperOnly.length && !edges.leanOnly.length) marks.push(`**↔ edges match${edges.agree.length ? ` (${edges.agree.length})` : ''}**`)
  if (edges.truncated) marks.push('<span style="color: #6a737d;">(Lean graph truncated)</span>')
  return marks
}

/** A chip that jumps from `row` to `dep` in the column. */
function useChip(row, dep, { label = null, tip = null } = {}) {
  const depPage = dep.clip?.page ?? dep.page ?? null
  const samePage = dep.target === row.target && depPage === (row.clip?.page ?? row.page ?? null)
  const pageLabel = depPage && !samePage ? ` · p. ${depPage}` : ''
  const leanNames = dep.lean?.blocks?.map(b => b.name).filter(Boolean) || []
  const title = tip || (leanNames.length
    ? `${leanNames.slice(0, 3).join(', ')} — jump to ${itemName(dep)}${pageLabel} in Paper ⇄ Lean`
    : `Jump to ${itemName(dep)}${pageLabel} in Paper ⇄ Lean`)
  return `<span role="button" tabindex="0" class="lean-use-chip" data-lean-jump-label="${escapeHtml(dep.label)}" data-lean-jump-target="${escapeHtml(dep.target)}" data-lean-jump-page="${depPage ?? ''}" data-lean-from="${escapeHtml(itemName(row))}" title="${escapeHtml(title)}">${escapeHtml(label || itemName(dep))}${pageLabel}</span>`
}

const isObject = row => row?.kind === 'equation' || row?.kind === 'definition' || row?.kind === 'remark'

/** Whether a theorem's edges differ from its statement's citations in a way
 * to read: a cited item Lean does not use, or a hypothesis Lean adds. */
export const edgesDiffer = (edges, rowOf) => edges?.measured && (edges.paperOnly.length > 0 || edges.leanOnly.some(k => !isObject(rowOf(k))))

const STORY = {
  agree: ['agree', "↔ cited, and Lean's statement assumes it"],
  concluded: ['agree', "↔ cited, and Lean's statement concludes it"],
  paperOnly: ['differ', "≠ cited; Lean's statement neither assumes nor concludes it"],
  leanOnly: ['differ', "≠ Lean's statement assumes it; not cited"],
  leanOnlyObject: ['quiet', "Lean's statement assumes this object; not cited"],
  unmapped: ['quiet', 'cited; no Lean counterpart'],
  unmeasured: ['quiet', "○ cited; what Lean's statement assumes is not measured"],
  borrowed: ['differ', '⚠ assumed in Lean, not proved'],
  stronger: ['differ', '⚠ Lean assumes more than the paper states'],
  elsewhere: ['differ', '⚠ not in this statement; the paper says elsewhere'],
  printed: ['agree', 'the paper states it'],
  convention: ['quiet', 'a Lean convention, not an assumption'],
  viaUnused: ['quiet', "cited only via that item; Lean's statement does not name these on their own (that item's Lean may carry them)"],
  explained: ['explained', 'explained in the Lean'],
}

const QUOTED_MATH_RE = /\\\$|\$\$(?:\\[^]|(?!\$\$)[^\\])+\$\$|\$(?!\$)(?:\\[^]|[^\\$\n])+\$/g

/** What the column says of a hypothesis whose printed words the Lean quotes.
 * Markdown typesets their math, which HTML's escapes would break. */
export function quotedHtml(text) {
  const str = String(text ?? '')
  let out = '', at = 0
  for (const match of str.matchAll(QUOTED_MATH_RE)) {
    if (match[0] === '\\$') continue
    out += escapeHtml(str.slice(at, match.index)) + match[0].replace(/</g, '\\lt ').replace(/>/g, '\\gt ')
    at = match.index + match[0].length
  }
  return out + escapeHtml(str.slice(at))
}
const quotedPlace = ({ words, elsewhere }) => `“${words}”${elsewhere ? ` (${elsewhere.file}:${elsewhere.line})` : ''}`
const printedNote = ({ printed }) => `the paper states it: ${printed.map(quotedPlace).join(', ')}`
const strongerNote = ({ printed, adds }) => `${printed.map(quotedPlace).join(', ')}; Lean adds: ${adds.join('; ')}`
const notPrintedNote = hypothesis => hypothesis?.unquoted ? ` (Lean assumes it of ${hypothesis.unquoted.uses} things, and its quotes are for ${hypothesis.unquoted.quotes}: ${hypothesis.printed.map(quotedPlace).join(', ')})` : hypothesis?.notPrinted ? ` (the Lean quotes words the paper doesn't state here or in its running text: ${hypothesis.notPrinted.map(words => `“${words}”`).join(', ')})` : ''

/**
 * The mapping story of a theorem, told under its Lean statement: one line per
 * paper item its statement cites or Lean's statement reaches, and per
 * hypothesis Lean assumes that no paper label names, each with the Lean
 * declarations it is mapped to. The citations are a seed, not the paper's
 * dependency graph; each line is a lead to read, never a verdict. Each line
 * and its declarations in the statement share a link id, lit together on hover.
 */
function mappingStory(row, { rowOf, chip, nextLink, nameOf = k => k.split('\u0000')[1], defs = null }) {
  const edges = row.lean.edges
  if (!edges) return null
  const leanNames = key => {
    const target = rowOf(key)
    if (!target) return []
    // What a statement names: a block's declaration, or a field's structure.
    const names = [...target.lean.blocks.filter(b => b.name).map(b => ({ shown: b.name, token: b.name.split('.').at(-1) })),
      ...target.lean.fields.map(f => ({ shown: `${f.structure}.${f.field}`, token: f.structure.split('.').at(-1) }))]
    return names.filter((n, i) => names.findIndex(m => m.shown === n.shown) === i)
  }
  const lines = []
  const add = (key, story, names = leanNames(key), extra = {}) => lines.push({ key, story, names, link: nextLink(), ...extra })
  if (edges.measured) {
    for (const k of edges.agree) add(k, 'agree')
    for (const k of edges.concluded || []) add(k, 'concluded')
    for (const k of edges.paperOnly) add(k, 'paperOnly')
    // An object Lean's statement is built from (an estimator, a weight) is
    // often printed without a \ref; a hypothesis is what must not hide.
    for (const k of edges.leanOnly) add(k, isObject(rowOf(k)) ? 'leanOnlyObject' : 'leanOnly')
    for (const k of edges.unmapped) add(k, 'unmapped')
    for (const [k, reason] of Object.entries(edges.explained || {})) add(k, 'explained', undefined, { reason })
    // What a cited item brings and Lean does not assume, one line per item
    // it came through: that item may be cited for its conclusion.
    const byVia = new Map()
    for (const k of edges.viaUnused || []) {
      const through = edges.via?.[k] || row.citeVia?.[k]
      if (!byVia.has(through)) byVia.set(through, [])
      byVia.get(through).push(k)
    }
    for (const [through, keys] of byVia) add(null, 'viaUnused', [], { through, keys })
  } else {
    for (const k of row.cites || []) {
      const target = rowOf(k)
      if (!target || target.kind === 'claim' || target.kind === 'section') continue
      add(k, leanNames(k).length ? 'unmeasured' : 'unmapped')
    }
  }
  for (const h of row.lean.leanOnly.filter(item => item.role === 'hypothesis')) add(null, 'borrowed', [{ shown: h.name, token: h.name.split('.').at(-1) }], { hypothesis: h })
  for (const role of ['stronger', 'elsewhere', 'printed']) for (const h of row.lean.leanOnly.filter(item => item.role === role)) add(null, role, [{ shown: h.name, token: h.name.split('.').at(-1) }], { hypothesis: h })
  for (const h of row.lean.leanOnly.filter(item => item.role === 'convention')) add(null, 'convention', [{ shown: h.name, token: h.name.split('.').at(-1) }], { hypothesis: h })
  if (!lines.length) return null
  const links = new Map()
  for (const line of lines) for (const name of line.names) if (!links.has(name.token)) links.set(name.token, line.link)
  const head = edges.measured
    ? "Mapping · what the statement cites ⇄ what Lean's statement assumes or concludes"
    : "Mapping · what the statement cites, and its Lean counterparts · Lean's side not measured: no fresh check record of what its statement uses"
  // Compared with the print as this Lean quoted it, when the paper has changed since.
  const staleHead = row.lean.blocks.some(block => block.kind === 'theorem' && printStale(block))
    ? ' · compared with the statement as this Lean quoted it; the paper has changed it since' : ''
  // Blank lines around quoted TeX let Markdown typeset its math inside the table.
  const cells = lines.map(line => {
    const [tone, base] = STORY[line.story]
    const text = line.reason ? `≈ differs, explained: ${line.reason}` : line.story === 'printed' ? printedNote(line.hypothesis) : line.story === 'stronger' ? `${base}: ${strongerNote(line.hypothesis)}` : line.story === 'elsewhere' ? `${base}: ${line.hypothesis.printed.map(quotedPlace).join(', ')}` : base + notPrintedNote(line.hypothesis)
    // An item cited through another (a cited theorem's conditions, a cited
    // section's assumptions) says which.
    const through = line.key && (edges.via?.[line.key] || row.citeVia?.[line.key])
    const paper = line.keys
      ? `${line.keys.map(chip).join(' ')}<span class="quiet"> via ${escapeHtml(nameOf(line.through))}</span>`
      : line.key ? `${chip(line.key)}${through ? `<span class="quiet"> via ${escapeHtml(nameOf(through))}</span>` : ''}` : '<span class="quiet">—</span>'
    const lean = line.hypothesis
      ? placedName(defs, { ...line.hypothesis, name: line.names[0].shown }, itemName(row), /^(convention|printed)$/.test(line.story) ? 'border-bottom: 1px dotted #6a737d;' : 'border-bottom: 1px dotted #9a5b00;')
      : line.names.length ? line.names.map(n => escapeHtml(n.shown.split('.').slice(-2).join('.'))).join(', ') : '<span class="quiet">—</span>'
    return `<tr data-lk="${line.link}"><td>${paper}</td><td class="lean-map-lean">${lean}</td><td class="${tone}">${line.hypothesis && text.includes('$') ? `\n\n${quotedHtml(text)}\n\n` : escapeHtml(text)}</td><td class="lean-accept"></td></tr>`
  })
  const style = `<style>${lines.map(l => `main:has([data-lk="${l.link}"]:hover) [data-lk="${l.link}"]`).join(',\n')} { background: rgba(37,99,235,0.16); border-radius: 3px; }${cells.some(cell => cell.includes('\n\n')) ? ' .lean-map td p { margin: 0; }' : ''}</style>`
  return { links, html: `<div class="lean-map">${style}<div class="lean-map-head">${escapeHtml(head + staleHead)}${edges.truncated ? ' · Lean graph truncated' : ''}</div><table>${cells.join('')}</table></div>` }
}

function itemMarkdown(row, { resultsAbout = false, note = '', rootNamespace = null, uses = [], nameOf = k => k.split('\u0000')[1], rowOf = () => null, chip = null, nextLink = null, defs = null, printedAt = null } = {}) {
  const out = []
  const lean = row.lean
  const pairs = paperLeanStatementBlocks(row.kind, lean.blocks)
  // A remark may contain independent results. Give each its own check and proof.
  const separate = row.kind === 'remark' && pairs.some(b => b.provedBy)
  // An assumption's or definition's statement is its definition; a theorem
  // beside it is a result about it (a sufficient condition), which neither
  // gives the item its status nor counts in its mapping.
  const theorem = separate ? null : lean.blocks.find(b => b.kind === 'theorem' && (row.kind === 'claim' || b.provedBy))
  const about = row.kind === 'claim' ? [] : lean.blocks.filter(b => b.kind === 'theorem' && !b.provedBy && b.qualified)
  // A theorem with Lean tells its mapping under its statement; the marks and
  // chips above the statement are for the rest.
  const story = chip && nextLink ? mappingStory(row, { rowOf, chip, nextLink, nameOf, defs }) : null
  // What proves the result, and where its argument is (`-- argument: <name>`
  // in the block): each opens its declaration, drawn with its proof.
  const proofLink = (qualified, title) => {
    const shown = escapeHtml(qualified.split('.').slice(-2).join('.'))
    const go = defs?.canvas.jump(qualified, itemName(row), { proof: true })
    return go ? `<span role="button" tabindex="0" class="lean-def"${go} title="${escapeHtml(title)}">${shown}</span>` : shown
  }
  const statementMarks = (theorem, blocks, about = []) => {
    const argumentNames = defs ? [...new Set(blocks.flatMap(block => [...String(block.source || '').matchAll(/^\s*--\s*argument:\s*(.+?)\s*$/gm)]
      .flatMap(m => m[1].split(/[\s,]+/).filter(Boolean))
      .map(name => resolveLeanIdentifier(defs.index, name, leanScopeAt(defs.index, block.path, block.declaration?.line || block.startLine)))
      .filter(Boolean)))] : []
    // A stale pairing never reads as a plain ✓: Lean's result stands, beside
    // a statement the paper no longer prints.
    const stale = printStale(theorem)
    const checkMark = theorem?.check ? STATUS[theorem.check.status] || theorem.check.status : null
    return [
      checkMark && stale
        ? `<span style="color: #9a5b00;">${checkMark.replace(/^✓ checked$/, '✓ Lean checked').replace(/^◐ partial$/, '◐ Lean partial')} · ⚠ ${stale}</span>`
        : checkMark,
      !theorem && blocks.some(printStale) ? `<span style="color: #9a5b00;">⚠ ${printStale(blocks.find(printStale))}</span>` : null,
      theorem?.check?.provedBy ? `proved by ${proofLink(theorem.check.provedBy, 'Open the declaration that proves it, with its proof')}` : null,
      argumentNames.length ? `argument: ${argumentNames.map(q => proofLink(q, 'Open the argument, with its proof')).join(', ')}` : null,
      about.length ? `Lean result about it: ${about.map(b => `${proofLink(b.qualified, 'Open this result, with its proof')}${b.check && !resultsAbout ? ` (${STATUS[b.check.status] || b.check.status})` : ''}`).join(', ')}` : null,
      theorem?.check?.assumes?.length ? `assumes ${theorem.check.assumes.join(', ')}` : null,
    ].filter(Boolean).map(mark => `**${mark}**`)
  }
  const compared = separate ? pairs.filter(b => !b.provedBy) : theorem ? [theorem] : pairs
  const plainMarks = statementMarks(theorem, compared, about)
  if (PAIRING[lean.pairing] && !resultsAbout) plainMarks.push(`**${PAIRING[lean.pairing]}**`)
  const externalHyps = story ? [] : lean.leanOnly.filter(item => item.role === 'hypothesis')
  if (externalHyps.length) {
    const links = externalHyps.map(item => placedName(defs, item, itemName(row), 'color: #9a5b00; font-weight: 600; border-bottom: 1px dotted #9a5b00;') + quotedHtml(notPrintedNote(item))).join(', ')
    const label = separate ? (externalHyps.length === 1 ? 'Lean hypothesis' : 'Lean hypotheses') : '⚠ assumed in Lean, not proved'
    plainMarks.push(`<span style="color: #9a5b00; font-weight: 600;">${label}:</span> ${links}`)
  }
  for (const [role, note] of [['stronger', strongerNote], ['elsewhere', item => item.printed.map(quotedPlace).join(', ')]]) {
    const hyps = story ? [] : lean.leanOnly.filter(item => item.role === role)
    if (hyps.length) plainMarks.push(`<span style="color: #9a5b00; font-weight: 600;">${STORY[role][1]}:</span> ${hyps.map(item => `${placedName(defs, item, itemName(row), 'color: #9a5b00; font-weight: 600; border-bottom: 1px dotted #9a5b00;')}, ${quotedHtml(note(item))}`).join('. ')}`)
  }
  const printedHyps = story ? [] : lean.leanOnly.filter(item => item.role === 'printed')
  if (printedHyps.length) plainMarks.push(`<span style="color: #6a737d;">Lean hypotheses:</span> ${printedHyps.map(item => `${placedName(defs, item, itemName(row), 'color: #6a737d; border-bottom: 1px dotted #6a737d;')}, ${quotedHtml(printedNote(item))}`).join('; ')}`)
  const conventions = story ? [] : lean.leanOnly.filter(item => item.role === 'convention')
  if (conventions.length) {
    const links = conventions.map(item => placedName(defs, item, itemName(row), 'color: #6a737d; border-bottom: 1px dotted #6a737d;')).join(', ')
    plainMarks.push(`<span style="color: #6a737d;">Lean conventions, not assumptions:</span> ${links}`)
  }
  // What a claim cites isn't measured on a Quarto page.
  if (!story && !row.anchor) plainMarks.push(...edgeMarks(lean.edges, nameOf))
  // Quotes of no TeX: nothing compares the pairing with the print.
  const quoted = separate ? pairs : compared
  if (quoted.length && quoted.every(block => block.print?.status === 'commentary')) {
    plainMarks.push('<span style="color: #6a737d; font-weight: normal;">pairing not compared with the print</span>')
  }
  const where = row.page ? ` · p. ${row.page}` : ''
  // A statement with several labels is found by any of them.
  const anchor = row.label ? [row.label, ...row.aliases || []].map(label => `<span id="${paperLeanAnchor(label)}" data-lean-label="${escapeHtml(label)}" data-lean-target="${escapeHtml(row.target)}"></span>`).join('') : ''
  const title = row.kind === 'equation' ? '' : row.title?.split(/(\$[^$]+\$)/g)
    .map((part, i) => i % 2 ? part : escapeHtml(part)).join('')
  // Every item is a block, so a highlight inside it says which item it is
  // on; the empty mark is where your highlighter judgment of it is shown.
  out.push('<div class="lean-item">', '')
  if (!row.anchor) out.push(`### ${anchor}${itemName(row)}${title ? ` · ${title}` : ''}${note ? `${where} · ${note}` : ''} <span class="lean-accept"></span>`, '')
  if (row.words) {
    const words = (pairs.find(block => block.print?.words)?.print.words || row.words).replace(/^\p{Ll}/u, letter => letter.toUpperCase()).replace(/\s*\$\$\s*([\s\S]+?)\s*\$\$\s*/g, (_all, tex) => `\n\n$$\n${tex}\n$$\n\n`).trim()
    out.push('<div class="lean-words">', '', words, '', '</div>', '')
  }
  // Beside a claim of a Quarto page, Lean that nobody has checked says no more than that.
  if (row.anchor && !pairs.some(block => block.check && block.check.status !== 'not-checked')) return [...out, `### ${anchor}**○ not checked here yet** <span class="lean-accept"></span>`, '', '</div>', '']
  if (plainMarks.length && !row.anchor) out.push(plainMarks.join(' · '), '')
  const changes = compared.filter(printStale).flatMap(block => printChangesHtml(block, row.label))
  if (!row.anchor) out.push(...changes)
  if (uses.length && !story) {
    const chips = uses.map(entry => useChip(row, entry.target, entry)).join('')
    out.push(`<div class="lean-uses">Uses: ${chips}</div>`, '')
  }
  const declared = new Set()
  // A result shown in full carries its own status, as a remark's results do.
  for (const block of resultsAbout ? about : pairs) {
    const qualified = block.check?.name || block.name || ''
    const blockNs = qualified.includes('.') ? qualified.split('.')[0] : rootNamespace
    const displayName = block.name ? shortenLeanNamespaces(block.name, blockNs) : 'header only'
    const nameHtml = displayName !== block.name && block.name
      ? `<strong title="${escapeHtml(block.name)}">${escapeHtml(displayName)}</strong>`
      : `**${escapeHtml(displayName)}**`
    // Beside a claim there is no title above its words: the line with the theorem is the entry's heading, and says what the check found.
    const entry = row.anchor && block === pairs[0]
    out.push(`${entry ? `### ${anchor}${plainMarks.map(mark => `${mark} · `).join('')}` : ''}${nameHtml} · ${block.kind}${block.part ? ` · ${block.part}` : ''} · ${fileLine(block.path, block.startLine)}${entry ? ' <span class="lean-accept"></span>' : ''}`, '')
    if (entry) out.push(...changes)
    if (resultsAbout || (separate && block.provedBy)) {
      const marks = statementMarks(block, [block])
      if (marks.length) out.push(marks.join(' · '), '')
      if (printStale(block)) out.push(...printChangesHtml(block, row.label))
    }
    if (block.kind === 'theorem' && (block.check?.statement || block.check?.status === 'stale')) {
      const doc = extractDocstring(block.declaration?.text)
      if (doc && !isRedundantDocstring(doc, row)) {
        out.push(`<p class="lean-doc">${escapeHtml(doc)}</p>`, '')
      }
    }
    // For SHA-verified checked/partial theorems, show the concise authored
    // signature (preserving binder names and inline audit notes) up front and
    // keep the raw kernel-elaborated type one click away below it.
    const verifiedStatus = block.check?.status === 'checked' || block.check?.status === 'partial'
    // A block edited after its Lean check is shown as it now reads. Its
    // record's statement is the text before the edit: showing that left the
    // reader looking at the old Lean with nothing saying a change was waiting.
    const stale = block.check?.status === 'stale'
    const recordStatement = stale ? null : block.check?.statement
    if (stale) {
      const when = block.check.checkedAt ? ` (last checked ${escapeHtml(String(block.check.checkedAt).replace('T', ' ').slice(0, 16))} UTC)` : ''
      out.push(`<p class="lean-doc" style="color: #9a5b00;">Edited after its last Lean check${when}. This is the Lean as it now reads; Lean has not checked it yet.</p>`, '')
    }
    // A proved-by definition states the claim in its body: shown whole.
    const authored = block.kind === 'theorem' && ((verifiedStatus && recordStatement) || stale)
      ? (block.provedBy ? definitionText(block.declaration?.text) : authoredTheoremSignature(block.declaration?.text))
      : null
    const identify = excerptIdentifiers(defs, block, itemName(row))
    // The elaborated statement already carries the section's variables.
    if (authored || !recordStatement) out.push(...variablesHtml(defs, block, blockNs, itemName(row)))
    if (authored) {
      out.push(anchorDeclarations(renderLeanExcerpt(authored, { rootNamespace: blockNs, isStructure: false, links: story?.links, identify }), block, row.target, declared), '')
      out.push(...aliasBodyHtml(defs, block.qualified))
      // Claims can stand close together: a second copy of each would push the ones below away from theirs.
      if (recordStatement && !row.anchor) {
        out.push(...unfolded('Kernel-elaborated type'))
        out.push(renderLeanExcerpt(recordStatement, { rootNamespace: blockNs, isStructure: false, identify, sourceNotation: false, source: false }), '')
        out.push(close, '')
      }
    } else {
      // A block of several declarations (a part (a) stated beside the
      // structure holding (b) and (c)) is shown whole: every one is the item.
      const text = recordStatement || (block.declarations?.length > 1 ? leanCode(block.source) : null) || block.declaration?.text || leanCode(block.source)
      if (text) out.push(anchorDeclarations(renderLeanExcerpt(text, { rootNamespace: blockNs, isStructure: block.kind === 'structure', links: block.kind === 'theorem' ? story?.links : null, identify, sourceNotation: !recordStatement, source: !recordStatement }), block, row.target, declared), '',
        ...aliasBodyHtml(defs, block.qualified))
    }
    out.push(...printedAtLines(block, row.target, printedAt))
  }
  if (story) out.push(story.html, '')
  if (row.kind === 'claim') for (const block of lean.blocks.filter(b => b.kind === 'structure')) {
    const fieldCount = block.fields?.length || 0
    const countNote = fieldCount ? ` · ${fieldCount} fields` : ''
    const text = block.declaration?.text || leanCode(block.source)
    if (text) {
      out.push(...unfolded(`<strong>${escapeHtml(block.name)}</strong> · bundled hypotheses${countNote}`))
      out.push(`${fileLine(block.path, block.startLine)}`, '')
      out.push(...variablesHtml(defs, block, rootNamespace, itemName(row)))
      out.push(renderLeanExcerpt(text, { rootNamespace, isStructure: true, identify: excerptIdentifiers(defs, block, itemName(row)) }), '')
      out.push(close, '')
    } else {
      out.push(`Hypotheses bundled under this label: **${escapeHtml(block.name)}** · ${fileLine(block.path, block.startLine)}`, '')
    }
  }
  if (lean.fields.length) {
    out.push('Fields that name it:', '')
    for (const field of lean.fields) out.push(`- ${field.part ? `(${field.part}) ` : ''}${escapeHtml(`${field.structure}.${field.field}`)} · ${fileLine(field.path, field.line)}`)
    out.push('')
  }
  if (lean.hiddenFields.length) {
    out.push(...unfolded(`${lean.hiddenFields.length} Lean convention${lean.hiddenFields.length === 1 ? '' : 's'} not printed in paper`))
    for (const field of lean.hiddenFields) out.push(`- ${escapeHtml(`${field.structure}.${field.field}`)} · ${escapeHtml(field.comment)}`)
    out.push('', close, '')
  }
  out.push('</div>', '')
  return out
}

// An equation whose only Lean is ordinary theorems: each is a result about it, such
// as an identity that Lean proves, with a status of its own. Nothing is mismatched.
const onlyResultsAbout = row => row.kind === 'equation' && row.lean?.pairing === 'kind-mismatch'
  && row.lean.blocks.every(b => b.kind === 'theorem' && b.qualified && !b.provedBy)

/**
 * The paper's Lean, as one document read beside the paper: the items the
 * body results' statements reach, grouped by the paper page they are printed
 * on, in the order they appear there. What a proof needs beyond that is
 * listed under the item whose proof needs it.
 */
export function paperLeanSections(record, { leanIndex = null, leanRefs = null, printedAt = null } = {}) {
  const reached = record.rows.slice(0, record.reached).filter(row => !row.repeat)
  const byKey = new Map(reached.map(row => [row.key, row]))
  // The item a proof-only row is folded under: the nearest ancestor reached
  // without a proof edge, at the proof edge that first leaves it.
  const owner = row => {
    let found = null
    for (let at = row; at && at.parent; at = byKey.get(at.parent)) if (at.via === 'proof') found = at.parent
    return found
  }
  const folded = new Map()
  const shown = []
  // An equation with a theorem of its own is shown where it is printed, also when
  // only a proof cites it; the list under that proof points to it.
  const provedInPlace = new Map()
  for (const row of reached) {
    if (row.kind === 'section') continue
    const by = owner(row)
    if (by === null) { shown.push(row); continue }
    if (!folded.has(by)) folded.set(by, [])
    folded.get(by).push(row)
    if (row.clip && row.kind === 'equation' && row.lean?.blocks?.some(b => b.kind === 'theorem')) { provedInPlace.set(row.key, by); shown.push(row) }
  }
  // A result of the body stands at its own page; a proof that uses it points there.
  for (const use of record.rows.slice(0, record.reached)) {
    const row = use.repeat && use.via === 'proof' ? byKey.get(use.key) : null
    const by = row?.via === 'body' ? owner(use) : null
    if (by === null || by === row.key || folded.get(by)?.includes(row)) continue
    if (!folded.has(by)) folded.set(by, [])
    folded.get(by).push(row)
  }
  // A result Lean states that no body result reaches (a supplement headline)
  // is shown beside its page too, never left out of the column; so is any
  // other item paired with Lean, such as an equation nothing cites (the
  // estimator, the balancing problems), which is what a statement is about,
  // and an equation with only a result about it, which is shown as that.
  const standalone = new Set()
  for (const row of record.rows.slice(record.reached)) {
    if (row.repeat || row.kind === 'section') continue
    const theorem = row.kind === 'claim' && row.lean?.blocks?.some(b => b.kind === 'theorem')
    if (!theorem && !onlyResultsAbout(row) && !(row.lean?.pairing === 'paired' && row.lean.blocks?.length)) continue
    standalone.add(row.key)
    shown.push(row)
  }
  const byPage = new Map()
  for (const row of shown) {
    const key = row.clip ? `${row.target}\u0000${row.clip.page}` : `${row.target}\u0000${row.place ?? ''}`
    if (!byPage.has(key)) byPage.set(key, [])
    byPage.get(key).push(row)
  }
  const order = [...byPage.keys()].sort((a, b) => {
    const [ta, pa] = a.split('\u0000'), [tb, pb] = b.split('\u0000')
    const ia = record.targets.findIndex(t => t.target === ta), ib = record.targets.findIndex(t => t.target === tb)
    return ia - ib || (Number(pa) || Infinity) - (Number(pb) || Infinity)
  })
  const proofCount = [...folded.values()].reduce((n, rows) => n + rows.length, 0)
  const primary = record.targets[0]?.target
  const rootNamespace = dominantNamespace(record)
  const rowByKey = new Map(record.rows.filter(r => !r.repeat).map(r => [r.key, r]))
  const nameOf = k => rowByKey.has(k) ? itemName(rowByKey.get(k)) : k.split('\u0000')[1]
  const rowOf = k => rowByKey.get(k) || null
  let links = 0
  const nextLink = () => `lk${++links}`
  // The column's item for each declaration a block of a shown item states:
  // where an identifier naming that declaration goes.
  const rowByDeclaration = new Map()
  for (const row of [...shown, ...[...folded.values()].flat()]) {
    for (const block of row.lean?.blocks || []) if (block.qualified && !rowByDeclaration.has(block.qualified)) rowByDeclaration.set(block.qualified, row)
  }
  // One line for the whole paper: how many mapped theorems' edges match the
  // paper's, differ, or have no check record that says.
  // Counted over what the column shows, so every theorem counted has a place.
  const withEdges = [...new Set([...shown, ...[...folded.values()].flat()])].filter(r => r.lean?.edges)
  const differ = withEdges.filter(r => edgesDiffer(r.lean.edges, k => rowByKey.get(k)))
  const unmeasured = withEdges.filter(r => !r.lean.edges.measured).length
  const explainedCount = withEdges.filter(r => !edgesDiffer(r.lean.edges, k => rowByKey.get(k)) && Object.keys(r.lean.edges.explained || {}).length).length
  const edgeSummary = withEdges.length
    ? `Edges, for ${withEdges.length} mapped theorem${withEdges.length === 1 ? '' : 's'}, against what each statement cites: ${withEdges.length - differ.length - unmeasured - explainedCount} agree, ${explainedCount ? `${explainedCount} differ with a reason in the Lean, ` : ''}${differ.length} differ unexplained${differ.length ? ` (${differ.map(itemName).join(', ')})` : ''}, ${unmeasured} not measured.`
    : ''
  const shownKeys = new Set(shown.map(r => r.key))
  // A chip goes to an item the column draws; a section has no entry of its own.
  const drawn = new Set([...shownKeys, ...[...folded.values()].flat().map(r => r.key)])
  const directChildren = new Map()
  for (const edge of record.rows.slice(0, record.reached)) {
    if (!edge.parent) continue
    if (!directChildren.has(edge.parent)) directChildren.set(edge.parent, [])
    directChildren.get(edge.parent).push(edge)
  }
  const usesForClaim = row => {
    if (row.kind !== 'claim') return []
    const seen = new Set([row.key])
    const result = []
    const usable = target =>
      target && shownKeys.has(target.key)
      && !(target.kind === 'equation' && target.lean?.pairing === 'none')
    for (const edge of directChildren.get(row.key) || []) {
      if (edge.via !== 'statement' && edge.via !== 'lean') continue
      const target = byKey.get(edge.key)
      if (!target || seen.has(target.key)) continue
      seen.add(target.key)
      if (target.kind === 'section') {
        const members = []
        for (const m of directChildren.get(target.key) || []) {
          if (m.via !== 'section') continue
          const mt = byKey.get(m.key)
          if (!mt || seen.has(mt.key)) continue
          seen.add(mt.key)
          if (usable(mt)) members.push(mt)
        }
        if (members.length >= 3) {
          const secLabel = `${itemName(target)} (${members.length})`
          result.push({
            target: members[0],
            label: secLabel,
            tip: `${members.map(itemName).join(', ')} — jump to first in Paper ⇄ Lean`,
          })
        } else {
          for (const mt of members) result.push({ target: mt })
        }
        continue
      }
      if (usable(target)) result.push({ target })
    }
    return result
  }
  const canvas = leanIndex && primary ? definitionsOnCanvas(leanIndex, primary, leanRefs) : null
  // The paper item each declaration is printed as: the first item whose
  // Lean block declares it, whether or not the column shows that item.
  if (canvas) {
    // The paper's items by label, for a `\ref{label}` in a Lean comment, and
    // which of them the column draws.
    canvas.labelRows = new Map()
    for (const row of record.rows) {
      if (row.repeat || !row.label) continue
      for (const label of [row.label, ...row.aliases || []]) {
        if (!canvas.labelRows.has(label)) canvas.labelRows.set(label, [])
        canvas.labelRows.get(label).push(row)
      }
    }
    canvas.drawn = drawn
    canvas.printed = new Map()
    for (const row of record.rows) {
      if (row.repeat) continue
      for (const block of row.lean?.blocks || []) {
        const ns = block.qualified?.includes('.') ? block.qualified.slice(0, block.qualified.lastIndexOf('.')) : ''
        const names = [block.qualified, ...(block.declarations || []).map(name => ns ? `${ns}.${name}` : name)]
        for (const name of names) if (name && !canvas.printed.has(name)) canvas.printed.set(name, row)
      }
    }
  }
  // Drawn twice when there is a preamble: once to learn which result names
  // which declarations, then with each local preamble above its result.
  const render = (local = new Map()) => order.map((key, index) => {
    const [target, pageText] = key.split('\u0000')
    const page = Number(pageText) || null
    const out = [SECTION_STYLE, '']
    const defs = sectionDefinitions(canvas, rowByDeclaration, rootNamespace)
    const anchor = record.anchored ? byPage.get(key)[0].anchor : null
    if (index === 0 && !anchor) out.push(`What the body results use, beside the page it is printed on. Build ${record.revision.slice(0, 7)}.${proofCount ? ` ${proofCount} items used only in proofs are listed under the result whose proof uses them.` : ''}`, '')
    if (index === 0 && edgeSummary && !anchor) out.push(edgeSummary, '')
    // The column already carries the title "Paper ⇄ Lean"; the heading names the page.
    if (anchor) out.push(ANCHORED_STYLE, '')
    else out.push(`## ${page ? `p. ${page}` : 'No printed position'}${target !== primary ? ` · ${target}` : ''}`, '')
    // Source order within one file; a label's extent can be the whole page.
    const items = byPage.get(key).sort((a, b) => a.file && a.file === b.file ? a.line - b.line : (a.clip?.yTop ?? 0) - (b.clip?.yTop ?? 0))
    let eqStubs = []
    const flushEqStubs = () => {
      if (!eqStubs.length) return
      const labels = eqStubs.map(row =>
        `<span id="${paperLeanAnchor(row.label)}" data-lean-label="${escapeHtml(row.label)}" data-lean-target="${escapeHtml(row.target)}">${escapeHtml(itemName(row))}</span>`
      ).join(', ')
      out.push(`<p style="color: #6a737d; font-size: 0.85em; margin: 4px 0 10px;">No separate Lean block: ${labels}</p>`, '')
      eqStubs = []
    }
    for (const row of items) {
      if (isCompactEquationStub(row, folded)) {
        eqStubs.push(row)
        continue
      }
      flushEqStubs()
      if (canvas) canvas.referrer = `row:${row.key}`
      if (local.has(row.key)) out.push(...localPreamble(defs, local.get(row.key), itemName(row)))
      out.push(...itemMarkdown(row, { resultsAbout: onlyResultsAbout(row), note: standalone.has(row.key) ? 'outside the main theorems’ closure' : provedInPlace.has(row.key) ? `used in the proof of ${nameOf(provedInPlace.get(row.key))}` : '', rootNamespace, uses: usesForClaim(row), nameOf, rowOf, nextLink, defs, printedAt, chip: k => drawn.has(k) ? useChip(row, rowOf(k)) : escapeHtml(nameOf(k)) }))
      const proof = folded.get(row.key)
      if (!proof?.length) continue
      out.push(...unfolded(`Used in the proof of ${itemName(row)} · ${proof.length} items`, 'lean-proof-uses'))
      for (const used of proof) out.push(...(provedInPlace.has(used.key) || used.via === 'body'
        ? [`<div class="lean-uses">${useChip(row, used)}</div>`, '']
        : itemMarkdown(used, { resultsAbout: onlyResultsAbout(used), note: 'used in proof', rootNamespace, nameOf, defs, printedAt })))
      out.push(close, '')
    }
    if (canvas) canvas.referrer = null
    flushEqStubs()
    out.push(...definitionCards(defs, nameOf))
    out.push(...termTables(defs))
    // In <main>, so the page reports its content's height (html-injector
    // contentHeight), not the frame's: a section is stacked by that height.
    return { target, page: anchor ? null : page, ...(anchor ? { anchor } : {}), markdown: anchorLeanLines(['<main>', '', ...out, '', '</main>'].join('\n')) }
  })
  const sections = render()
  if (!canvas?.queued.size && !canvas?.libraryQueued.size) return sections
  const { main, shared, local } = placePreambles(canvas, rowByDeclaration, rootNamespace, shown, primary)
  links = 0
  // The main preamble goes below the paper's pages: each page's Lean stays
  // level with its page, and a name opens its definition in the DocView.
  return [...render(local), preambleSection(canvas, rowByDeclaration, rootNamespace, nameOf, main, shared)]
}

/**
 * Which preamble each declaration goes in. What a main-text result names, or
 * what that names in turn, is in the main preamble; what only one supplement
 * result reaches is in that result's local preamble; what several supplement
 * results share, and no main-text result reaches, is in the main preamble
 * under its own heading.
 */
function placePreambles(canvas, rowByDeclaration, rootNamespace, shown, primary) {
  // Every declaration the column reaches, and what each one names.
  const scratch = sectionDefinitions(canvas, rowByDeclaration, rootNamespace)
  for (let pending = [...canvas.queued.keys()]; pending.length; pending = [...canvas.queued.keys()].filter(q => !canvas.names.has(`decl:${q}`))) {
    for (const qualified of pending) {
      canvas.referrer = `decl:${qualified}`
      canvas.names.set(canvas.referrer, canvas.names.get(canvas.referrer) || new Set())
      definitionEntry(scratch, qualified)
    }
  }
  canvas.referrer = null
  const reachedBy = new Map() // declaration → the shown results that reach it
  for (const row of shown) {
    const seen = new Set()
    const stack = [...(canvas.names.get(`row:${row.key}`) || [])]
    while (stack.length) {
      const q = stack.pop()
      if (seen.has(q)) continue
      seen.add(q)
      if (!reachedBy.has(q)) reachedBy.set(q, [])
      reachedBy.get(q).push(row)
      stack.push(...(canvas.names.get(`decl:${q}`) || []))
    }
  }
  const main = [], shared = [], local = new Map()
  for (const q of canvas.queued.keys()) {
    const rows = reachedBy.get(q) || []
    if (!rows.length || rows.some(row => row.target === primary)) main.push(q)
    else if (rows.length === 1) {
      if (!local.has(rows[0].key)) local.set(rows[0].key, [])
      local.get(rows[0].key).push(q)
    } else shared.push(q)
  }
  return { main, shared, local }
}

const inSourceOrder = (index, names) => names.map(q => index.declarations.get(q))
  .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line).map(decl => decl.qualified)

/** One result's local preamble, just above it: what only it names. */
function localPreamble(defs, names, owner) {
  const out = unfolded(`Preamble · ${names.length} definition${names.length === 1 ? '' : 's'} only ${escapeHtml(owner)} uses`, 'lean-preamble')
  for (const q of inSourceOrder(defs.index, names)) out.push(...definitionEntry(defs, q))
  out.push(close, '')
  return out
}

/**
 * The column's main preamble: one entry for each project declaration the
 * main-text results name that no item of the column states, and for each
 * one those entries name in turn. It follows the paper's pages, in file and
 * line order, and is read through the names that open it rather than top to
 * bottom. What several supplement results share follows under its own
 * heading.
 */
function preambleSection(canvas, rowByDeclaration, rootNamespace, nameOf, main, shared) {
  const defs = sectionDefinitions(canvas, rowByDeclaration, rootNamespace)
  const out = [SECTION_STYLE, '', '## Preamble', '',
    `<p class="lean-doc">What the main results' Lean names and no paper item states: ${main.length} definition${main.length === 1 ? '' : 's'}. Click a name in the column to read its definition. A supplement result's own definitions are just above it.</p>`, '']
  for (const q of inSourceOrder(canvas.index, main)) out.push(...definitionEntry(defs, q))
  if (shared.length) {
    out.push('## Shared by supplement results', '', `<p class="lean-doc">Named by more than one supplement result and by no main result: ${shared.length}.</p>`, '')
    for (const q of inSourceOrder(canvas.index, shared)) out.push(...definitionEntry(defs, q))
  }
  if (canvas.libraryQueued.size) {
    const names = [...canvas.libraryQueued].sort((a, b) => canvas.library.get(a).module.localeCompare(canvas.library.get(b).module) || a.localeCompare(b))
    out.push('## Mathlib and Lean', '', `<p class="lean-doc">The library declarations the column's Lean names: ${names.length}, each as its library's source states it.</p>`, '')
    for (const name of names) out.push(...libraryEntry(canvas, name))
  }
  out.push(...definitionCards(defs, nameOf))
  out.push(...termTables(defs))
  return { target: canvas.target, page: null, name: `${canvas.target}-preamble`, markdown: anchorLeanLines(['<main>', '', ...out, '', '</main>'].join('\n')) }
}

function definitionEntry(defs, qualified) {
  const card = leanDeclarationCard(defs.index, qualified, { lines: Infinity })
  const original = [...defs.index.restated].find(([, copy]) => copy.copy === qualified)?.[0]
    || (qualified.includes('.Restated.') ? qualified.replace('.Restated.', '.') : null)
  const label = declarationLabel(qualified)
  const anchor = `<span id="${paperLeanAnchor(label)}" data-lean-label="${escapeHtml(label)}" data-lean-target="${escapeHtml(defs.canvas.target)}"></span>`
  const ns = qualified.includes('.') ? qualified.split('.')[0] : defs.rootNamespace
  const shown = card.kind === 'field' ? `${shortenLeanNamespaces(card.structure, ns)}.${card.name}` : shortenLeanNamespaces(qualified, ns)
  // Its text, so the notation its definition uses is shown above it, linked.
  const block = { path: card.path, startLine: card.line, endLine: card.endLine, declaration: { line: card.line, text: card.signature } }
  const out = ['<div class="lean-decl">', '',
    `### ${anchor}<span style="color: #c0607a;">${KEYWORD[card.keyword] || escapeHtml(card.keyword)}</span> <span title="${escapeHtml(qualified)}">${escapeHtml(shown)}</span>`, '',
    `${fileLine(card.path, card.line)}${original && defs.index.declarations.has(original) ? ` · <span style="color: #6a737d; font-size: 0.85em;">the reader's restatement of ${escapeHtml(original.split('.').slice(-2).join('.'))} · ${escapeHtml(defs.index.declarations.get(original).path)}:${defs.index.declarations.get(original).line}</span>` : ''}`, '']
  // The paper item it is printed as, linked when the column shows that item.
  const printed = defs.canvas.printed?.get(qualified) || (original && defs.canvas.printed?.get(original))
  if (printed) {
    const page = printed.clip?.page ?? printed.page
    const where = `${escapeHtml(itemName(printed))}${page ? ` · p. ${page}` : ''}`
    const inColumn = [...defs.rowByDeclaration.values()].includes(printed)
    out.push(`<p class="lean-printed" style="color: #6a737d; font-size: 0.85em;">printed as ${inColumn
      ? `<span role="button" tabindex="0" class="lean-use-chip" data-lean-jump-label="${escapeHtml(printed.label)}" data-lean-jump-target="${escapeHtml(printed.target)}" data-lean-jump-page="${page ?? ''}" data-lean-from="${escapeHtml(shown)}" title="Jump to ${escapeHtml(itemName(printed))} in Paper ⇄ Lean">${where}</span>`
      // Not in the column: it opens where the paper prints it, as a \ref there does.
      : `<span role="button" tabindex="0" class="lean-use-chip" data-paper-label="${escapeHtml(printed.label)}" data-paper-target="${escapeHtml(printed.target)}" data-paper-name="${escapeHtml(itemName(printed))}" data-paper-page="${page ?? ''}" title="Show ${escapeHtml(itemName(printed))} where the paper prints it. No result the column shows reaches it, so it has no entry here.">${where}</span>`}</p>`, '')
  }
  if (card.doc) out.push(`<p class="lean-doc">${escapeHtml(card.doc)}</p>`, '')
  out.push(...variablesHtml(defs, block, ns, shown))
  out.push(renderLeanExcerpt(card.signature, { rootNamespace: ns, identify: excerptIdentifiers(defs, block, shown) }), '')
  out.push(...aliasBodyHtml(defs, qualified))
  // What proves a result, and its argument, with the proof shown, and its
  // names unlinked, so the column does not draw everything a proof uses.
  const proof = defs.canvas.proofs.has(qualified) ? leanDeclarationProof(defs.index, qualified) : ''
  if (proof) {
    const count = proof.split('\n').length
    out.push(...unfolded(`Proof · ${count} line${count === 1 ? '' : 's'} · ${escapeHtml(card.path)}:${card.line}`, 'lean-proof'),
      renderLeanExcerpt(proof, { rootNamespace: ns }), '', close, '')
  }
  out.push('</div>', '')
  return out
}

/** A library declaration's entry: its source's signature and docstring, and where it is. */
function libraryEntry(canvas, name) {
  const card = canvas.library.get(name)
  const label = declarationLabel(name)
  const anchor = `<span id="${paperLeanAnchor(label)}" data-lean-label="${escapeHtml(label)}" data-lean-target="${escapeHtml(canvas.target)}"></span>`
  const out = ['<div class="lean-decl">', '',
    `### ${anchor}<span style="color: #c0607a;">${KEYWORD[card.keyword] || escapeHtml(card.keyword)}</span> <span title="${escapeHtml(name)}">${escapeHtml(name)}</span>`, '',
    `<span style="color: #6a737d; font-size: 0.85em;">${escapeHtml(card.module)} · ${escapeHtml(card.path)}:${card.line}</span>`, '']
  if (card.doc) out.push(`<p class="lean-doc">${escapeHtml(card.doc)}</p>`, '')
  out.push(renderLeanExcerpt(card.signature, { rootNamespace: '' }), '', '</div>', '')
  return out
}

/** A theorem's proof: its declaration's text from the `:=` that ends its statement. */
function leanDeclarationProof(index, qualified) {
  const decl = index.declarations.get(qualified)
  if (!decl || decl.kind !== 'theorem') return ''
  const lines = index.contents.get(decl.path).split('\n').slice(decl.line - 1, decl.endLine)
  const code = maskLeanNonCode(lines.join('\n')).split('\n')
  let depth = 0
  for (let i = 0; i < code.length; i++) {
    for (let j = 0; j < code[i].length; j++) {
      const ch = code[i][j]
      if ('([{⦃⟨'.includes(ch)) depth++
      else if (')]}⦄⟩'.includes(ch)) depth = Math.max(0, depth - 1)
      else if (depth === 0 && ch === ':' && code[i][j + 1] === '=') {
        return [lines[i].slice(j), ...lines.slice(i + 1)].join('\n').replace(/\s+$/, '')
      }
    }
  }
  return ''
}

// The line that declares each of a block's declarations is a column target,
// `lean:<qualified>`, as a definition's entry in the preamble is: an
// annotation's `[->lean:<qualified>]` brings that line beside its passage.
const DECLARING = /^\s*(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|unsafe|partial|nonrec)\s+)*(?:theorem|lemma|structure|class|inductive|def|abbrev|instance|opaque|axiom)\s+([^\s:({[⦃]+)/u
const lineText = html => html.replace(/<[^>]*>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&')
function anchorDeclarations(html, block, target, declared) {
  const wanted = (block.declared || []).filter(d => d.qualified && !declared.has(d.qualified))
  if (!wanted.length) return html
  return html.split('\n').map(line => {
    const name = DECLARING.exec(lineText(line))?.[1]
    const decl = name && wanted.find(d => !declared.has(d.qualified) && (d.name === name || d.name.endsWith(`.${name}`) || name.endsWith(`.${d.name}`)))
    if (!decl) return line
    declared.add(decl.qualified)
    const label = declarationLabel(decl.qualified)
    return line.replace(/<span class="line[^"]*"[^>]*>/, open => `${open}<span id="${paperLeanAnchor(label)}" data-lean-label="${escapeHtml(label)}" data-lean-target="${escapeHtml(target)}"></span>`)
  }).join('\n')
}

// ------------------------------------------- a \ref in a Lean comment

/**
 * `\ref{<label>}` or `\ref{<target>/<label>}` written in a Lean `--` comment:
 * the paper item it names, by its printed name ("Theorem 3.2"), as the chip
 * "printed as" uses: it opens the item's entry in the column, or where the
 * paper prints it when the column has no entry for it. A label the paper does
 * not define stays as written, marked. Code is never read for it.
 */
function commentRef(defs, written, from) {
  const slash = written.indexOf('/')
  const target = slash > 0 ? written.slice(0, slash) : null
  const label = slash > 0 ? written.slice(slash + 1) : written
  const rows = defs.canvas.labelRows?.get(label.trim()) || []
  const row = target ? rows.find(r => r.target === target) : rows.find(r => r.target === defs.canvas.target) || (rows.length === 1 ? rows[0] : null)
  if (!row) return `<span style="color: #9a5b00; font-style: normal;" title="not a label in this paper">\\ref{${escapeHtml(written)}}</span>`
  const page = row.clip?.page ?? row.page
  const name = escapeHtml(itemName(row))
  const chip = 'class="lean-use-chip" role="button" tabindex="0" style="font-style: normal;"'
  return defs.canvas.drawn?.has(row.key)
    ? `<span ${chip} data-lean-jump-label="${escapeHtml(row.label)}" data-lean-jump-target="${escapeHtml(row.target)}" data-lean-jump-page="${page ?? ''}" data-lean-from="${escapeHtml(from)}" title="Open ${name} in Paper ⇄ Lean">${name}</span>`
    : `<span ${chip} data-paper-label="${escapeHtml(row.label)}" data-paper-target="${escapeHtml(row.target)}" data-paper-name="${name}" data-paper-page="${page ?? ''}" title="Show ${name} where the paper prints it. No result the column shows reaches it, so it has no entry here.">${name}</span>`
}

// ------------------------------------------------ the author's pairings

/**
 * Where each target prints things, for an author's `-- printed at:`: a
 * `\ref` label by the target's source map, a source line by its lookup. The
 * place is the page within its target and the distance from that page's top,
 * in PDF points, as a label's `yTop` is.
 */
export function printedAtPlaces(outDir, targets) {
  const maps = targets.map(({ target, root }) => ({
    target, root: String(root).replace(/^\.\//, ''),
    labels: new Map((readJson(join(outDir, `${target}-source-map.json`))?.labels || []).map(label => [label.label, label])),
    lookup: readJson(join(outDir, `${target}-lookup.json`)),
  }))
  return (spec, preferred) => {
    const order = [...maps].sort((a, b) => (b.target === preferred) - (a.target === preferred))
    if (spec.ref) {
      for (const map of order) {
        const label = map.labels.get(spec.ref)
        if (label && Number.isSafeInteger(label.page) && Number.isFinite(label.yTop)) return { target: map.target, page: label.page, y: label.yTop }
      }
      return null
    }
    for (const map of order) {
      const lines = map.lookup?.lines
      if (!lines) continue
      const own = String(map.lookup.meta?.texFile || map.root).replace(/^\.\//, '')
      // The lookup names an input by the name the root reads it under, which
      // can be shorter than the repository path an author writes
      // (`revision/sections/x.tex` is `x.tex` there): try both.
      const names = [...new Set([spec.file, basename(spec.file)])]
      const ownFile = name => name === own || name === basename(own) || spec.file === map.root
      const entryAt = line => {
        for (const name of names) {
          const entry = lines[ownFile(name) ? String(line) : `${name}:${line}`]
          if (entry) return entry
        }
        return null
      }
      // A line synctex placed nothing on (a blank, a \begin) reads the nearest that it did.
      for (const offset of [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5]) {
        const entry = entryAt(spec.sourceLine + offset)
        // Lookup y is synctex's, from the page's top less dvisvgm's 72 pt shift.
        if (entry && Number.isFinite(entry.y)) return { target: map.target, page: entry.page, y: entry.y + 72 }
      }
    }
    return null
  }
}

/**
 * Under a block, what its author paired each declaration with: "printed at
 * p. N · linked by author", which brings the declaration level with that
 * place. A pairing is the author's; nothing in it is Lean's check.
 */
function printedAtLines(block, target, resolve) {
  const out = []
  for (const decl of block.declared || []) {
    for (const spec of decl.printedAt || []) {
      const short = decl.name.split('.').at(-1)
      const written = spec.unread !== undefined ? spec.unread : spec.ref ? `\\ref{${spec.ref}}` : `${spec.file}:${spec.sourceLine}`
      const at = spec.unread === undefined && resolve ? resolve(spec, target) : null
      const where = `${escapeHtml(block.path)}:${spec.line}`
      out.push(at
        ? `<p class="lean-printed-at" style="color: #6a737d; font-size: 0.85em;"><span role="button" tabindex="0" class="lean-use-chip" data-printed-at="${escapeHtml(declarationLabel(decl.qualified))}" data-printed-target="${escapeHtml(at.target)}" data-printed-page="${at.page}" data-printed-y="${at.y}" title="${escapeHtml(short)} beside ${escapeHtml(written)}, as the author paired them at ${where}: a pairing, not part of Lean's check">${escapeHtml(short)} printed at p. ${at.page}${at.target !== target ? ` of ${escapeHtml(at.target)}` : ''}</span> · linked by author</p>`
        : `<p class="lean-printed-at" style="color: #9a5b00; font-size: 0.85em;">${escapeHtml(short)} · printed at ${escapeHtml(written)} (${where}): ${spec.unread !== undefined ? 'not a \\ref{label} or a file.tex:line' : 'not found in this build'} · linked by author</p>`, '')
      if (at) out.push('')
    }
  }
  return out
}

// Each Lean line is its own line of the section's Markdown, inside one HTML
// block the renderer passes through untouched. Give it that line's
// data-source-line, as the renderer gives its own blocks, so a highlight on
// a Lean line finds it and records where it is.
function anchorLeanLines(markdown) {
  let card = false
  return markdown.split('\n').map((line, index) => {
    if (/^<template\b/.test(line)) card = true
    else if (/^<\/template>/.test(line)) card = false
    // A card's Lean is not a line of the section a highlight can sit on.
    return card ? line : line.replace(/<span class="line([^"]*)"/, `<span class="line$1" data-source-line="${index + 1}"`)
  }).join('\n')
}

/** The sections as one text: for reading and tests. */
export const paperLeanMarkdown = (record, options) => paperLeanSections(record, options).map(section => section.markdown).join('\n')
