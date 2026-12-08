#!/usr/bin/env node
// Write a Lean check record for a companion file: run real Lean on it and
// record, for each reading block that declares one theorem or lemma, what
// Lean reports about that endpoint. An author or agent runs this; the build
// never runs Lean. The record is evidence for the reader, never authority.
//
//   node scripts/lean-check.mjs checks/main/claims.lean... [--lean PATH] [--revision SHA]
//   node scripts/lean-check.mjs FILE... --emit-probe DIR      (then run Lean elsewhere)
//   node scripts/lean-check.mjs FILE... --from-probe DIR --toolchain "$(lean --version)"
//
// The record lands beside the companion as `<companion>.lean-check.json`
// (shape: shared/lean-check-record.mjs). `--lean` names the Lean 4 binary
// (default: `lean` on PATH). `--revision` records the project source revision
// the companion was checked at.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parseSymbolicBlocks, readingsInHeader } from '../shared/symbolic-reading.mjs'
import { leanCheckRecordPath, parseLeanCheckRecord } from '../shared/lean-check-record.mjs'

const run = promisify(execFile)

// A top-level theorem or lemma, after any attributes and modifiers.
const DECLARATION = /^(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|nonrec)\s+)*(?:theorem|lemma)\s+([^\s:({[⦃]+)/

// Lean source with comments blanked to spaces, so a commented-out theorem is
// not a declaration and line numbers stay put.
function code(text) {
  let out = '', depth = 0
  for (let i = 0; i < text.length; i++) {
    const two = text.slice(i, i + 2)
    if (depth === 0 && two === '--') {
      while (i < text.length && text[i] !== '\n') { out += ' '; i++ }
      if (i < text.length) out += '\n'
      continue
    }
    if (two === '/-') { depth++; out += '  '; i++; continue }
    if (depth > 0 && two === '-/') { depth--; out += '  '; i++; continue }
    out += depth > 0 && text[i] !== '\n' ? ' ' : text[i]
  }
  return out
}

/**
 * The endpoint of each reading block: the one theorem or lemma it declares,
 * fully qualified by the namespaces open at that line. A block declaring none
 * or several has no endpoint and gets no status.
 */
export function companionEndpoints(content, skipped = []) {
  const lines = code(content).split('\n')
  const namespaceAt = []
  const stack = []
  for (const line of lines) {
    namespaceAt.push(stack.filter(Boolean).join('.'))
    const open = /^\s*namespace\s+(\S+)/.exec(line)
    const section = /^\s*(?:noncomputable\s+)?section\b/.exec(line)
    const end = /^\s*end\b/.exec(line)
    if (open) stack.push(open[1])
    else if (section) stack.push('')
    else if (end) stack.pop()
  }
  const endpoints = []
  for (const block of parseSymbolicBlocks(content).flatMap(readingsInHeader)) {
    const found = []
    for (let line = block.startLine; line <= block.endLine; line++) {
      const match = DECLARATION.exec(lines[line - 1]?.trimStart() || '')
      if (match && /^\S/.test(lines[line - 1])) found.push({ line, name: match[1] })
    }
    if (found.length > 1) skipped.push({ label: block.label, startLine: block.startLine, names: found.map(f => f.name) })
    if (found.length !== 1) continue
    const { line, name } = found[0]
    const prefix = name.startsWith('_root_.') ? '' : namespaceAt[line - 1]
    endpoints.push({ label: block.label, startLine: block.startLine, endLine: block.endLine,
      name: (prefix ? `${prefix}.` : '') + name.replace(/^_root_\./, ''),
      ...(block.uses?.length ? { mappings: block.uses } : {}) })
  }
  return endpoints
}

/** The probe appended after the companion: Lean's type and axioms of each endpoint. */
export function probeLines(endpoints, companionLineCount) {
  const commands = []
  endpoints.forEach((endpoint, index) => {
    commands.push({ index, kind: 'statement', line: companionLineCount + 1 + commands.length, text: `#check @${endpoint.name}` })
    commands.push({ index, kind: 'axioms', line: companionLineCount + 1 + commands.length, text: `#print axioms ${endpoint.name}` })
  })
  return commands
}

/**
 * The probe that asks Lean which of the project's own declarations each
 * endpoint's statement rests on: one `#eval` after the other probes. From
 * each endpoint it follows, through declarations outside Lean, Std and
 * Mathlib, the constants of a definition's type and value, of a structure's
 * constructor, and of a theorem's statement -- never a proof. It replies with
 * one information message, `tlda-uses {"edges":{name:[names]},"truncated":b}`.
 * A companion that does not import Lean cannot run it; the record then
 * carries no `uses`, and no endpoint's status changes.
 */
export function usesProbe(endpoints, { limit = 4000 } = {}) {
  const starts = endpoints.map(endpoint => `\`${endpoint.name.split('.').map(part => /^[A-Za-z_][A-Za-z0-9_'!?₀-₉]*$/u.test(part) || /^«[^«»]*»$/u.test(part) ? part : `«${part}»`).join('.')}`)
  return [
    // An endpoint's statement split by polarity: what it assumes (binder
    // types and premises, wherever they sit) and what it concludes (the rest,
    // and the witnesses it provides). Only what it assumes is an edge.
    'open Lean in',
    'partial def tldaUsesSplit (e : Expr) (concl : Bool) (acc : Array Name × Array Name) : Array Name × Array Name :=',
    '  let add (x : Expr) (assumed : Bool) (acc : Array Name × Array Name) : Array Name × Array Name :=',
    '    x.getUsedConstants.foldl (fun (a, c) n => if assumed then (a.push n, c) else (a, c.push n)) acc',
    '  match e with',
    '  | .forallE _ d b _ => if concl then tldaUsesSplit b concl (add d true acc) else add e true acc',
    '  | .lam _ d b _ => tldaUsesSplit b concl (add d (!concl) acc)',
    '  | .letE _ t v b _ => tldaUsesSplit b concl (add v (!concl) (add t (!concl) acc))',
    '  | .mdata _ x => tldaUsesSplit x concl acc',
    '  | .app .. =>',
    '    if e.isAppOfArity `Exists 2 then tldaUsesSplit e.appArg! concl (add e.appFn!.appArg! (!concl) acc)',
    '    else if e.isAppOfArity `And 2 || e.isAppOfArity `Or 2 || e.isAppOfArity `Iff 2 then',
    '      tldaUsesSplit e.appArg! concl (tldaUsesSplit e.appFn!.appArg! concl acc)',
    '    else add e (!concl) acc',
    '  | _ => add e (!concl) acc',
    '#eval show Lean.Elab.Command.CommandElabM Unit from do',
    '  let env ← Lean.getEnv',
    '  let standard : List Lean.Name := [`Init, `Lean, `Std, `Mathlib, `Batteries, `Aesop, `Qq, `ProofWidgets, `Plausible, `ImportGraph, `LeanSearchClient, `Lake]',
    '  let inProject (n : Lean.Name) : Bool :=',
    '    !n.isInternal && match env.getModuleIdxFor? n with',
    '      | none => true',
    '      | some i => !standard.contains (env.header.moduleNames[i.toNat]!).getRoot',
    '  let starts : List Lean.Name := [' + starts.join(', ') + ']',
    '  let deps (n : Lean.Name) : Array Lean.Name := Id.run do',
    '    let some info := env.find? n | return #[]',
    '    let mut exprs : Array Lean.Expr := #[info.type]',
    '    match info with',
    '    | .defnInfo d => exprs := exprs.push d.value',
    '    | .inductInfo i => for c in i.ctors do if let some ci := env.find? c then exprs := exprs.push ci.type',
    '    | _ => pure ()',
    '    let mut out : Array Lean.Name := #[]',
    '    for e in exprs do',
    '      for c in e.getUsedConstants do',
    '        if c != n && inProject c && !out.contains c then out := out.push c',
    '    return out',
    '  let mut edges : Array (String × Lean.Json) := #[]',
    '  let mut conclusions : Array (String × Lean.Json) := #[]',
    '  let mut seen : Lean.NameSet := {}',
    '  let mut queue : Array Lean.Name := #[]',
    '  for n in starts do',
    '    let some info := env.find? n | continue',
    '    let (assumed, concluded) := tldaUsesSplit info.type true (#[], #[])',
    '    let keep (xs : Array Lean.Name) : Array Lean.Name := xs.foldl (fun out c => if c != n && inProject c && !out.contains c then out.push c else out) #[]',
    '    edges := edges.push (n.toString, Lean.toJson ((keep assumed).map (·.toString)))',
    '    conclusions := conclusions.push (n.toString, Lean.toJson ((keep concluded).map (·.toString)))',
    '    seen := seen.insert n',
    // What it concludes is followed too, so a concluded structure's parts are known.
    '    queue := queue ++ keep assumed ++ keep concluded',
    '  let mut truncated := false',
    '  while queue.size > 0 do',
    '    let n := queue.back!',
    '    queue := queue.pop',
    '    if seen.contains n then continue',
    `    if seen.size ≥ ${limit} then truncated := true; continue`,
    '    seen := seen.insert n',
    '    let out := deps n',
    '    edges := edges.push (n.toString, Lean.toJson (out.map (·.toString)))',
    '    for d in out do queue := queue.push d',
    '  Lean.logInfo m!"tlda-uses {(Lean.Json.mkObj [("edges", Lean.Json.mkObj edges.toList), ("conclusions", Lean.Json.mkObj conclusions.toList), ("assumed", Lean.toJson true), ("truncated", Lean.toJson truncated)]).compress}"',
  ].join('\n')
}

/** The `uses` graph from the probe's reply, or null when there is none. */
export function usesFrom(messages) {
  const reply = messages.find(m => m.severity === 'information' && String(m.data || '').startsWith('tlda-uses '))
  if (!reply) return null
  try {
    const parsed = JSON.parse(String(reply.data).slice('tlda-uses '.length))
    if (!parsed || typeof parsed.edges !== 'object') return null
    return { edges: parsed.edges, ...(parsed.assumed === true ? { assumed: true, conclusions: parsed.conclusions || {} } : {}), truncated: parsed.truncated === true }
  } catch { return null }
}

const firstLine = text => String(text || '').split('\n')[0].trim()
const where = (file, message) => `${file}:${message.pos?.line}:${message.pos?.column}: error: ${firstLine(message.data)}`

/**
 * The axioms of `name` from its `#print axioms` reply, or `{ error }`. Only
 * Lean's two replies count (src/Lean/Elab/Print.lean, lean4 v4.36.0):
 * "'<name>' does not depend on any axioms" and
 * "'<name>' depends on axioms: [a, b]". Anything else -- no reply, a reply
 * about another name, an unrecognised text -- is an error, never zero axioms.
 */
export function axiomsFrom(name, message) {
  const text = String(message?.data ?? '').trim()
  if (!message || message.severity !== 'information') return { error: `${name}: no #print axioms reply` }
  const quoted = `'${name}'`
  if (text === `${quoted} does not depend on any axioms`) return { axioms: [] }
  const listed = text.startsWith(`${quoted} depends on axioms: [`) && /\[([^\]]*)\]$/.exec(text)
  if (listed) return { axioms: listed[1].split(',').map(axiom => axiom.trim()).filter(Boolean) }
  return { error: `${name}: unrecognised #print axioms reply: ${firstLine(text)}` }
}

/**
 * The record from Lean's `--json` messages for the companion plus its probe.
 * The companion's own errors fail the run; one inside a block fails that
 * endpoint; a probe that errors means the endpoint did not elaborate.
 */
export function checkRecord({ content, file, endpoints, messages, toolchain, revision = null, checkedAt = new Date().toISOString() }) {
  const lineCount = lineCountOf(content)
  const probe = probeLines(endpoints, lineCount)
  const errors = messages.filter(m => m.severity === 'error')
  const companionErrors = errors.filter(m => (m.pos?.line || 0) <= lineCount)
  const record = {
    version: 1, toolchain, file, sha256: createHash('sha256').update(content).digest('hex'),
    ...(revision ? { revision } : {}), checkedAt, ok: companionErrors.length === 0,
    ...(companionErrors.length ? { error: where(file, companionErrors[0]) } : {}),
    endpoints: endpoints.map((endpoint, index) => {
      const own = companionErrors.find(m => m.pos.line >= endpoint.startLine && m.pos.line <= endpoint.endLine)
      const at = kind => probe.find(p => p.index === index && p.kind === kind).line
      const reply = kind => messages.find(m => m.pos?.line === at(kind) && m.severity !== 'error')
      const failed = errors.find(m => m.pos?.line === at('statement') || m.pos?.line === at('axioms'))
      const statement = reply('statement')?.data
      const axiomsReply = axiomsFrom(endpoint.name, reply('axioms'))
      const axioms = axiomsReply.axioms || []
      const error = own ? where(file, own)
        : failed ? `${endpoint.name} did not elaborate: ${firstLine(failed.data)}`
          : axiomsReply.error || null
      return {
        label: endpoint.label, name: endpoint.name,
        ...(statement && !error ? { statement: statement.replace(/^\s*\S+\s*:\s*/s, '').trim() } : {}),
        axioms, sorry: axioms.includes('sorryAx'),
        ...(error ? { error } : {}),
        // The author's `-- uses:` lines, carried as written: a mapping, never
        // evidence that Lean checked anything upstream.
        ...(endpoint.mappings ? { mappings: endpoint.mappings } : {}),
      }
    }),
  }
  // What Lean says each endpoint's statement rests on, among the project's
  // own declarations; absent when the probe could not run.
  const uses = companionErrors.length ? null : usesFrom(messages)
  if (uses) record.uses = uses
  const checked = parseLeanCheckRecord(JSON.stringify(record))
  if (checked.error) throw new Error(`lean-check produced an invalid record: ${checked.error}`)
  return record
}

/** Lean's own version line, as an elan toolchain name. */
export function toolchainName(versionOutput) {
  const version = /version\s+(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(versionOutput)?.[1]
  if (!version) throw new Error(`lean --version printed no version: ${firstLine(versionOutput)}`)
  return `leanprover/lean4:v${version}`
}

const lineCountOf = content => content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length

/** The companion with its probe appended: what Lean is run on. */
export function probedSource(content, endpoints) {
  const probe = probeLines(endpoints, lineCountOf(content))
  return (content.endsWith('\n') ? content : content + '\n') + probe.map(p => p.text).join('\n') + '\n' + (endpoints.length ? usesProbe(endpoints) + '\n' : '')
}

/** Lean's `--json` output as messages. */
const messagesOf = stdout => stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))

// A companion's probe file name in a probe directory: its path, flattened.
const probeName = file => file.replace(/[\\/]/g, '__')

function report(file, record, skipped) {
  for (const endpoint of record.endpoints) {
    console.log(`${endpoint.label}  ${endpoint.name}  ${endpoint.error ? 'error: ' + endpoint.error : `axioms: [${endpoint.axioms.join(', ')}]`}`)
  }
  for (const block of skipped) {
    console.log(`${block.label}  skipped: line ${block.startLine} declares ${block.names.length} theorems (${block.names.join(', ')}); the record covers one theorem per header`)
  }
  console.log(`uses: ${record.uses ? `${Object.keys(record.uses.edges).length} declarations${record.uses.truncated ? ' (truncated)' : ''}` : 'not recorded (the companion does not import Lean, or the probe did not reply)'}`)
  console.log(`wrote ${leanCheckRecordPath(file)} (${record.toolchain}, ok: ${record.ok})`)
}

async function main(argv) {
  const valued = ['--lean', '--revision', '--emit-probe', '--from-probe', '--toolchain']
  const option = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null }
  const files = argv.filter((arg, i) => !arg.startsWith('--') && !valued.includes(argv[i - 1]))
  if (!files.length) throw new Error('usage: lean-check.mjs <companion.lean>... [--lean PATH] [--revision SHA] [--emit-probe DIR | --from-probe DIR --toolchain VERSION]')
  // Split mode, for Lean that runs elsewhere (qtm-lean): --emit-probe writes
  // each companion's probed source into DIR; Lean's --json output for it is
  // then expected at DIR/<name>.messages, and --from-probe writes the records.
  const emit = option('--emit-probe'), from = option('--from-probe')
  if (emit) {
    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      writeFileSync(join(emit, `${probeName(file)}.lean`), probedSource(content, companionEndpoints(content)))
    }
    return
  }
  if (from) {
    const toolchain = toolchainName(option('--toolchain') || '')
    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      const skipped = []
      const endpoints = companionEndpoints(content, skipped)
      const base = join(from, probeName(file))
      const probed = readFileSync(`${base}.lean`, 'utf8')
      if (probed !== probedSource(content, endpoints)) throw new Error(`${file} changed since its probe was emitted; emit and run it again`)
      const messages = messagesOf(readFileSync(`${base}.messages`, 'utf8'))
      if (!messages.length) throw new Error(`${file}: Lean printed no messages for its probe: ${firstLine(readFileSync(`${base}.stderr`, 'utf8'))}`)
      const record = checkRecord({ content, file, endpoints, messages, toolchain, revision: option('--revision') })
      writeFileSync(leanCheckRecordPath(file), JSON.stringify(record, null, 2) + '\n')
      report(file, record, skipped)
    }
    return
  }
  const lean = option('--lean') || 'lean'
  const toolchain = toolchainName((await run(lean, ['--version'])).stdout)
  for (const file of files) {
    const content = readFileSync(file, 'utf8')
    const skipped = []
    const endpoints = companionEndpoints(content, skipped)
    const dir = mkdtempSync(join(tmpdir(), 'lean-check-'))
    try {
      const probed = join(dir, basename(file))
      writeFileSync(probed, probedSource(content, endpoints))
      // Lean exits nonzero when the file has errors; its messages are the result.
      const result = await run(lean, ['--json', probed], { maxBuffer: 64 * 1024 * 1024 }).catch(error => error)
      if (typeof result.stdout !== 'string') throw result
      const messages = messagesOf(result.stdout)
      if (!messages.length && result.code) throw new Error(`lean exited ${result.code} with no messages: ${firstLine(result.stderr)}`)
      const record = checkRecord({ content, file, endpoints, messages, toolchain, revision: option('--revision') })
      writeFileSync(leanCheckRecordPath(file), JSON.stringify(record, null, 2) + '\n')
      report(file, record, skipped)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exit(1) })
}
