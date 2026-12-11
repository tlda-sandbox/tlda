// The project's own Lean declarations, read from its Lean source as text, and
// the declaration an identifier written in one of its files names. Nothing
// here runs Lean: the names come from declaration lines, the scope from the
// file's `namespace`, `section`, `end` and `open` commands, and resolution
// follows Lean's rule for a name written under them. A name this cannot
// settle to one declaration is left unresolved, never guessed.
import { companionDeclarations, restatedPairs, structureFields } from './paper-lean-correspondence.mjs'
import { maskLeanNonCode } from './symbolic-reading.mjs'

// A Lean identifier, as Lean reads one: letters of any script (Greek, letterlike
// symbols, subscripts), `_`, digits and `'` after the first; λ, Π and Σ are
// binders, never names. `LEAN_NAME` takes dotted components.
const LEAN_START = "(?![λΠΣ])[\\p{L}_]"
const LEAN_REST = "[\\p{L}\\p{N}_']"
export const LEAN_IDENT = `${LEAN_START}${LEAN_REST}*`
export const LEAN_NAME = `${LEAN_START}[\\p{L}\\p{N}_'.]*`
const startsIdent = new RegExp(`^${LEAN_START}`, 'u')

// The first line of a `/-- ... -/` docstring ending just above `line`, or `line`.
function docStart(lines, line) {
  let i = line - 2
  if (i < 0 || !/-\/\s*$/.test(lines[i]) && !/^\s*\/--/.test(lines[i])) return line
  while (i >= 0 && !/^\s*\/--/.test(lines[i])) i--
  return i >= 0 && line - 2 - i <= 40 ? i + 1 : line
}

// The `open` commands of a file, each with the namespace it was written in
// and how far it reaches: to the `end` of the namespace or section it is in.
// A `variable` command is the line it starts on and the indented lines that
// continue it.
function variableCommand(raw, code, i) {
  let end = i
  while (end + 1 < code.length && /^\s+\S/.test(code[end + 1])) end++
  return { text: raw.slice(i, end + 1).join('\n'), last: end }
}

function scopeEvents(content) {
  const raw = String(content).split('\n')
  const code = maskLeanNonCode(content).split('\n')
  const frames = [{ namespace: '', opens: [], variables: [], start: 1 }]
  const opens = []
  const variables = []
  const notations = []
  const namespaces = []
  for (let i = 0; i < code.length; i++) {
    const line = code[i]
    const top = frames.at(-1)
    const opened = /^\s*namespace\s+(\S+)/.exec(line)
    if (opened) {
      frames.push({ namespace: top.namespace ? `${top.namespace}.${opened[1]}` : opened[1], opens: [], variables: [], notations: [], start: i + 1 })
      continue
    }
    if (/^\s*(?:noncomputable\s+)?section\b/.test(line)) { frames.push({ namespace: top.namespace, opens: [], variables: [], notations: [], start: i + 1 }); continue }
    if (/^\s*end\b/.test(line)) {
      if (frames.length > 1) {
        const frame = frames.pop()
        namespaces.push({ namespace: frame.namespace, from: frame.start, to: i + 1 })
        for (const open of frame.opens) open.to = i + 1
        for (const variable of frame.variables) variable.to = i + 1
        for (const notation of frame.notations || []) notation.to = i + 1
      }
      continue
    }
    if (/^variable\b/.test(line.trimStart())) {
      const { text, last } = variableCommand(raw, code, i)
      const entry = { text, from: i + 1, to: Infinity }
      top.variables.push(entry)
      variables.push(entry)
      i = last
      continue
    }
    // A notation the reader meets in a statement (`τ̂`, `P̂[…]`): shown with
    // the variables in force, so the symbol says what it stands for. A local
    // or scoped one ends with its section or namespace.
    const notation = /^\s*(?:(local|scoped)\s+)?(?:notation3?|infixl?|infixr|prefix|postfix)\b/.exec(line)
    if (notation) {
      const { text, last } = variableCommand(raw, code, i)
      const entry = { text, from: i + 1, to: Infinity }
      if (notation[1]) (top.notations ||= []).push(entry)
      notations.push(entry)
      i = last
      continue
    }
    const open = /^\s*open\s+(.*)$/.exec(line)
    if (!open) continue
    const words = open[1].trim().split(/\s+/)
    // `open scoped X` brings in notation, not names; `open X in` reaches the
    // next command only, which this text reading does not delimit.
    if (words[0] === 'scoped' || words.includes('in')) continue
    const cut = words.findIndex(word => word === 'hiding' || word === 'renaming')
    const names = []
    let only = null
    for (const word of cut < 0 ? words : words.slice(0, cut)) {
      if (word.startsWith('(')) { only = []; }
      if (only) { only.push(...word.replace(/[()]/g, '').split(/\s+/).filter(Boolean)); continue }
      names.push(word)
    }
    for (const name of names) {
      const entry = { name, within: top.namespace, from: i + 1, to: Infinity, only }
      top.opens.push(entry)
      opens.push(entry)
    }
  }
  for (const frame of frames.slice(1)) namespaces.push({ namespace: frame.namespace, from: frame.start, to: Infinity })
  return { opens, variables, notations, namespaces }
}

/** The `variable` commands in force at a line of a file, in source order:
 *  the binders Lean adds to a declaration there without its text naming them. */
export function leanVariablesAt(index, file, line) {
  return index.scopeEventsOf(file).variables.filter(v => v.from < line && line < v.to).map(v => v.text)
}

/** The notation commands in force at a line of a file, in source order. */
export function leanNotationsAt(index, file, line) {
  return (index.scopeEventsOf(file).notations || []).filter(v => v.from < line && line < v.to).map(v => v.text)
}

/**
 * The notation in force at a line that `text` uses: each command whose first
 * quoted token appears in it as a token (`D` is not the D of `Design`, nor `τ`
 * the τ of `τ̂`), with what it stands for (`rhs`, after `=>`).
 */
export function leanNotationsUsedBy(index, file, line, text) {
  return leanNotationsAt(index, file, line).flatMap(command => {
    const symbol = /"([^"]+)"/.exec(command)?.[1]
    if (!symbol) return []
    const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // A name-like end of the symbol must not run into a neighbouring name; a
    // bracketed end (a postfix `(X)` written after its argument) may.
    const before = /^[\p{L}\p{N}_']/u.test(symbol) ? `(?<![\\p{L}\\p{N}_'.])` : ''
    const after = /[\p{L}\p{N}\p{M}_']$/u.test(symbol) ? `(?![\\p{L}\\p{N}\\p{M}_'*])` : ''
    if (!new RegExp(`${before}${escaped}${after}`, 'u').test(text)) return []
    const arrow = command.indexOf('=>')
    return [{ text: command, symbol, rhs: arrow < 0 ? '' : command.slice(arrow + 2) }]
  })
}

const prefixes = namespace => {
  const parts = namespace ? namespace.split('.') : []
  return parts.map((_, i) => parts.slice(0, parts.length - i).join('.'))
}

/**
 * The declarations of a project's Lean files.
 * @param files [{ file, content }]
 */
export function leanDeclarationIndex(files) {
  const declarations = new Map()
  const contents = new Map()
  const restated = new Map()
  const duplicates = new Set()
  const add = decl => {
    if (declarations.has(decl.qualified)) duplicates.add(decl.qualified)
    else declarations.set(decl.qualified, decl)
  }
  for (const { file, content } of files) {
    contents.set(file, String(content))
    for (const decl of companionDeclarations(content, [])) {
      if (decl.keyword === 'instance') continue
      add({ qualified: decl.qualified, name: decl.name, keyword: decl.keyword, kind: decl.kind, path: file, line: decl.line, endLine: decl.endLine })
      if (decl.kind !== 'structure') continue
      for (const field of structureFields(content, decl)) {
        add({ qualified: `${decl.qualified}.${field.name}`, name: field.name, keyword: 'field', kind: 'field', path: file, line: field.line,
          endLine: field.line + field.text.split('\n').length - 1, structure: decl.qualified })
      }
    }
    for (const { copy, original } of restatedPairs(content)) {
      const line = String(content).split('\n').findIndex(l => l.includes(copy) && l.includes(original)) + 1
      restated.set(original, { copy, path: file, line })
    }
  }
  // A name two files both declare is not one declaration (a file Lean never
  // builds, or two libraries): it resolves to neither.
  for (const name of duplicates) declarations.delete(name)
  const namespaces = new Set()
  for (const name of declarations.keys()) for (const prefix of prefixes(name).slice(1)) namespaces.add(prefix)
  const events = new Map()
  const scopeEventsOf = file => {
    if (!events.has(file)) events.set(file, contents.has(file) ? scopeEvents(contents.get(file)) : { opens: [], variables: [], namespaces: [] })
    return events.get(file)
  }
  return { declarations, contents, restated, namespaces, scopeEventsOf }
}

/** The namespace and opened namespaces in force at a line of a file. */
export function leanScopeAt(index, file, line) {
  const { opens, namespaces } = index.scopeEventsOf(file)
  const namespace = namespaces.filter(n => n.from <= line && line < n.to).sort((a, b) => b.namespace.length - a.namespace.length)[0]?.namespace || ''
  const known = name => index.namespaces.has(name) || index.declarations.has(name)
  const opened = []
  for (const open of opens) {
    if (open.from > line || line >= open.to) continue
    // `open X` under namespace `A.B` opens `A.B.X`, `A.X` or `X`, whichever exists.
    const target = [...prefixes(open.within).map(p => `${p}.${open.name}`), open.name].find(known)
    if (target) opened.push({ namespace: target, only: open.only })
  }
  return { file, line, namespace, opens: opened }
}

/**
 * The project declaration a name written at `scope` refers to, or null when it
 * names none of the project's declarations or more than one. As Lean does,
 * the innermost namespace with a match wins; an opened namespace matches at
 * every level. A bare name reaches a structure's field only by its qualified
 * form (`DGP.propensity`): a bare field name is far more often a variable
 * bound where this reading cannot see it.
 */
export function resolveLeanIdentifier(index, name, scope) {
  const has = qualified => index.declarations.has(qualified) ? qualified : null
  // A field still counts toward ambiguity when it is not linked bare.
  const settle = found => found.length !== 1 || (index.declarations.get(found[0]).kind === 'field' && !name.includes('.')) ? null : found[0]
  if (name.startsWith('_root_.')) return has(name.slice('_root_.'.length)) && settle([name.slice('_root_.'.length)])
  const head = name.split('.')[0]
  const fromOpens = scope.opens.filter(o => !o.only || o.only.includes(head)).map(o => has(`${o.namespace}.${name}`)).filter(Boolean)
  for (const prefix of [...prefixes(scope.namespace), '']) {
    const found = [...new Set([has(prefix ? `${prefix}.${name}` : name), ...fromOpens].filter(Boolean))]
    if (found.length) return settle(found)
  }
  return null
}

/** The reader's restatement of a declaration, when the project has one:
 *  a copy Lean checks (`#restates`, or `example : @A = @B := rfl`), or by the
 *  naming restatements share, `X.Restated.y` for `X.y`. */
export function leanRestatement(index, qualified) {
  const checked = index.restated.get(qualified)
  if (checked && index.declarations.has(checked.copy)) return { qualified: checked.copy, checkedAt: { path: checked.path, line: checked.line } }
  const parts = qualified.split('.')
  const byName = [...parts.slice(0, -1), 'Restated', parts.at(-1)].join('.')
  return index.declarations.has(byName) ? { qualified: byName, checkedAt: null } : null
}

// Names an excerpt binds itself: binders, `∀`/`∃`/`fun` variables, `let` and
// `have` names, and the fields a structure excerpt declares. Each is a
// variable there, whatever the project declares by that name.
export function leanBoundNames(text) {
  const code = maskLeanNonCode(String(text || ''))
  const bound = new Set()
  const words = s => s.trim().split(/\s+/).filter(w => startsIdent.test(w))
  for (const m of code.matchAll(/[({⦃[]\s*([^:(){}[\]⦃⦄]+?)\s*:(?!=)/gu)) for (const w of words(m[1])) bound.add(w)
  for (const m of code.matchAll(/(?:∀|∃|∃!|fun|λ|Σ|∑|∏|⋃|⋂)\s*([^,:=>]*?)\s*(?:,|:|=>|↦)/gu)) for (const w of words(m[1].replace(/[({⦃[\]})⦄]/g, ' '))) bound.add(w)
  for (const m of code.matchAll(new RegExp(`\\b(?:let|have|obtain|set)\\s+(${LEAN_IDENT})`, 'gu'))) bound.add(m[1])
  for (const m of code.matchAll(new RegExp(`^\\s+(${LEAN_IDENT})\\s*:(?!=)`, 'gmu'))) bound.add(m[1])
  return bound
}

// What the hover card shows for a declaration: its docstring and its source.
// A theorem's proof after `:=` is omitted; a `def`/`abbrev` body and a
// structure's fields ARE the definition a reader wants to see (capped at
// SIGNATURE_LINES).
const SIGNATURE_LINES = 24

function signatureLines(lines, decl) {
  const text = lines.slice(decl.line - 1, decl.endLine)
  const code = maskLeanNonCode(text.join('\n')).split('\n')
  if (decl.kind !== 'theorem') return text
  let depth = 0
  for (let i = 0; i < code.length; i++) {
    for (let j = 0; j < code[i].length; j++) {
      const ch = code[i][j]
      if ('([{⦃⟨'.includes(ch)) depth++
      else if (')]}⦄⟩'.includes(ch)) depth = Math.max(0, depth - 1)
      else if (depth === 0 && ch === ':' && code[i][j + 1] === '=') {
        const kept = text.slice(0, i)
        const before = text[i].slice(0, j).trimEnd()
        if (before) kept.push(before)
        return kept
      }
    }
  }
  return text
}

/** The card for one declaration: where it is, its docstring and signature,
 *  cut at `lines` lines. */
export function leanDeclarationCard(index, qualified, { lines: limit = SIGNATURE_LINES } = {}) {
  const decl = index.declarations.get(qualified)
  if (!decl) return null
  const lines = index.contents.get(decl.path).split('\n')
  const from = decl.kind === 'field' ? decl.line : docStart(lines, decl.line)
  const doc = from < decl.line
    ? lines.slice(from - 1, decl.line - 1).join('\n').replace(/^\s*\/--/, '').replace(/-\/\s*$/, '').replace(/\s+/g, ' ').trim() || null
    : decl.kind === 'field' ? (/--\s*(.*)$/.exec(lines[decl.line - 1])?.[1].trim() || null) : null
  const all = signatureLines(lines, decl).filter(line => !/^\s*--\s*(-{4,}|>)/.test(line))
  while (all.length && !all.at(-1).trim()) all.pop()
  const shown = all.slice(0, limit)
  // Re-indent a field's lines to the left margin of the card.
  const indent = Math.min(...shown.filter(l => l.trim()).map(l => l.search(/\S/)))
  const signature = shown.map(l => l.slice(Number.isFinite(indent) ? indent : 0)).join('\n')
  return { ...decl, doc, signature, more: all.length - shown.length }
}
