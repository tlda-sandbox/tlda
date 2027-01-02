// The paper beside its Lean, ordered from the body results: what each body
// result's statement cites, then what Lean's statement takes, then what its
// proof cites, depth first, each item once, and a body result always in its own
// turn. Items no body result reaches are listed after them. Everything here reads text; nothing runs Lean, and the
// pairing it reports is the author's (block headers and field comments), set
// beside the paper so a reader can judge it.
import { createHash } from 'node:crypto'
import path from 'node:path'
import { maskLeanNonCode, maskTexComments, matchReadingQuotes, parseSymbolicBlocks, readingsInHeader, texReadingScopes } from './symbolic-reading.mjs'
import { leanBlockProvedBy, leanCheckRecordPath, leanCheckStatus, parseLeanCheckRecord } from './lean-check-record.mjs'
import { readTexArgument } from './tex-outline-parser.mjs'
import { paperHeading } from './paper-heading.mjs'
import { quartoItems, quotedWords } from './quarto-items.mjs'
import { leanDeclarationIndex, leanNotationsUsedBy, leanScopeAt, resolveLeanIdentifier } from './lean-identifiers.mjs'

const digest = text => createHash('sha256').update(text).digest('hex')

// ---------------------------------------------------------------- the paper

/** A TeX root with its \input/\include files spliced in place, comments blanked.
 * `segments` map offsets in `text` back to file offsets. */
export function linearizeTex(root, read, { depth = 24 } = {}) {
  const base = path.posix.dirname(root)
  const segments = []
  let text = ''
  const visit = (file, stack) => {
    const content = read(file)
    if (typeof content !== 'string') return
    const masked = maskTexComments(content)
    let at = 0
    const keep = end => {
      if (end <= at) return
      segments.push({ file, textStart: text.length, fileStart: at, length: end - at })
      text += masked.slice(at, end)
    }
    for (const match of masked.matchAll(/\\(?:input|include|subfile)\s*\{([^{}]+)\}/g)) {
      keep(match.index)
      at = match.index + match[0].length
      const raw = match[1].trim().replace(/\\/g, '/')
      if (!raw || raw.startsWith('~/') || path.posix.isAbsolute(raw)) continue
      let name = path.posix.normalize(path.posix.join(base, raw))
      if (!name || name === '.' || name === '..' || name.startsWith('../') || path.posix.isAbsolute(name)) continue
      if (!/\.[A-Za-z]+$/.test(name)) name += '.tex'
      if (stack.length < depth && !stack.includes(name)) visit(name, [...stack, name])
    }
    keep(masked.length)
  }
  visit(root, [root])
  const appendix = /\\appendix\b/.exec(text)?.index ?? null
  return { text, segments, appendix }
}

function sourceOffset({ segments }, offset) {
  const segment = segments.find(s => offset >= s.textStart && offset < s.textStart + s.length)
  return segment && { file: segment.file, offset: segment.fileStart + offset - segment.textStart }
}

/** File and 1-based line of an offset in the linearized text. */
export function sourcePosition(linear, offset, read) {
  const source = sourceOffset(linear, offset)
  if (!source) return null
  const content = read(source.file) || ''
  return { file: source.file, line: content.slice(0, source.offset).split('\n').length }
}

const CLAIM = /^(theorem|lemma|proposition|corollary|claim|conjecture|thm|lem|prop|cor)s?\*?$/i
const ASSUMPTION = /^(assumption|condition|hypothesis|setting|assum|as|cond)s?\*?$/i
const DEFINITION = /^(definition|defn|def)s?\*?$/i
const REMARK = /^(remark|rem)s?\*?$/i
const EQUATION = /^(equation|align|gather|multline|eqnarray|flalign|alignat|subequations)\*?$/i
const HEADING = ['part', 'chapter', 'section', 'subsection', 'subsubsection', 'paragraph']

/** The kind a paper item has: from what \Cref prints for it where the theorem
 * map knows, else from the environment it is in. */
export function paperKind(envName, environment, isHeading) {
  const name = String(envName || '').trim()
  if (/^(theorem|lemma|proposition|corollary|claim|conjecture)$/i.test(name)) return 'claim'
  if (/^(assumption|condition|hypothesis|setting)$/i.test(name)) return 'assumption'
  if (/^definition$/i.test(name)) return 'definition'
  if (/^remark$/i.test(name)) return 'remark'
  if (isHeading) return 'section'
  if (!environment) return null
  if (CLAIM.test(environment)) return 'claim'
  if (ASSUMPTION.test(environment)) return 'assumption'
  if (DEFINITION.test(environment)) return 'definition'
  if (REMARK.test(environment)) return 'remark'
  if (EQUATION.test(environment)) return 'equation'
  return null
}

function scanStructure(text) {
  const environments = [], stack = [], headings = []
  for (const match of text.matchAll(/\\(begin|end)\s*\{([^{}]+)\}/g)) {
    if (match[1] === 'begin') {
      const end = match.index + match[0].length
      const title = readTexArgument(text, end, '[', ']')
      stack.push({ name: match[2].trim(), start: match.index, bodyStart: title?.end ?? end, title: title?.text ?? null })
    } else {
      const at = stack.findLastIndex(item => item.name === match[2].trim())
      if (at < 0) continue
      const [env] = stack.splice(at)
      environments.push({ ...env, end: match.index + match[0].length })
    }
  }
  for (const match of text.matchAll(/\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(?:\[[^\]]*\])?\s*\{/g)) {
    headings.push({ start: match.index, titleEnd: match.index + match[0].length, end: text.length, rank: HEADING.indexOf(match[1]) })
  }
  headings.sort((a, b) => a.start - b.start)
  for (let i = 0; i < headings.length; i++) headings[i].end = headings.slice(i + 1).find(h => h.rank <= headings[i].rank)?.start ?? text.length
  return { environments, headings }
}

const blankRanges = (text, ranges) => ranges.reduce((out, [start, end]) => out.slice(0, start) + out.slice(start, end).replace(/[^\n]/g, '\0') + out.slice(end), text)

const DEFINES = /\\(?:(?:re)?newcommand|providecommand|(?:re)?newenvironment|(?:New|Renew|Provide|Declare)Document(?:Command|Environment)|DeclareRobustCommand|DeclareMathOperator|[egx]?def)(?![A-Za-z])\*?/g

/** The branches TeX doesn't print, or may not. A switch the paper declares and
 * sets itself (`\newif\ifarxiv`, `\arxivtrue`) says which; for any other \if both
 * are left out, and one that never closes takes the rest. `text` still has the
 * preambles, where switches are set; `shown` has them blanked. */
function unprintedBranches(shown, text) {
  const ranges = [], open = [], switches = new Map()
  const begin = /\\begin\s*\{document\}/.exec(text)?.index ?? 0
  const live = () => open.every(f => f.value !== null && f.value !== (f.otherwise !== null)) ? true : open.some(f => f.value !== null && f.value === (f.otherwise !== null)) ? false : null
  for (const match of text.matchAll(/\\newif\s*\\if([A-Za-z@]+)|\\(if(?!f(?![A-Za-z]))[A-Za-z@]*|else|or|fi|[A-Za-z@]+(?:true|false))(?![A-Za-z@])/g)) {
    const [token, declared, name] = match, at = match.index
    // A definition's own opens nothing where it stands.
    if (at > begin && shown[at] === '\0' && !(declared || /(true|false)$/.test(name))) continue
    if (declared) { if (!switches.has(declared)) switches.set(declared, false); continue }
    const set = /^(.+)(true|false)$/.exec(name)
    if (set && switches.has(set[1])) {
      const value = set[2] === 'true', now = live()
      // Set where it may not happen: no longer known, unless it was so already.
      const sure = now === true && (at < begin || shown[at] !== '\0')
      if (now !== false && switches.get(set[1]) !== value) switches.set(set[1], sure ? value : null)
    } else if (/^if/.test(name)) {
      open.push({ start: at, otherwise: null, value: name === 'iftrue' ? true : name === 'iffalse' ? false : switches.get(name.slice(2)) ?? null })
    } else if (open.length && name === 'else') open.at(-1).otherwise = at
    else if (open.length && name === 'or') open.at(-1).value = null
    else if (open.length && name === 'fi') {
      const { start, otherwise, value } = open.pop(), end = at + token.length
      if (value === null) ranges.push([start, end])
      else if (value) ranges.push([otherwise ?? at, end])
      else ranges.push([start, otherwise ?? end])
    }
  }
  if (open.length) ranges.push([open[0].start, text.length])
  return ranges
}

function endOfDefine(text, start, command) {
  const base = command.replace(/^\\/, '').replace(/\*$/, '')
  const skipLineGap = pos => pos + /^[ \t]*(?:\r?\n[ \t]*)?/.exec(text.slice(pos, pos + 200))[0].length
  let at = skipLineGap(start + command.length)
  if (/def$/.test(base)) {
    const cs = /^\\(?:[A-Za-z@]+|[^A-Za-z\s])/.exec(text.slice(at, at + 200))
    if (!cs) return start + command.length
    at += cs[0].length
    const params = /^(?:(?!\r?\n[ \t]*\r?\n)[^{}\\%])*/.exec(text.slice(at, at + 400))[0].length
    const body = readTexArgument(text, at + params, '{', '}')
    return body ? body.end : start + command.length
  }
  const envDef = /environment$/i.test(base)
  const named = readTexArgument(text, at, '{', '}')
  if (named) at = named.end
  else if (!envDef) {
    const cs = /^\\(?:[A-Za-z@]+|[^A-Za-z\s])/.exec(text.slice(at, at + 200))
    if (!cs) return start + command.length
    at += cs[0].length
  } else return start + command.length
  if (!/(?:DeclareMathOperator|Document(?:Command|Environment))$/.test(base)) {
    for (let opt = 0; opt < 2; opt++) {
      const next = skipLineGap(at)
      const arg = readTexArgument(text, next, '[', ']')
      if (!arg) break
      at = arg.end
    }
  }
  const bodies = /DocumentEnvironment$/.test(base) ? 3 : /(?:DocumentCommand|environment)$/.test(base) ? 2 : 1
  for (let i = 0; i < bodies; i++) {
    const next = skipLineGap(at)
    const body = readTexArgument(text, next, '{', '}')
    if (!body) break
    at = body.end
  }
  return at
}

/** A TeX target's text with everything blanked that isn't sure to be printed:
 * preambles, what follows a file's \end{document} or \endinput, the unprinted
 * side of a conditional, macro definitions, comments and verbatim. Offsets stay. */
function printedText({ text, segments }) {
  const ranges = []
  // Preambles, also of a whole paper this one inputs.
  const begins = [...text.matchAll(/\\begin\s*\{document\}/g)].map(match => match.index)
  begins.forEach((index, i) => {
    const from = i && text.indexOf('\\documentclass', begins[i - 1])
    ranges.push([from < 0 ? index : from, index])
  })
  for (const match of text.matchAll(DEFINES)) {
    ranges.push([match.index, endOfDefine(text, match.index, match[0])])
  }
  ranges.push(...unprintedBranches(blankRanges(text, ranges), text))
  // After the branches: an \endinput can stand inside one, before its \fi.
  for (const { index } of text.matchAll(/\\end\s*\{document\}|\\endinput(?![A-Za-z])/g)) {
    const here = segments.find(s => index >= s.textStart && index < s.textStart + s.length)
    for (const s of segments) if (here && s.file === here.file && s.textStart + s.length > index) ranges.push([Math.max(index, s.textStart), s.textStart + s.length])
  }
  ranges.push(...scanStructure(text).environments.filter(env => /^(comment|[vV]erbatim\*?|lstlisting|minted)$/.test(env.name)).map(env => [env.start, env.end]))
  return blankRanges(text, ranges)
}

/** The running text of printed text: what a statement, a proof or any other
 * environment says is blanked; lists and displays stay part of it. */
const runningText = printed => blankRanges(printed, scanStructure(printed).environments
  .filter(env => !/^(document|itemize|enumerate|description)$/.test(env.name) && !EQUATION.test(env.name)).map(env => [env.start, env.end]))

function topLevelScan(code, matchAt) {
  let depth = 0
  for (let i = 0; i < code.length; i++) {
    if (/[([{⦃⟨]/.test(code[i])) depth++
    else if (/[)\]}⦄⟩]/.test(code[i])) depth = Math.max(0, depth - 1)
    else if (depth === 0) {
      const len = matchAt(code, i)
      if (len > 0) return { at: i, len }
    }
  }
  return null
}

function unwrapOuterParens(text) {
  let rest = text.trim()
  while (rest.startsWith('(') && rest.endsWith(')')) {
    let depth = 0, wrapsAll = true
    for (let i = 0; i < rest.length; i++) {
      if (/[([{⦃⟨]/.test(rest[i])) depth++
      else if (/[)\]}⦄⟩]/.test(rest[i]) && --depth === 0 && i < rest.length - 1) { wrapsAll = false; break }
    }
    if (!wrapsAll || depth !== 0) break
    rest = rest.slice(1, -1).trim()
  }
  return rest
}

/** The binders and implication premises of a Lean proposition type, without its conclusion. */
function leanAssumedType(typeCode) {
  const kept = []
  let rest = maskLeanNonCode(typeCode || '')
  for (;;) {
    rest = unwrapOuterParens(rest)
    if (!rest) break
    if (/^(?:∀|Π|forall\b)/u.test(rest)) {
      const comma = topLevelScan(rest, (s, i) => s[i] === ',' ? 1 : 0)
      if (!comma) break
      kept.push(rest.slice(0, comma.at))
      rest = rest.slice(comma.at + comma.len)
      continue
    }
    if (/^(?:∃|exists\b|¬|fun\b|λ|let\b|match\b|if\b|by\b)/u.test(rest)) break
    const arrow = topLevelScan(rest, (s, i) => s[i] === '→' ? 1 : (s[i] === '-' && s[i + 1] === '>') ? 2 : 0)
    if (!arrow) break
    kept.push(rest.slice(0, arrow.at))
    rest = rest.slice(arrow.at + arrow.len)
  }
  return kept.join(' → ')
}

/** The assumed part of a Lean theorem or `-- proved by:` Prop definition (no conclusion, no proof body). */
function leanAssumedDeclaration(declText, { provedBy = false } = {}) {
  const code = maskLeanNonCode(declText || '')
    .replace(/^\s*(?:open|export)\b[^\n]*?\bin\s+/gm, '')
    .replace(/^\s*(?:open|export)\b.*$/gm, '')
  const assign = topLevelScan(code, (s, i) => {
    if (s[i] === ':' && s[i + 1] === '=') return 2
    if (!provedBy && (i === 0 || !/[\p{L}\p{N}_']/u.test(s[i - 1])) && /^where\b/.test(s.slice(i))) return 5
    return 0
  })
  const head = assign ? code.slice(0, assign.at) : code
  const colon = topLevelScan(head, (s, i) => (s[i] === ':' && s[i + 1] !== '=' && s[i - 1] !== ':') ? 1 : 0)
  const parts = [colon ? head.slice(0, colon.at) : head]
  if (colon) parts.push(leanAssumedType(head.slice(colon.at + 1)))
  if (provedBy && assign && code.slice(assign.at, assign.at + assign.len) === ':=') {
    parts.push(leanAssumedType(code.slice(assign.at + assign.len)))
  }
  return parts.filter(Boolean).join(' → ')
}

const LEAN_DOTTED_IDENT = /(?![λΠΣ])[\p{L}_][\p{L}\p{N}_'.]*/gu

const stripModulePrefix = (name, modulePrefix) => (modulePrefix && name.startsWith(modulePrefix) ? name.slice(modulePrefix.length) : name)

/** How many different things an assumed Lean prefix says `decl` of: `Bounded f` and `Bounded g` are two. */
function leanUses(assumedText, decl, { bound = new Set(), resolve = null, modulePrefix = '' } = {}) {
  const code = maskLeanNonCode(assumedText || '')
    .replace(/^\s*(?:open|export)\b[^\n]*?\bin\s+/gm, '')
    .replace(/^\s*(?:open|export)\b.*$/gm, '')
  const short = (typeof decl === 'string' ? decl : decl.name).split('.').at(-1)
  const qualified = typeof decl === 'string' ? decl : (decl.qualified || decl.name)
  const uses = new Set()
  for (const match of code.matchAll(LEAN_DOTTED_IDENT)) {
    if (match.index > 0 && code[match.index - 1] === '.') continue
    const raw = match[0].replace(/^_root_\./, '')
    const first = raw.split('.')[0]
    if (bound.has(raw) || bound.has(first)) continue
    const clean = stripModulePrefix(raw, modulePrefix)
    const resolved = resolve ? resolve(clean) : null
    const matches = resolved
      ? resolved === qualified
      : clean.includes('.')
        ? (qualified === clean || qualified.endsWith(`.${clean}`))
        : clean === short
    if (!matches) continue
    let at = match.index + match[0].length, depth = 0
    for (; at < code.length; at++) {
      if (/[([{⦃⟨]/.test(code[at])) depth++
      else if (/[)\]}⦄⟩]/.test(code[at]) && --depth < 0) break
      else if (!depth && (/[→,∧∨↔:;=]/.test(code[at]) || (code[at] === '-' && code[at + 1] === '>'))) break
    }
    uses.add(code.slice(match.index + match[0].length, at).replace(/\s+/g, ' ').trim())
  }
  return uses.size
}

/** Where `words` stand in `text`, whole words only and however the lines break: [start, end], or null. */
function placeOfWords(text, words) {
  const pattern = words.trim().split(/[\s~]+/).filter(Boolean).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s~]+')
  const match = pattern && /\p{L}/u.test(words) && new RegExp(`(?<![\\p{L}\\p{N}\\\\])${pattern}(?![\\p{L}\\p{N}])`, 'u').exec(text)
  return match ? [match.index, match.index + match[0].length] : null
}

/** How many of these passages stand apart: one quoted twice, or in part, is one. */
function separatePassages(passages) {
  let count = 0, last = null
  for (const passage of [...passages].sort((a, b) => a.target.localeCompare(b.target) || a.end - b.end)) {
    if (last && passage.target === last.target && passage.start < last.end) continue
    count++
    last = passage
  }
  return count
}

const REF = /\\(ref|cref|Cref|eqref|autoref|labelcref|crefrange|Crefrange|cpageref)\*?\s*\{([^{}]+)\}(?:\s*\{([^{}]+)\})?/g
const DASH = /^\s*(?:~?(?:--|–|—|-)~?|\\textendash\s*)\s*(?=\\(?:ref|cref|Cref|eqref)\*?\s*\{)/

/** The labels a passage cites, in order; `a--b` and \crefrange are ranges. */
export function citedLabels(text) {
  const out = []
  const matches = [...text.matchAll(REF)]
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]
    if (/range$/.test(match[1]) && match[3]) { out.push({ from: match[2].trim(), to: match[3].trim() }); continue }
    const labels = match[2].split(',').map(label => label.trim()).filter(Boolean)
    const next = matches[i + 1]
    const dash = DASH.exec(text.slice(match.index + match[0].length))
    if (labels.length === 1 && next && dash && next.index === match.index + match[0].length + dash[0].length) {
      out.push({ from: labels[0], to: next[2].split(',')[0].trim() })
      i++
      continue
    }
    for (const label of labels) out.push({ label })
  }
  return out
}

/** Whether an item goes by this label: its own, or another label on the same statement. */
const goesBy = (item, label) => item.label === label || !!item.aliases?.includes(label)

/** One TeX target's labelled items, in document order. */
export function paperItems({ target, root, read, theoremMap = {}, body = false }) {
  const linear = linearizeTex(root, read)
  const { text, appendix } = linear
  const { environments, headings } = scanStructure(text)
  const prefixes = new Map([...text.matchAll(/\\externaldocument\s*\[([^\]]+)\]\s*\{([^{}]+)\}/g)]
    .map(match => [match[1], path.posix.basename(match[2].trim(), '.tex')]))
  const items = []
  const skipped = []
  const proofs = environments.filter(env => /^proof\*?$/.test(env.name))
  for (const match of text.matchAll(/\\label\s*\{([^{}]+)\}/g)) {
    const label = match[1].trim(), at = match.index
    const enclosing = environments.filter(env => env.start <= at && env.end > at && !/^(document|proof\*?)$/.test(env.name))
      .sort((a, b) => (a.end - a.start) - (b.end - b.start))
    const mapped = theoremMap[label] || {}
    // An environment is known by its name, or, for one a document declares
    // itself (`\newtheorem{theoremprime}{Theorem}`), by the kind the theorem
    // map gives the label inside it.
    const env = enclosing.find(e => paperKind(null, e.name))
      || (paperKind(mapped.envName) ? enclosing[0] : null) || null
    const heading = !env && headings.filter(h => h.start <= at && at - h.titleEnd < 200).at(-1)
    const kind = paperKind(mapped.envName, env?.name, !!heading)
    if (!kind) continue
    // A labelled item with no environment or heading to draw its range from is
    // left out and named, never allowed to end the whole correspondence.
    if (!env && !heading) { skipped.push(label); continue }
    const range = env ? { start: env.start, end: env.end } : { start: heading.start, end: heading.end }
    // A second label on one statement is another name for it. A label inside
    // something nested there (a list's item) or with a number of its own isn't,
    // and each row of a display is an equation of its own.
    const direct = !!env && env === enclosing[0] && kind !== 'equation'
    const same = direct && items.find(item => item.direct && item.range.start === range.start && item.kind === kind
      && item.number === (mapped.number || null) && item.envName === (mapped.envName || null))
    if (same) { (same.aliases ??= []).push(label); continue }
    const position = sourcePosition(linear, range.start, read)
    const last = sourcePosition(linear, Math.max(range.start, (env ? env.end : heading.titleEnd) - 1), read)
    items.push({ target, label, kind, environment: env?.name || null, offset: at, range, direct, labelSource: sourceOffset(linear, at),
      body: body && (appendix === null || at < appendix),
      envName: mapped.envName || null, number: mapped.number || null,
      title: mapped.title ? paperHeading(mapped.title, { findLabel: label => theoremMap[label] }) : null, page: mapped.page || null,
      file: position?.file || null, line: position?.line || null, endLine: last?.line || null })
  }
  const byLabel = new Map(items.flatMap(item => [item.label, ...item.aliases || []].map(label => [label, item])))
  // A proof belongs to the item it names in its title, or to the item just
  // before it when it has no title.
  for (const proof of proofs) {
    const titled = proof.title !== null ? citedLabels(proof.title).flatMap(c => c.label ? [c.label] : []) : []
    const owners = titled.length ? titled : (() => {
      const before = items.filter(item => item.range.end <= proof.start && /^\s*$/.test(text.slice(item.range.end, proof.start)))
      return before.length ? [before.at(-1).label] : []
    })()
    for (const owner of owners) {
      const ownerItem = byLabel.get(owner)
      const proofText = text.slice(proof.bodyStart, proof.end)
      const entry = { owner, ownerPrefix: null, cites: citedLabels(proofText) }
      // A title citing another document's label (`main:th:x`) attaches the
      // proof there.
      if (!ownerItem) for (const [prefix, other] of prefixes) if (owner.startsWith(prefix)) { entry.owner = owner.slice(prefix.length); entry.ownerPrefix = other }
      ;(ownerItem ? (ownerItem.proofs ??= []) : (items.foreignProofs ??= [])).push(entry)
    }
  }
  // A section's members are what it contributes; what its prose cites is not.
  for (const item of items) item.cites = item.kind === 'section' ? []
    : citedLabels(text.slice(item.range.start, item.range.end)).filter(c => !goesBy(item, c.label))
  return { target, root, items, prefixes, foreignProofs: items.foreignProofs || [], skipped }
}

// ---------------------------------------------------------------- the Lean

const DECLARATION = /^(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|unsafe|partial|nonrec)\s+)*(theorem|lemma|structure|class|inductive|def|abbrev|instance|opaque|axiom)\s+([^\s:({\[⦃]+)/u
const leanKind = keyword => /^(theorem|lemma)$/.test(keyword) ? 'theorem' : /^(structure|class|inductive)$/.test(keyword) ? 'structure' : /^(def|abbrev|opaque)$/.test(keyword) ? 'def' : keyword

/** Top-level declarations of a companion, with the reading block each sits in. */
export function companionDeclarations(content, blocks) {
  const code = maskLeanNonCode(content).split('\n')
  const raw = String(content).split('\n')
  const out = []
  // The namespaces open at each line, so a declaration has the full name
  // Lean gives it.
  const open = []
  const namespaceAt = code.map(line => {
    const here = open.filter(Boolean).join('.')
    const opened = /^\s*namespace\s+(\S+)/.exec(line)
    if (opened) open.push(opened[1])
    else if (/^\s*(?:noncomputable\s+)?section\b/.test(line)) open.push('')
    else if (/^\s*end\b/.test(line)) open.pop()
    return here
  })
  for (let i = 0; i < code.length; i++) {
    const match = DECLARATION.exec(code[i])
    if (!match) continue
    const line = i + 1
    let end = i + 1
    // Only a column-0 `-- ---- \ref{...} ----` starts a new top-level block;
    // indented `-- ---- \ref{...} ----` comments inside a `structure ... where`
    // mark individual fields and must not truncate the structure.
    while (end < code.length && !DECLARATION.test(code[end]) && !/^--\s*-{4,}\s*\\ref\{/.test(raw[end]) && !/^(end|namespace|section|open|variable)\b/.test(code[end])) end++
    // Do not swallow a `/-- ... -/` docstring that belongs to the next declaration.
    if (end < code.length && DECLARATION.test(code[end])) {
      end = Math.max(i + 1, docStart(raw, end + 1) - 1)
    }
    let block = blocks.find(b => b.startLine <= line && b.endLine >= line) || null
    const kind = leanKind(match[1])
    // An indented `-- ---- \ref{...} ----` belonged to a field of an earlier
    // structure; if this structure contains its own inner ref header(s), those
    // own it rather than the earlier structure's trailing field header.
    if (kind === 'structure' && block && raw[block.startLine - 1].search(/\S/) > 0) {
      const inner = blocks.find(b => b.startLine >= line && b.startLine <= end)
      if (inner) block = inner
    }
    // A Prop: a structure or class declared `: Prop`, or a def whose type is
    // Prop or whose body is a proposition. Otherwise it is data the Lean
    // statement is set in.
    const head = code.slice(i, end).join('\n').split(/:=|\bwhere\b/)[0]
    const body = code.slice(i, end).join('\n').split(':=')[1] || ''
    const prop = /:\s*Prop\s*$/.test(head.trim()) || (/^(def|abbrev)$/.test(match[1]) && /^\s*(∀|∃|¬|\()/u.test(body) && !/:\s*(?!Prop)[^:]*$/.test(head.replace(/\([^()]*\)|\{[^{}]*\}|\[[^\[\]]*\]/g, '')))
    const name = match[2].replace(/\.$/, '')
    const qualified = name.startsWith('_root_.') ? name.slice('_root_.'.length) : [namespaceAt[i], name].filter(Boolean).join('.')
    out.push({ keyword: match[1], kind, name, qualified, short: name.split('.').at(-1), line, endLine: end, block, prop })
  }
  return out
}

/**
 * The author's pairing of a declaration with a printed passage: a
 * `-- printed at: \ref{<label>}` or `-- printed at: <file>.tex:<line>` line in
 * the comments directly above it. Distinct from `-- printed:`, which quotes
 * the printed text and pairs nothing. Nothing here judges the pairing.
 */
const PRINTED_AT = /^\s*--\s*printed at:\s*(?:\\ref\{([^{}]+)\}|([^\s:]+\.tex):(\d+))\s*$/
export function printedAtAbove(lines, line) {
  const printedAt = []
  for (let at = line - 2; at >= 0 && /^\s*--/.test(lines[at]); at--) {
    const match = PRINTED_AT.exec(lines[at])
    // Written as a pairing and not readable as one: kept, so it is reported.
    if (!match && /^\s*--\s*printed at:/.test(lines[at])) printedAt.unshift({ unread: lines[at].replace(/^\s*--\s*printed at:\s*/, '').trim(), line: at + 1 })
    if (match) printedAt.unshift(match[1] ? { ref: match[1].trim(), line: at + 1 } : { file: match[2].replace(/^\.\//, ''), sourceLine: Number(match[3]), line: at + 1 })
  }
  return printedAt.length ? { printedAt } : {}
}

// A label, optionally qualified by a TeX target as headers are (`target/label`).
const TAG = /(?:^|[\s(,;])((?:[A-Za-z0-9_.\-]+\/)?[A-Za-z][A-Za-z0-9]*:[A-Za-z0-9_.\-]*[A-Za-z0-9_])(?:\s*\(([^)]*)\))?/g
const LEAN_ONLY = /not printed|lean convention|lean wiring|not an assumption/i

/** A structure's fields, each with the paper parts its comment names. */
export function structureFields(content, decl) {
  const lines = String(content).split('\n').slice(decl.line - 1, decl.endLine)
  const code = maskLeanNonCode(lines.join('\n')).split('\n')
  const fields = []
  let started = false
  for (let i = 0; i < lines.length; i++) {
    if (!started) { if (/\bwhere\b/.test(code[i])) started = true; continue }
    const field = /^\s+([^\s:(]+)\s*:/.exec(code[i])
    if (field && !/^\s*\|/.test(code[i])) fields.push({ name: field[1], line: decl.line + i, lines: [lines[i]], closed: false })
    // A `-- >` line quotes the paper for the field that follows it: it ends
    // the field before it rather than continuing that field's comment.
    else if (/^\s*--\s*>/.test(lines[i])) { if (fields.length) fields.at(-1).closed = true }
    else if (fields.length && !fields.at(-1).closed && /^\s/.test(code[i])) fields.at(-1).lines.push(lines[i])
  }
  return fields.map(field => {
    const comment = field.lines.map(line => /--(.*)$/.exec(line)?.[1] || '').join(' ')
    const tags = [...comment.matchAll(TAG)].map(m => ({ label: m[1], part: m[2]?.trim() || null }))
      .filter(tag => !/^https?:/.test(tag.label))
    return { name: field.name, line: field.line, text: field.lines.join('\n'), comment: comment.trim(), tags, leanOnly: LEAN_ONLY.test(comment) && !tags.length }
  })
}

// ---------------------------------------------------------------- the walk

const ROOT_KINDS = new Set(['claim'])
// The identifier heading a binder's type `(h : T …)` / `(h : ∀ …, T …)` or an
// implication premise `… → T …` / `… → (T …)`.
const BINDER_HEAD = /\(\s*(?:[^\s:()]+\s+)*[^\s:()]+\s*:\s*(?:∀[^,]*,\s*)?\(*\s*([A-Za-z_][A-Za-z0-9_'.₀-₉]*)/gmu
const PREMISE_HEAD = /(?:→\s*|,\s*|^\s*)\(*\s*([A-Za-z_][A-Za-z0-9_'.₀-₉]*)/gmu
const SECTION_MEMBERS = new Set(['assumption', 'definition'])

// A remark or an equation can be stated as a Prop definition with a named proof.
// An ordinary theorem under the same label is a result about the item.
export function paperLeanStatementBlocks(kind, blocks) {
  if (kind === 'claim') return blocks.filter(b => b.kind === 'theorem')
  return blocks.filter(b => b.kind === 'structure' || b.kind === 'def'
    || ((kind === 'remark' || kind === 'equation') && b.kind === 'theorem' && b.provedBy))
}

/**
 * @param targets [{ target, root, read, theoremMap, body }] — the body target first.
 * @param companions [{ file, content }] — Lean files under checks/.
 * @param records Map(companion path → check record text).
 */
export function paperLeanCorrespondence({ targets, companions, records = new Map() }) {
  const scanned = targets.map(target => target.format === 'qmd' ? quartoItems(target) : paperItems(target))
  const key = item => `${item.target}\u0000${item.label}`
  const byTarget = new Map(scanned.map(s => [s.target, s]))
  const defined = new Map()
  for (const s of scanned) for (const item of s.items) for (const label of [item.label, ...item.aliases || []]) {
    if (!defined.has(label)) defined.set(label, [])
    defined.get(label).push(item)
  }
  // A label as one target writes it: its own, or another document's through
  // that document's \externaldocument prefix.
  const resolve = (fromTarget, label) => {
    const own = byTarget.get(fromTarget)
    const local = own?.items.find(item => goesBy(item, label))
    if (local) return local
    for (const [prefix, other] of own?.prefixes || []) {
      if (label.startsWith(prefix)) return byTarget.get(other)?.items.find(item => goesBy(item, label.slice(prefix.length))) || null
    }
    return null
  }
  // A companion header or field tag names a label of the project: `t/label`
  // chooses a target. A bare label needs a unique definition.
  const resolveWritten = written => {
    const slash = written.indexOf('/')
    if (slash > 0 && byTarget.has(written.slice(0, slash))) {
      const found = byTarget.get(written.slice(0, slash)).items.find(item => goesBy(item, written.slice(slash + 1)))
      if (found) return found
    }
    const found = defined.get(written) || []
    if (found.length < 2) return found[0] ?? null
    // A reading edition can input a complete paper. Attach the shared label
    // to the root that defines it only if every target saw that exact token.
    const source = found[0].labelSource
    if (!source || found.some(({ labelSource: s }) => s?.file !== source.file || s.offset !== source.offset)) return null
    if (new Set(found.map(item => item.target)).size !== found.length) return null
    const owners = found.filter(item => byTarget.get(item.target).root === source.file)
    return owners.length === 1 ? owners[0] : null
  }
  const expand = (fromTarget, cite) => {
    if (cite.label) {
      const item = resolve(fromTarget, cite.label)
      return item ? [item] : []
    }
    const a = resolve(fromTarget, cite.from), b = resolve(fromTarget, cite.to)
    if (!a || !b || a.target !== b.target) return [a, b].filter(Boolean)
    const list = byTarget.get(a.target).items
    const i = list.indexOf(a), j = list.indexOf(b)
    return list.slice(Math.min(i, j), Math.max(i, j) + 1).filter(item => item.kind === a.kind)
  }

  // Lean: blocks by label, declarations by short name, fields by tag.
  const leanByItem = new Map(), fieldsByItem = new Map(), declarations = []
  // What Lean reported the project's declarations rest on (check records'
  // `uses`), by companion; the item each declaration was mapped to by its
  // header; and the items each structure's field tags name.
  const usesByCompanion = new Map(), itemByDeclaration = new Map(), tagsByStructure = new Map()
  const restatements = []
  // The print a block's `-- >` quotes were taken from, compared with the TeX
  // the label prints now (as the classroom's source card compares them,
  // server/lib/lean-reading.mjs). A Lean check says nothing of this.
  const scopes = new Map()
  const printOf = (item, block) => {
    if (item.anchor) return quotedWords(item, block)
    const read = targets.find(t => t.target === item.target)?.read
    if (!read || !item.file) return null
    if (!scopes.has(item.file)) {
      const content = read(item.file)
      scopes.set(item.file, typeof content === 'string' ? texReadingScopes(content) : null)
    }
    const scope = scopes.get(item.file)
    const definition = scope?.labels.find(l => l.label === item.label)
    if (!definition) return null
    const match = matchReadingQuotes(scope.text, definition.ranges, block.quotes)
    const status = match.status === 'differs' && !match.quotes.some(q => q.sourceLine) ? 'unplaced' : match.status
    return { status, reason: match.reason,
      changes: status === 'matched' || status === 'commentary' ? [] : match.quotes
        .filter(q => q.placement !== 'exact')
        .map(q => ({ quote: q.quote, line: q.line, ...(q.paperText !== undefined ? { paperText: q.paperText, sourceLine: q.sourceLine, quoteChanges: q.quoteChanges || [], paperChanges: q.paperChanges || [] } : {}) })) }
  }
  for (const companion of companions) {
    restatements.push(...restatedPairs(companion.content))
    const blocks = parseSymbolicBlocks(companion.content).flatMap(readingsInHeader)
    const recordText = records.get(companion.file)
    const parsed = recordText === undefined ? null : parseLeanCheckRecord(recordText)
    const sha256 = digest(companion.content)
    // Evidence about bytes the companion no longer holds says nothing now.
    // Only a record that splits each endpoint's statement into what it
    // assumes and what it concludes measures edges: an older one counts a
    // verification result's conclusion as something it uses.
    if (parsed?.record?.uses?.assumed === true && parsed.record.sha256 === sha256) usesByCompanion.set(companion.file, parsed.record.uses)
    const decls = companionDeclarations(companion.content, blocks)
    for (const decl of decls) declarations.push({ ...decl, path: companion.file, content: companion.content })
    for (const block of blocks) {
      const item = resolveWritten(block.label)
      if (!item) continue
      const inBlock = decls.filter(d => d.block === block)
      const main = inBlock[0] || null
      const lines = companion.content.split('\n')
      // A definition stating the claim as a proposition, with a `-- proved
      // by:` line naming the theorem that proves it, is the claim's statement,
      // as lean-check reads it (lean-check-record.mjs).
      const provedBy = main?.kind === 'def' && leanBlockProvedBy(companion.content, block).some(line => !line.error)
      const check = main?.kind === 'theorem' || provedBy
        ? (parsed?.error ? { status: 'check-failed', error: `${leanCheckRecordPath(companion.file)}: ${parsed.error}` }
          : leanCheckStatus({ record: parsed?.record, label: block.label, part: block.part, currentSha256: sha256, declaration: main.name,
            // A lone record for one of a remark's results cannot speak for its siblings.
            requireDeclaration: provedBy && item.kind === 'remark', uses: block.uses }))
        : null
      // `-- differs: <label> — <reason>`: the author's account of a difference
      // between this theorem's statement and the paper's.
      const differs = {}
      for (const line of lines.slice(block.startLine - 1, block.endLine)) {
        const said = /^\s*--\s*differs:\s*(\S+)\s*(?:—|--|-)\s*(.+?)\s*$/.exec(line)
        const about = said && resolveWritten(said[1])
        if (about) differs[key(about)] = said[2]
      }
      // `-- hypothesis: <declaration> — <printed words>`: the author's account
      // of where the paper itself states a hypothesis this theorem takes; with
      // `— adds: <what>` after it, of what Lean's assumes beyond those words.
      const printedHypotheses = lines.slice(block.startLine - 1, block.endLine).flatMap(line => {
        const said = /^\s*--\s*hypothesis:\s*(\S+)\s+(?:—|--|-)\s+(.+?)(?:\s+(?:—|--|-)\s+adds:\s*(.*?))?\s*$/.exec(line)
        return said ? [{ name: said[1], words: said[2], ...(said[3] === undefined ? {} : { adds: said[3] || 'more than that' }) }] : []
      })
      const print = printOf(item, block)
      const entry = { path: companion.file, startLine: block.startLine, endLine: block.endLine, part: block.part || null,
        ...(print ? { print } : {}),
        ...(Object.keys(differs).length ? { differs } : {}),
        ...(printedHypotheses.length ? { printedHypotheses } : {}),
        kind: provedBy ? 'theorem' : main?.kind || 'none', ...(provedBy ? { provedBy: true } : {}), name: main?.name || null, qualified: main?.qualified || null, declarations: inBlock.map(d => d.name), declared: inBlock.map(d => ({ name: d.name, qualified: d.qualified, ...printedAtAbove(lines, d.line) })),
        source: lines.slice(block.startLine - 1, block.endLine).join('\n'),
        // The main declaration alone, with the docstring just above it.
        declaration: main ? { line: docStart(lines, main.line), text: lines.slice(docStart(lines, main.line) - 1, main.endLine).join('\n').trimEnd() } : null,
        check,
        fields: inBlock.filter(d => d.kind === 'structure').flatMap(d => structureFields(companion.content, d).map(f => ({ ...f, structure: d.name }))) }
      if (!leanByItem.has(key(item))) leanByItem.set(key(item), [])
      leanByItem.get(key(item)).push(entry)
      if (main) itemByDeclaration.set(main.qualified, item)
      // An assumption's block may state it in cases (A.8 (a) and (b) as two
      // structures): each Prop declared there is that assumption.
      if (item.kind === 'assumption') for (const d of inBlock.slice(1)) if (d.prop && !itemByDeclaration.has(d.qualified)) itemByDeclaration.set(d.qualified, item)
    }
    for (const decl of decls.filter(d => d.kind === 'structure')) {
      for (const field of structureFields(companion.content, decl)) for (const tag of field.tags) {
        const item = resolveWritten(tag.label)
        if (!item) continue
        if (!tagsByStructure.has(decl.qualified)) tagsByStructure.set(decl.qualified, new Set())
        tagsByStructure.get(decl.qualified).add(key(item))
        if (!fieldsByItem.has(key(item))) fieldsByItem.set(key(item), [])
        const list = fieldsByItem.get(key(item))
        const existing = list.findIndex(e => e.path === companion.file && e.line === field.line && e.structure === decl.name && e.field === field.name)
        const nextEntry = { path: companion.file, line: field.line, structure: decl.name, field: field.name, part: tag.part, text: field.text }
        if (existing >= 0) {
          if (!list[existing].part && nextEntry.part) list[existing] = nextEntry
        } else {
          list.push(nextEntry)
        }
      }
    }
  }
  // A declaration no tagged block heads, whose docstring names paper labels
  // (`Assumption A.8 (as:panel_eta) (b)`), carries those items, as a tagged
  // field does: what the statement reaches through it is cited there.
  for (const decl of declarations) {
    if (itemByDeclaration.has(decl.qualified)) continue
    const doc = leanDoc(decl.content, decl.line)
    if (!doc) continue
    for (const m of doc.matchAll(TAG)) {
      if (/^https?:/.test(m[1])) continue
      const item = resolveWritten(m[1])
      // A result named in passing ("used by Corollary 3.4") is not what the
      // declaration states.
      if (!item || item.kind === 'claim') continue
      if (!tagsByStructure.has(decl.qualified)) tagsByStructure.set(decl.qualified, new Set())
      tagsByStructure.get(decl.qualified).add(key(item))
    }
  }
  const declarationByShort = new Map()
  for (const decl of declarations) {
    if (!declarationByShort.has(decl.short)) declarationByShort.set(decl.short, [])
    declarationByShort.get(decl.short).push(decl)
  }

  let notationIndex = null
  const getIndex = () => (notationIndex ||= leanDeclarationIndex(companions.map(c => ({ file: c.file, content: c.content }))))
  const byQualified = new Map(declarations.map(d => [d.qualified, d]))
  const blockModulePrefix = block => {
    const checkName = block?.check?.name, q = block?.qualified
    return checkName && q && checkName.endsWith(`.${q}`) ? checkName.slice(0, checkName.length - q.length) : ''
  }
  const resolveInBlock = (block, rawName) => {
    if (!block?.path) return null
    const index = getIndex()
    const scope = leanScopeAt(index, block.path, block.declaration?.line || block.startLine)
    const clean = stripModulePrefix(String(rawName).replace(/^_root_\./, ''), blockModulePrefix(block))
    return resolveLeanIdentifier(index, clean, scope)
  }

  // What a Lean statement takes: the companion declarations heading its
  // hypotheses (binder types and premises), and the paper-labelled
  // definitions it names anywhere.
  // Names a text binds itself (`(row : …)`, `(u γ mass : ℝ)`, `fun n sample =>`):
  // variables, never declarations it takes.
  const boundNames = code => new Set([
    ...[...code.matchAll(/[({⦃\[]\s*([^:(){}\[\]⦃⦄]+?)\s*:(?!=)/gu)].flatMap(m => m[1].trim().split(/\s+/)),
    ...[...code.matchAll(/\bfun\s+([^=]+?)=>/gu)].flatMap(m => m[1].trim().split(/\s+/)),
  ])
  const isBoundRef = (bound, name) => {
    const clean = String(name).replace(/^_root_\./, '')
    return bound.has(clean) || bound.has(clean.split('.')[0])
  }
  const companionNamed = (name, own, block = null) => {
    const clean = stripModulePrefix(String(name).replace(/^_root_\./, ''), blockModulePrefix(block))
    const resolved = block ? resolveInBlock(block, clean) : null
    if (resolved && byQualified.has(resolved)) {
      const d = byQualified.get(resolved)
      return !own.has(d.name) && !own.has(d.qualified) && d.kind !== 'theorem' ? [d] : []
    }
    return (declarationByShort.get(clean.split('.').at(-1)) || [])
      .filter(d => !own.has(d.name) && !own.has(d.qualified) && d.kind !== 'theorem'
        && (!clean.includes('.') || d.qualified === clean || d.qualified.endsWith(`.${clean}`)))
  }
  const uniqueDecls = list => [...new Map(list.map(d => [d.qualified, d])).values()]
  const leanTakes = (hypText, defText, own, block = null) => {
    const hypCode = maskLeanNonCode(hypText || '')
    const fullStmt = maskLeanNonCode(defText || '')
    const heads = new Set([...hypCode.matchAll(BINDER_HEAD)].map(m => m[1]))
    // In `assumedText`, the final conclusion has already been stripped so every
    // top-level clause is an assumed premise; in full statements, require a trailing `→`.
    for (const m of hypCode.matchAll(PREMISE_HEAD)) heads.add(m[1])
    for (const m of fullStmt.matchAll(PREMISE_HEAD)) {
      if (fullStmt.indexOf('→', m.index + m[0].length) !== -1) heads.add(m[1])
    }
    // A name the statement binds itself (`(u γ mass : ℝ)`) is a variable,
    // never a declaration it takes.
    const bound = new Set([...boundNames(hypCode), ...boundNames(fullStmt)])
    const hypotheses = uniqueDecls([...heads].filter(name => !isBoundRef(bound, name)).flatMap(name => companionNamed(name, own, block)))
    const named = new Set([...fullStmt.matchAll(/[A-Za-z_][A-Za-z0-9_'.₀-₉]*/gu)].map(m => m[0]))
    const definitions = uniqueDecls([...named].filter(name => !isBoundRef(bound, name)).flatMap(name => companionNamed(name, own, block).filter(d => d.block)))
    return { hypotheses, definitions }
  }
  // What a statement reaches through the notation it uses and, one level
  // down, the bodies of the definitions it names: `τ̂` stands for
  // `estimate`, whose body is the paper's estimator. Tagged declarations only.
  const namesIn = text => {
    const code = maskLeanNonCode(text || '')
    const bound = boundNames(code)
    return [...new Set([...code.matchAll(/[A-Za-z_][A-Za-z0-9_'.₀-₉]*/gu)].map(m => m[0]))].filter(name => !isBoundRef(bound, name))
  }
  const leanReachesThrough = (block, statement, own) => {
    const index = getIndex()
    // Each name resolved where it is written, as Lean would: a section
    // variable called `model` is not some other file's `def model`.
    const resolved = (path, line, text) => {
      const scope = leanScopeAt(index, path, line)
      return namesIn(text).map(name => resolveLeanIdentifier(index, name, scope)).map(q => q && byQualified.get(q))
        .filter(d => d && !own.has(d.name) && !own.has(d.qualified) && d.kind !== 'theorem')
    }
    const line = block.declaration?.line || block.startLine
    // The block's own text too: a `-- proved by:` definition's checked
    // statement only applies it, and its body is where the notation is.
    const text = `${statement || ''}\n${block.source || ''}`
    const rhs = leanNotationsUsedBy(index, block.path, line, text).map(n => n.rhs).join('\n')
    const first = resolved(block.path, line, `${text}\n${rhs}`)
    // A definition's own lines, tagged or not: `estimate` may sit in another
    // item's block, and its body is still where the estimator is.
    const second = first.filter(d => d.kind !== 'structure')
      .flatMap(d => resolved(d.path, d.line, d.content.split('\n').slice(d.line - 1, d.endLine).join('\n')))
    return [...resolved(block.path, line, rhs), ...second].filter(d => d.block)
  }

  const pairing = (item, lean, fields) => {
    if (item.kind === 'section') return lean.length ? 'paired' : 'none'
    if (paperLeanStatementBlocks(item.kind, lean).length) return 'paired'
    if (lean.some(b => b.kind !== 'none')) return 'kind-mismatch'
    if (fields.length) return 'fields'
    if (lean.length) return 'empty-header'
    return 'none'
  }

  // What an item's statement cites; a cited section stands for the
  // assumptions and definitions in it, each noted as cited via the section.
  const citesOf = (item, k) => {
    const direct = [...new Set(item.cites.flatMap(cite => expand(item.target, cite)))]
    const cites = direct.map(key), citeVia = {}
    for (const t of direct.filter(t => t.kind === 'section')) {
      for (const m of byTarget.get(t.target).items) {
        if (!(m.offset > t.range.start && m.offset < t.range.end && SECTION_MEMBERS.has(m.kind))) continue
        if (cites.includes(key(m))) continue
        cites.push(key(m))
        citeVia[key(m)] = key(t)
      }
    }
    const own = cites.filter(c => c !== k)
    return { cites: own, ...(Object.keys(citeVia).length ? { citeVia } : {}) }
  }
  // Where the paper prints the words a Lean block quotes for a hypothesis: in
  // the item's own statement, or in the running text of any of its TeX roots,
  // where only a reader can say whether they hold for this item.
  const running = new Map()
  const printedWords = (item, words) => {
    const found = (at, target, more) => ({ said: { words, ...more }, passage: { target, start: at[0], end: at[1] } })
    if (item.anchor) {
      const at = placeOfWords(item.words, words)
      return at && found(at, item.target)
    }
    const own = targets.find(t => t.target === item.target)
    for (const t of [own, ...targets.filter(t => t !== own && t.format !== 'qmd')]) {
      if (!running.has(t.target)) {
        const linear = linearizeTex(t.root, t.read)
        const printed = printedText(linear)
        running.set(t.target, { linear, printed, text: runningText(printed) })
      }
      const { linear, printed, text } = running.get(t.target)
      const here = t === own && placeOfWords(printed.slice(item.range.start, item.range.end), words)
      if (here) return found(here.map(at => at + item.range.start), t.target)
      const at = placeOfWords(text, words)
      if (at) return found(at, t.target, { elsewhere: sourcePosition(linear, at[0], t.read) })
    }
    return null
  }
  const body = scanned[0].items.filter(item => item.body && ROOT_KINDS.has(item.kind))
  const rows = []
  const seen = new Map()
  const row = (item, via, depth, parent) => {
    const k = key(item)
    // A result of the body has its own place, also when an earlier proof cites it.
    if (seen.has(k) || (via !== 'body' && body.includes(item))) { rows.push({ key: k, via, depth, parent, repeat: true }); return }
    seen.set(k, rows.length)
    const lean = leanByItem.get(k) || []
    const fields = fieldsByItem.get(k) || []
    const own = new Set(lean.flatMap(b => [...b.declarations, ...(b.declared || []).map(d => d.qualified)]))
    const takes = new Map(), hypotheses = new Map(), usedIn = new Map()
    for (const block of lean) {
      // A theorem beside an assumption or definition is a result about it:
      // what it takes is not what the item takes.
      if (block.kind !== 'theorem' || (item.kind !== 'claim' && !block.provedBy)) continue
      const statement = block.check?.statement || block.declaration?.text || block.source
      const assumedText = block.check?.statement
        ? leanAssumedType(block.check.statement)
        : leanAssumedDeclaration(block.declaration?.text || block.source, { provedBy: Boolean(block.provedBy) })
      const assumedDef = block.provedBy ? leanAssumedDeclaration(block.declaration?.text || '', { provedBy: true }) : ''
      const hypScan = block.provedBy && assumedDef ? `${assumedText}\n${assumedDef}` : assumedText
      const defScan = block.provedBy && block.declaration?.text ? `${statement}\n${block.declaration.text}` : statement
      const found = leanTakes(hypScan, defScan, own, block)
      const modulePrefix = blockModulePrefix(block)
      const resolve = name => resolveInBlock(block, name)
      const assumedBound = boundNames(maskLeanNonCode(assumedText || ''))
      const defBound = boundNames(maskLeanNonCode(assumedDef || ''))
      // Lean's own split of the statement, where the record has one for this
      // endpoint, says which names are premises: the text reading counts a
      // conclusion as a premise when any → follows it. A `-- proved by:`
      // definition's split covers only its type, not the statement.
      const assumed = !block.provedBy && block.qualified ? usesByCompanion.get(block.path)?.edges?.[block.qualified] : null
      const premise = decl => !assumed || assumed.includes(decl.qualified)
      for (const decl of found.hypotheses) {
        takes.set(decl.qualified, decl)
        if (!premise(decl)) continue
        hypotheses.set(decl.qualified, decl)
        if (!usedIn.has(decl.qualified)) usedIn.set(decl.qualified, [])
        // A checked `-- proved by:` definition's statement only names it: its body says how often.
        usedIn.get(decl.qualified).push({
          quotes: (block.printedHypotheses || []).filter(h => h.name === decl.name || h.name === decl.qualified || decl.qualified.endsWith(`.${h.name}`)),
          uses: Math.max(
            leanUses(assumedText, decl, { bound: assumedBound, resolve, modulePrefix }),
            block.provedBy ? leanUses(assumedDef, decl, { bound: defBound, resolve, modulePrefix }) : 0,
          ),
        })
      }
      for (const decl of found.definitions) takes.set(decl.qualified, decl)
      for (const decl of leanReachesThrough(block, statement, own)) if (!takes.has(decl.qualified)) takes.set(decl.qualified, decl)
    }
    // A hypothesis no paper label heads: something Lean takes that the paper
    // does not state as an assumption of this item. Declarations whose own
    // docstring names a resolved paper label (theorem-level bundles) are
    // paper-backed rather than unprinted Lean-only hypotheses.
    const docResolvesLabel = d => {
      const doc = leanDoc(d.content, d.line)
      if (!doc) return false
      return [...doc.matchAll(TAG)].some(m => !/^https?:/.test(m[1]) && !!resolveWritten(m[1]))
    }
    const labelled = d => Boolean(d.block || docResolvesLabel(d) || (declarationByShort.get(d.short) || []).some(sib => sib.qualified === d.qualified && (sib.block || docResolvesLabel(sib))))
    const leanOnly = [...hypotheses.values()].filter(d => !d.block && !labelled(d) && (d.prop || d.kind === 'structure'))
      .map(d => {
        const doc = leanDoc(d.content, d.line)
        // A Lean convention the print does not state, said in its docstring
        // in the words structure fields use ("Lean convention (not printed)",
        // "not an assumption"): shown quietly, never as an unproved assumption.
        const role = !d.prop ? 'setting' : doc && LEAN_ONLY.test(doc) ? 'convention' : 'hypothesis'
        const found = { name: d.name, role, path: d.path, line: d.line, doc }
        // The author's quotes count only while the paper still prints them, and
        // each for one thing the theorem says the hypothesis of.
        const places = role === 'hypothesis' ? usedIn.get(d.qualified) || [] : [], quoted = places.flatMap(place => place.quotes)
        if (!quoted.length) return found
        const placed = quoted.map(h => printedWords(item, h.words)), adds = quoted.flatMap(h => h.adds ? [h.adds] : [])
        if (!placed.every(Boolean)) return { ...found, notPrinted: quoted.filter((h, i) => !placed[i]).map(h => h.words) }
        const printed = placed.map(p => p.said)
        const passages = place => separatePassages(place.quotes.map(h => placed[quoted.indexOf(h)].passage))
        const short = places.find(place => passages(place) < place.uses)
        if (short) return { ...found, printed, unquoted: { uses: short.uses, quotes: passages(short) } }
        return { ...found, role: adds.length ? 'stronger' : printed.some(p => p.elsewhere) ? 'elsewhere' : 'printed', printed, ...(adds.length ? { adds } : {}) }
      })
    // Each under the structure that declares it, not the block's first declaration.
    const hiddenFields = lean.flatMap(b => b.fields.filter(f => f.leanOnly).map(f => ({ structure: f.structure || b.name, field: f.name, path: b.path, line: f.line, comment: f.comment })))
    rows.push({ key: k, target: item.target, label: item.label, ...(item.aliases ? { aliases: item.aliases } : {}), kind: item.kind, envName: item.envName, number: item.number, title: item.title,
      ...(item.anchor ? { anchor: item.anchor, name: item.name, words: item.words, order: item.offset } : {}),
      page: item.page, body: item.body, file: item.file, line: item.line, endLine: item.endLine, via, depth, parent,
      ...citesOf(item, k),
      lean: { pairing: pairing(item, lean, fields), blocks: lean, fields, leanOnly, hiddenFields } })
    const next = []
    const add = (target, via) => { if (target && key(target) !== k && !next.some(n => key(n.item) === key(target))) next.push({ item: target, via }) }
    if (item.kind === 'section') {
      for (const member of byTarget.get(item.target).items) {
        if (member.offset > item.range.start && member.offset < item.range.end && SECTION_MEMBERS.has(member.kind)) add(member, 'section')
      }
    }
    for (const cite of item.cites) for (const target of expand(item.target, cite)) add(target, 'statement')
    for (const decl of takes.values()) if (decl.block) add(resolveWritten(decl.block.label), 'lean')
    for (const tag of lean.flatMap(b => b.fields.flatMap(f => f.tags))) add(resolveWritten(tag.label), 'lean')
    const proofs = [...(item.proofs || []), ...scanned.flatMap(s => s.foreignProofs.filter(p => goesBy(item, p.owner) && p.ownerPrefix === item.target).map(p => ({ ...p, from: s.target })))]
    for (const proof of proofs) for (const cite of proof.cites) for (const target of expand(proof.from || item.target, cite)) add(target, 'proof')
    for (const child of next) row(child.item, child.via, depth + 1, k)
  }
  for (const item of body) row(item, 'body', 0, null)
  const reached = rows.length
  for (const s of scanned) for (const item of s.items) {
    if (seen.has(key(item))) continue
    if (item.kind === 'claim' || leanByItem.has(key(item))) row(item, 'unreached', 0, null)
  }
  const skipped = scanned.flatMap(s => s.skipped.map(label => `${s.target}:${label}`))
  // Edges in correspondence: where a check record says what a theorem's
  // statement rests on, compare the paper items its statement cites with the
  // mapped items Lean reaches through declarations nobody mapped.
  const mappedKeys = new Set([...leanByItem.keys(), ...fieldsByItem.keys(), ...[...tagsByStructure.values()].flatMap(keys => [...keys])])
  const itemByKey = new Map(scanned.flatMap(s => s.items).map(item => [key(item), item]))
  const rowByKey = new Map(rows.filter(r => !r.repeat).map(r => [r.key, r]))
  for (const r of rows) {
    if (r.repeat || !r.lean) continue
    r.lean.edges = edgeCorrespondence(r, { usesByCompanion, itemByDeclaration, tagsByStructure, mappedKeys, kindOf: k => itemByKey.get(k)?.kind, restatements, citesOf: k => rowByKey.get(k)?.cites || [] })
  }
  return { rows, reached, skipped }
}

/**
 * A theorem's edges against the paper's. `measured` is false unless every
 * theorem block of the row has a fresh check record that carries `uses`.
 * `paperOnly`: mapped items the statement cites that Lean's statement never
 * reaches. `leanOnly`: mapped items Lean reaches that the statement does not
 * cite. Items a statement cites that nothing maps are `unmapped`. Cited claims
 * are left out: a Lean statement takes hypotheses, not other theorems.
 */
export function edgeCorrespondence(row, { usesByCompanion, itemByDeclaration, tagsByStructure, mappedKeys, kindOf, restatements = [], citesOf = () => [] }) {
  // An assumption's or definition's own statement is a definition. A theorem
  // beside it (a sufficient condition for it) is a result about it, and its
  // premises are not the item's.
  const theorems = row.lean.blocks.filter(b => b.kind === 'theorem' && b.qualified && (row.kind === 'claim' || b.provedBy))
  if (!theorems.length) return null
  const graphs = theorems.map(b => usesByCompanion.get(b.path))
  if (theorems.some((block, i) => !graphs[i]?.edges?.[block.qualified])) return { measured: false }
  // A name written partly qualified (under an open namespace) names the
  // declaration whose full name ends with it.
  const names = n => [n, ...n.split('.').map((_, i, parts) => parts.slice(i + 1).join('.')).filter(Boolean)]
  const mappedName = written => {
    for (const map of [itemByDeclaration, tagsByStructure]) for (const name of map.keys()) {
      if (name === written || name.endsWith(`.${written}`)) return name
    }
    return null
  }
  // The reader's restatement a statement's declaration stands for: where a
  // synced companion has Lean check that the two are the same, and otherwise
  // by the naming restatements share, the reader's `X.Restated.y` for the
  // proofs' `X.y`. A paper's audit (such as a ReadingAudit file outside the
  // reading files) checks that naming; the app does not.
  const restated = new Map()
  for (const map of [itemByDeclaration, tagsByStructure]) for (const name of map.keys()) {
    if (/(?:^|\.)Restated\./.test(name)) restated.set(name.replace(/(^|\.)Restated\./, '$1'), name)
  }
  for (const { copy, original } of restatements) {
    const name = mappedName(copy)
    if (name) restated.set(original, name)
  }
  const readerName = name => {
    if (itemByDeclaration.has(name) || tagsByStructure.has(name)) return name
    for (const suffix of names(name)) if (restated.has(suffix)) return restated.get(suffix)
    return name
  }
  // The mapped items reached from some declarations, through declarations
  // nobody mapped.
  const reach = (from, edges, into) => {
    const seen = new Set()
    const queue = [...from]
    while (queue.length) {
      const name = queue.shift()
      if (seen.has(name)) continue
      seen.add(name)
      const reader = readerName(name)
      // A structure carries the items its fields name, mapped itself or not.
      for (const k of tagsByStructure.get(reader) || []) into.add(k)
      const item = itemByDeclaration.get(reader)
      if (item) { into.add(`${item.target}\u0000${item.label}`); continue }
      queue.push(...(edges[name] || []))
    }
  }
  const reached = new Set(), concluded = new Set()
  theorems.forEach((block, i) => {
    reach(graphs[i].edges[block.qualified] || [], graphs[i].edges, reached)
    reach(graphs[i].conclusions?.[block.qualified] || [], graphs[i].edges, concluded)
  })
  reached.delete(row.key)
  concluded.delete(row.key)
  const cited = row.cites.filter(k => kindOf(k) !== 'claim')
  // "Under the conditions of Theorem 3.1": a cited claim brings what its own
  // statement cites, and a cited assumption what it says holds ("Assumptions
  // 2.1--2.2 hold"), each noted as cited via it. A claim may be cited for its
  // conclusion instead, so what it brings and Lean does not assume is no
  // difference.
  const via = { ...(row.citeVia || {}) }
  for (const claim of row.cites.filter(k => kindOf(k) === 'claim' || kindOf(k) === 'assumption')) {
    for (const k of citesOf(claim)) {
      if (k === row.key || kindOf(k) === 'claim' || cited.includes(k) || k in via) continue
      via[k] = claim
    }
  }
  const inherited = Object.keys(via).filter(k => !cited.includes(k))
  const both = [...cited, ...inherited]
  const pick = (list, keep) => Object.fromEntries(list.filter(k => k in via).map(k => [k, via[k]]).filter(([k]) => keep.includes(k)))
  const agree = both.filter(k => mappedKeys.has(k) && reached.has(k))
  // A difference the Lean explains (`-- differs: <label> — <reason>` in the
  // theorem's block) is told with its reason, apart from the unexplained.
  const reasons = Object.assign({}, ...theorems.map(b => b.differs || {}))
  const concludedCited = both.filter(k => mappedKeys.has(k) && !reached.has(k) && concluded.has(k))
  const viaUnused = both.filter(k => k in via && mappedKeys.has(k) && !reached.has(k) && !concluded.has(k))
  return {
    measured: true,
    agree,
    // What the statement cites and Lean's statement concludes rather than
    // assumes: a construction or a verification providing it.
    concluded: concludedCited,
    paperOnly: cited.filter(k => mappedKeys.has(k) && !reached.has(k) && !concluded.has(k) && !(k in via) && !(k in reasons)),
    viaUnused,
    leanOnly: [...reached].filter(k => !both.includes(k) && !(k in reasons)),
    explained: Object.fromEntries(Object.entries(reasons).filter(([k]) =>
      (cited.includes(k) && !reached.has(k) && !concluded.has(k) && !(k in via)) || (reached.has(k) && !both.includes(k)))),
    unmapped: cited.filter(k => !mappedKeys.has(k) && !(k in reasons)),
    via: pick(both, [...agree, ...concludedCited, ...viaUnused, ...cited]),
    truncated: graphs.some(g => g.truncated),
  }
}

/**
 * The restatements a companion has Lean check: `#restates A B` and
 * `#restates_inductive A B` commands, and `example : @A = @B := rfl`. Each
 * says the reader's `A` is the proofs' `B`, so a statement that uses `B`
 * uses what `A`'s header maps. Names are as written, possibly relative to an
 * open namespace.
 */
export function restatedPairs(content) {
  const text = String(content || '')
  // Most files restate nothing: neither command appears in them at all.
  if (!text.includes('#restates') && !text.includes('example')) return []
  const code = maskLeanNonCode(text)
  const pairs = []
  for (const m of code.matchAll(/^#restates(?:_inductive)?\s+(\S+)\s+(\S+)/gm)) pairs.push({ copy: m[1], original: m[2] })
  for (const m of code.matchAll(/^example\s*:\s*@(\S+)\s*=\s*@(\S+)\s*:=\s*rfl\b/gm)) pairs.push({ copy: m[1], original: m[2] })
  return pairs
}

function leanDoc(content, line) {
  const lines = String(content).split('\n')
  let i = line - 2
  const doc = []
  while (i >= 0 && !/\/--/.test(lines[i])) { doc.unshift(lines[i]); i-- }
  if (i < 0 || line - 2 - i > 40) return null
  doc.unshift(lines[i])
  return doc.join(' ').replace(/\/--|-\//g, '').replace(/\s+/g, ' ').trim() || null
}

// The first line of the docstring directly above a declaration, or the
// declaration's own line.
function docStart(lines, line) {
  let i = line - 2
  if (i < 0 || !/-\/\s*$/.test(lines[i]) && !/^\s*\/--/.test(lines[i])) return line
  while (i >= 0 && !/^\s*\/--/.test(lines[i])) i--
  return i >= 0 && line - 2 - i <= 40 ? i + 1 : line
}
