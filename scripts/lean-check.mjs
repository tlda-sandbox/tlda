#!/usr/bin/env node
// Write a Lean check record for a companion file: run real Lean on it and
// record, for each reading block that declares one theorem or lemma, what
// Lean reports about that endpoint. An author or agent runs this; the build
// never runs Lean. The record is evidence for the reader, never authority.
//
// A block may instead state its claim as a proposition-valued `def` and name
// the theorem that proves it on one line in the block:
//
//   -- proved by: <theorem>                  (declared in this companion)
//   -- proved by: <theorem> from <Module>    (declared in Module, which imports this companion)
//
// <theorem> is resolved as Lean resolves it in the def's namespace, so
// `TheoremsProof.theorem31` under `namespace A.B` finds `A.B.TheoremsProof.theorem31`.
// The probe verifies in Lean that the theorem, applied to the def's own
// parameters, closes `<def> <params>` with no hypothesis or instance the def
// does not state, and records `#print axioms` of the theorem. When any block
// names a module, the probe imports those modules instead of carrying the
// companion's text, so it reads the built modules: run it after `lake build`
// (qtm-lean does), through --emit-probe / --from-probe.
//
//   node scripts/lean-check.mjs checks/main/claims.lean... [--lean PATH] [--revision SHA]
//   node scripts/lean-check.mjs FILE... --emit-probe DIR      (then run Lean elsewhere)
//   node scripts/lean-check.mjs FILE... --from-probe DIR --toolchain "$(lean --version)" [--ilean BUILD_LIB_LEAN]
//   node scripts/lean-check.mjs FILE... --references-only --ilean BUILD_LIB_LEAN [--library LAKE_PACKAGES]
//
// The record lands beside the companion as `<companion>.lean-check.json`
// (shape: shared/lean-check-record.mjs). `--lean` names the Lean 4 binary
// (default: `lean` on PATH). `--revision` records the project source revision
// the companion was checked at. `--ilean` names a copy of the package's built
// `.lake/build/lib/lean`; each record then carries `references`, what Lean
// resolved every project name in the companion to (from its `.ilean`), which
// the reader links names by. `--library` names the build's `.lake/packages`;
// the record then also carries the Mathlib and Lean names the companion uses,
// each with its declaration from the library's source (`library`). The pass
// that reads the companion's notation uses (scripts/lean-notation.lean) also
// reports the type of every term Lean elaborated in it, which the reader's
// hover shows; `--terms record` keeps them in the record (`terms`), and
// `--terms DIR` as their own document in DIR, named by the companion's bytes.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { parseSymbolicBlocks, readingsInHeader } from '../shared/symbolic-reading.mjs'
import { leanBlockProvedBy, leanCheckRecordPath, leanCheckRecordText, leanLibraryReferencesFromIlean, leanReferencesFromIlean, leanTermsText, parseLeanCheckRecord, PROPOSITION_DEF } from '../shared/lean-check-record.mjs'
import { leanDeclarationCard, leanDeclarationIndex } from '../shared/lean-identifiers.mjs'
import { lakePackage } from '../shared/tex-deps.mjs'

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
 * fully qualified by the namespaces open at that line, or the one `def` it
 * declares when the block has a `-- proved by:` line (the endpoint then
 * carries `provedBy` and the def's namespace as `scope`). A block declaring
 * none or several has no endpoint and gets no status; `skipped` receives the
 * blocks the record cannot cover, with the reason.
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
    const provedBy = leanBlockProvedBy(content, block)
    const found = [], defs = []
    for (let line = block.startLine; line <= block.endLine; line++) {
      if (!/^\S/.test(lines[line - 1] || '')) continue
      const theorem = DECLARATION.exec(lines[line - 1])
      const def = PROPOSITION_DEF.exec(lines[line - 1])
      if (theorem) found.push({ line, name: theorem[1] })
      else if (def) defs.push({ line, name: def[1], def: true })
    }
    const skip = reason => skipped.push({ label: block.label, startLine: block.startLine, reason })
    if (provedBy.length) found.push(...defs)
    else if (!found.length && defs.length === 1) skip(`def ${defs[0].name} is read as source: add \`-- proved by: <theorem>\` (or \`... from <Module>\`) to check it`)
    if (found.length > 1) skipped.push({ label: block.label, startLine: block.startLine, names: found.map(f => f.name) })
    if (found.length !== 1) continue
    const { line, name, def } = found[0]
    if (provedBy.length && !def) { skip(`\`-- proved by:\` names the proof of a def, but this block declares theorem ${name}`); continue }
    if (provedBy.some(p => p.error)) { skip(provedBy.find(p => p.error).error); continue }
    if (provedBy.length > 1) { skip(`${provedBy.length} \`-- proved by:\` lines; a def is checked through one theorem`); continue }
    const scope = name.startsWith('_root_.') ? '' : namespaceAt[line - 1]
    endpoints.push({ label: block.label, startLine: block.startLine, endLine: block.endLine,
      name: (scope ? `${scope}.` : '') + name.replace(/^_root_\./, ''),
      ...(def ? { provedBy: provedBy[0], scope } : {}),
      ...(block.uses?.length ? { mappings: block.uses } : {}) })
  }
  return endpoints
}

// A Lean name as a quoted name literal: `A.b, with odd parts in «».
const nameLiteral = name => name ? `\`${name.split('.').map(part => /^[A-Za-z_][A-Za-z0-9_'!?₀-₉]*$/u.test(part) || /^«[^«»]*»$/u.test(part) ? part : `«${part}»`).join('.')}` : 'Lean.Name.anonymous'

/**
 * Whether the companion's probe imports modules rather than carrying its
 * text: when some def endpoint is proved in another module. The header is
 * those imports, and Lean's errors on it are the run's own.
 */
export function probeHeader(endpoints) {
  const modules = [...new Set(endpoints.map(endpoint => endpoint.provedBy?.module).filter(Boolean))]
  return modules.length ? [...modules.map(module => `import ${module}`), 'import Lean'] : null
}

/**
 * Verifies, in Lean, that `proof` proves the proposition-valued def `claim`:
 * in the context of the def's parameters (its instance parameters as local
 * instances), `apply proof` must close `claim params` leaving no goal, so the
 * theorem holds for every argument and needs nothing the def does not state.
 * Definitional unfolding counts, since it is still a proof of the def. On
 * success it logs `tlda-proved-by {"claim","proof","statement"}` and runs
 * `#print axioms` on the resolved theorem; otherwise it fails with the reason.
 */
const PROVED_BY_HELPER = [
  'open Lean Meta Elab Command in',
  'def tldaProvedBy (scope claim : Name) (proof : Syntax) : CommandElabM Unit := do',
  '  let proofName ← withScope (fun s => { s with currNamespace := scope }) <| liftCoreM <| realizeGlobalConstNoOverload proof',
  '  let env ← getEnv',
  '  let some claimInfo := env.find? claim | throwError "tlda-proved-by: unknown definition {claim}"',
  '  unless claimInfo matches .defnInfo _ do throwError "tlda-proved-by: {claim} is not a definition"',
  '  let some proofInfo := env.find? proofName | throwError "tlda-proved-by: unknown declaration {proofName}"',
  '  let statement ← liftTermElabM do',
  '    forallTelescope claimInfo.type fun xs body => do',
  '      unless body.isProp do throwError "tlda-proved-by: {claim} is not a proposition: its type ends in {body}"',
  '      let goal ← mkFreshExprMVar (mkAppN (mkConst claim (claimInfo.levelParams.map mkLevelParam)) xs)',
  '      let left ← try goal.mvarId!.apply (← mkConstWithFreshMVarLevels proofName)',
  '        catch e => throwError "tlda-proved-by: {proofName} does not prove {claim}: {e.toMessageData}"',
  '      let left ← left.filterM fun g => return !(← g.isAssigned)',
  '      unless left.isEmpty do',
  '        throwError "tlda-proved-by: {proofName} does not prove {claim}: it needs {left.length} hypothesis(es) {claim} does not state: {← left.mapM fun g => g.getType}"',
  '      if (← instantiateMVars goal).hasMVar then throwError "tlda-proved-by: {proofName} does not prove {claim} for every argument"',
  '    return toString (← ppExpr proofInfo.type)',
  '  logInfo m!"tlda-proved-by {(Json.mkObj [("claim", toJson claim.toString), ("proof", toJson proofName.toString), ("statement", toJson statement)]).compress}"',
  '  withScope (fun s => { s with currNamespace := .anonymous, openDecls := [] }) <| elabCommand (← `(#print axioms $(mkIdent proofName)))',
]

// The module each endpoint was read from, for an importing probe.
const modulesProbe = endpoints => '#eval show Lean.Elab.Command.CommandElabM Unit from do let env ← Lean.getEnv; '
  + `Lean.logInfo m!"tlda-modules {(Lean.Json.mkObj ([${endpoints.map(endpoint => nameLiteral(endpoint.name)).join(', ')}].map fun (n : Lean.Name) => `
  + '(n.toString, Lean.toJson ((env.getModuleIdxFor? n).map fun i => (env.header.moduleNames[i.toNat]!).toString)))).compress}"'

// Every probe line after `offset` (the companion's lines, or the import
// header's), and the commands among them that answer for an endpoint.
function probe(endpoints, offset) {
  const lines = [], commands = []
  const push = (text, entry) => {
    lines.push(text)
    if (entry) commands.push({ ...entry, line: offset + lines.length, text })
  }
  endpoints.forEach((endpoint, index) => {
    if (endpoint.provedBy) return
    push(`#check @${endpoint.name}`, { index, kind: 'statement' })
    // Keep `open Classical` from shortening Classical.choice to choice.
    // Scope the option to this line so #check keeps the author's notation.
    push(`set_option pp.fullNames true in #print axioms ${endpoint.name}`, { index, kind: 'axioms' })
  })
  if (endpoints.some(endpoint => endpoint.provedBy)) {
    for (const line of PROVED_BY_HELPER) push(line)
    endpoints.forEach((endpoint, index) => {
      if (endpoint.provedBy) push(`#eval tldaProvedBy ${nameLiteral(endpoint.scope)} ${nameLiteral(endpoint.name)} (Lean.mkIdent ${nameLiteral(endpoint.provedBy.declaration)})`, { index, kind: 'proved-by' })
    })
  }
  if (probeHeader(endpoints)) push(modulesProbe(endpoints))
  return { lines, commands }
}

/** The probe after the companion: Lean's type and axioms of each endpoint. */
export function probeLines(endpoints, companionLineCount) {
  return probe(endpoints, companionLineCount).commands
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
    // A module may expose Lean's expression utilities only to meta code.
    // Both helpers run exclusively in the #eval below.
    'open Lean in',
    'meta partial def tldaUsesSplit (e : Expr) (concl : Bool) (acc : Array Name × Array Name) : Array Name × Array Name :=',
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
    // A `-- proved by:` definition states the claim in its value; its type is
    // only `∀ params, Prop`. The value after its parameters is split too.
    'meta partial def tldaStripLam : Lean.Expr → Lean.Expr',
    '  | .lam _ _ b _ => tldaStripLam b',
    '  | .mdata _ x => tldaStripLam x',
    '  | e => e',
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
    '    let (assumed0, concluded0) := tldaUsesSplit info.type true (#[], #[])',
    '    let (assumed1, concluded) := match info with',
    '      | .defnInfo d => if info.type.getForallBody.isProp then tldaUsesSplit (tldaStripLam d.value) true (assumed0, concluded0) else (assumed0, concluded0)',
    '      | _ => (assumed0, concluded0)',
    // A Prop definition it concludes, opened once: a premise inside a
    // conclusion is still a premise of the claim (A → (B → C) assumes B).
    '    let unfoldOnce (c : Lean.Name) : Array Lean.Name := Id.run do',
    '      let some (.defnInfo d) := env.find? c | return #[]',
    '      unless inProject c && d.type.getForallBody.isProp do return #[]',
    '      return (tldaUsesSplit (tldaStripLam d.value) true (#[], #[])).1',
    '    let assumed := concluded.foldl (fun acc c => acc ++ unfoldOnce c) assumed1',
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

// The probe's one `<prefix>{json}` information reply, parsed, or null.
function replyFrom(messages, prefix) {
  const reply = messages.find(m => m.severity === 'information' && String(m.data || '').startsWith(prefix))
  if (!reply) return null
  try { return JSON.parse(String(reply.data).slice(prefix.length)) } catch { return null }
}

// Whether a module name is the companion file: its parts end the path.
function moduleIsFile(module, file) {
  const path = file.replace(/^(?:\.\/)+/, '').replace(/\.lean$/, '').split('/')
  const parts = module.split('.')
  return parts.length <= path.length && parts.every((part, i) => part === path[path.length - parts.length + i])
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
// Lean's verdict up to its first blank line, on one line: the reason without the goal display.
const firstParagraph = text => String(text || '').split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim()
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
  // An importing probe carries no companion text: its own lines are the
  // imports, and it says which module each endpoint was read from.
  const header = probeHeader(endpoints)
  const lineCount = header ? header.length : lineCountOf(content)
  const probe = probeLines(endpoints, lineCount)
  const modules = header ? replyFrom(messages, 'tlda-modules ') : null
  const errors = messages.filter(m => m.severity === 'error')
  const companionErrors = errors.filter(m => (m.pos?.line || 0) <= lineCount)
  const record = {
    version: 1, toolchain, file, sha256: createHash('sha256').update(content).digest('hex'),
    ...(revision ? { revision } : {}), checkedAt, ok: companionErrors.length === 0,
    ...(companionErrors.length ? { error: where(file, companionErrors[0]) } : {}),
    endpoints: endpoints.map((endpoint, index) => {
      // An importing probe's own errors are its imports failing: every endpoint's.
      const own = header ? companionErrors[0] || null : companionErrors.find(m => m.pos.line >= endpoint.startLine && m.pos.line <= endpoint.endLine)
      const module = header && !own ? moduleError(endpoint.name) : null
      if (endpoint.provedBy) return provedEndpoint(endpoint, index, own, module)
      const at = kind => probe.find(p => p.index === index && p.kind === kind).line
      const reply = kind => messages.find(m => m.pos?.line === at(kind) && m.severity !== 'error')
      const failed = errors.find(m => m.pos?.line === at('statement') || m.pos?.line === at('axioms'))
      const statement = reply('statement')?.data
      const axiomsReply = axiomsFrom(endpoint.name, reply('axioms'))
      const axioms = axiomsReply.axioms || []
      const error = own ? where(file, own)
        : failed ? `${endpoint.name} did not elaborate: ${firstLine(failed.data)}`
          : axiomsReply.error || module || null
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
  // An importing probe must have read each endpoint from this companion's
  // module, not from another module declaring the same name.
  function moduleError(name) {
    if (!modules) return `${name}: no tlda-modules reply from the importing probe`
    const module = modules[name]
    if (typeof module !== 'string') return `${name} is in none of the modules the probe imported`
    return moduleIsFile(module, file) ? null : `${name} was read from module ${module}, not from ${file}`
  }
  // A def endpoint: Lean's verdict that its named theorem proves it, then
  // `#print axioms` of that theorem, both answering the one #eval line.
  function provedEndpoint(endpoint, index, own, module) {
    const line = probe.find(p => p.index === index && p.kind === 'proved-by').line
    const here = messages.filter(m => m.pos?.line === line)
    const failed = here.find(m => m.severity === 'error')
    const verdict = replyFrom(here, 'tlda-proved-by ')
    const proof = verdict?.claim === endpoint.name && typeof verdict.proof === 'string' ? verdict.proof : null
    const axiomsReply = proof ? axiomsFrom(proof, here.find(m => m.severity === 'information' && String(m.data).startsWith(`'${proof}' `))) : null
    const axioms = axiomsReply?.axioms || []
    const error = own ? where(file, own)
      : failed ? `${endpoint.name} is not proved by ${endpoint.provedBy.declaration}: ${firstParagraph(failed.data)}`
        : !verdict ? `${endpoint.name}: no tlda-proved-by reply`
          : !proof ? `${endpoint.name}: the tlda-proved-by reply is about ${verdict.claim}`
            : axiomsReply.error || module || null
    return {
      label: endpoint.label, name: endpoint.name,
      ...(proof ? { provedBy: proof } : {}),
      ...(verdict?.statement && !error ? { statement: String(verdict.statement).trim() } : {}),
      axioms, sorry: axioms.includes('sorryAx'),
      ...(error ? { error } : {}),
      ...(endpoint.mappings ? { mappings: endpoint.mappings } : {}),
    }
  }
  // What Lean says each endpoint's statement rests on, among the project's
  // own declarations; absent when the probe could not run.
  const uses = companionErrors.length ? null : usesFrom(messages)
  if (uses) record.uses = uses
  const checked = parseLeanCheckRecord(JSON.stringify(record))
  if (checked.error) throw new Error(`lean-check produced an invalid record: ${checked.error}`)
  return record
}

/**
 * The `.ilean` Lake wrote for a companion's module, under `dir` (a copy of
 * the package's `.lake/build/lib/lean`): the module is the companion's path
 * below one of its package's source directories. Null when none is there.
 */
export function companionIlean(file, dir) {
  const rel = file.replace(/\\/g, '/').replace(/^\.\//, '')
  const pkg = lakePackage(rel, { exists: existsSync, read: path => { try { return readFileSync(path, 'utf8') } catch { return null } } })
  for (const srcDir of pkg?.srcDirs || ['.']) {
    const below = srcDir === '.' ? rel : rel.startsWith(`${srcDir}/`) ? rel.slice(srcDir.length + 1) : null
    if (!below?.endsWith('.lean')) continue
    const path = join(dir, `${below.slice(0, -'.lean'.length)}.ilean`)
    if (!existsSync(path)) continue
    const ilean = JSON.parse(readFileSync(path, 'utf8'))
    if (ilean.module !== below.slice(0, -'.lean'.length).split('/').join('.')) continue
    return ilean
  }
  return null
}

/**
 * The library names a companion uses (Mathlib's and Lean's), each with the
 * declaration a reader opens for it, read from the library's own source as
 * go-to-definition reads it: `dir` is the build's `.lake/packages`, whose
 * packages each hold their sources and their `.lake/build/lib/lean`, and
 * may add, after a `:`, the toolchain's `src` (Lean's own `Init`). A name
 * whose source is not there (Lean's core, a build without sources) has no
 * card and stays text.
 */
const libraryModules = new Map()
function libraryModule(dir, module) {
  if (libraryModules.has(`${dir}\0${module}`)) return libraryModules.get(`${dir}\0${module}`)
  let found = null
  const rel = `${module.split('.').join('/')}.lean`
  const packages = String(dir).split(':').filter(Boolean).flatMap(root => existsSync(root) ? readdirSync(root).map(pkg => [root, pkg]) : [])
  for (const [root, pkg] of packages) {
    const source = join(root, pkg, rel)
    if (!existsSync(source)) continue
    const iLean = join(root, pkg, '.lake', 'build', 'lib', 'lean', `${module.split('.').join('/')}.ilean`)
    let defined = new Map()
    try {
      for (const [key, value] of Object.entries(JSON.parse(readFileSync(iLean, 'utf8')).references || {})) {
        const name = JSON.parse(key)?.c?.n
        if (name && Array.isArray(value?.definition)) defined.set(name, value.definition[0] + 1)
      }
    } catch { defined = new Map() }
    const path = `${pkg}/${rel}`
    found = { path, defined, index: leanDeclarationIndex([{ file: path, content: readFileSync(source, 'utf8') }]) }
    break
  }
  libraryModules.set(`${dir}\0${module}`, found)
  return found
}

export function libraryReading(ilean, dir) {
  const libraryReferences = leanLibraryReferencesFromIlean(ilean)
  const library = {}
  libraryReferences.names.forEach((name, i) => {
    const mod = libraryModule(dir, libraryReferences.modules[i])
    if (!mod) return
    // The declaration Lean says defines it, else the one the source reading names so.
    const line = mod.defined.get(name)
    const decl = [...mod.index.declarations.values()].find(d => line ? d.line === line : d.qualified === name)
      || mod.index.declarations.get(name)
    const card = decl && leanDeclarationCard(mod.index, decl.qualified)
    if (!card?.signature) return
    library[name] = { module: libraryReferences.modules[i], path: card.path, line: card.line, keyword: card.keyword, signature: card.signature, doc: card.doc ?? null }
  })
  return { libraryReferences, library }
}

/** The record with what Lean resolved each name in the companion to, when
 *  `--ilean` gives the build's reference files. */
function withReferences(record, file, ileanDir, libraryDir = null) {
  if (!ileanDir) return record
  const ilean = companionIlean(file, ileanDir)
  if (!ilean) throw new Error(`${file}: no .ilean for its module under ${ileanDir}; run it after \`lake build\` with the build's lib/lean directory`)
  const withRefs = { ...record, references: leanReferencesFromIlean(ilean), ...(libraryDir ? libraryReading(ilean, libraryDir) : {}) }
  const checked = parseLeanCheckRecord(JSON.stringify(withRefs))
  if (checked.error) throw new Error(`lean-check produced an invalid record: ${checked.error}`)
  return withRefs
}

const notationRunner = new URL('./lean-notation.lean', import.meta.url)
const notationPrefix = 'tlda-notations '
const aliasPrefix = 'tlda-alias-bodies '
const termsPrefix = 'tlda-terms '
const notationSource = file => `source-${probeName(file)}`

function notationModule(file) {
  const rel = relative(process.cwd(), resolve(file)).replace(/\\/g, '/')
  if (rel.startsWith('../')) return basename(file, '.lean')
  const pkg = lakePackage(rel, { exists: existsSync, read: path => { try { return readFileSync(path, 'utf8') } catch { return null } } })
  const source = pkg?.srcDirs.find(dir => dir !== '.' && rel.startsWith(`${dir}/`))
  return (source ? rel.slice(source.length + 1) : rel).replace(/\.lean$/, '').split('/').filter(Boolean).join('.')
}

function notationProbe(file) {
  return `import Lean
open Lean Elab Command in
run_cmd do
  let probe : System.FilePath := (← read).fileName
  let dir := probe.parent.getD "." / "notation"
  let lean ← IO.appPath
  let result ← liftIO <| IO.Process.output {
    cmd := lean.toString
    args := #["--run", (dir / "Probe.lean").toString, (dir / ${JSON.stringify(notationSource(file))}).toString, ${JSON.stringify(notationModule(file))}]
  }
  if result.exitCode != 0 then
    throwError (result.stdout ++ result.stderr)
  for line in result.stdout.splitOn "\\n" do
    if line.startsWith ${JSON.stringify(notationPrefix)} || line.startsWith ${JSON.stringify(aliasPrefix)} || line.startsWith ${JSON.stringify(termsPrefix)} then
      logInfo line
`
}

function readNotationProbe(dir, file, content) {
  const base = join(dir, `${probeName(file)}.notation`)
  if (!existsSync(`${base}.lean`)) return null
  if (readFileSync(join(dir, 'notation', notationSource(file)), 'utf8') !== content) {
    throw new Error(`${file} changed since its notation probe was emitted; emit and run it again`)
  }
  return messagesOf(readFileSync(`${base}.messages`, 'utf8'))
}

function withNotations(record, file, notations, detail, aliasBodies) {
  if (!Array.isArray(notations)) {
    console.warn(`${file}: Lean notation uses were not recorded: ${detail || 'the probe did not reply'}`)
    return record
  }
  const unique = new Map()
  for (const use of notations) {
    const key = `${use.line}:${use.start}:${use.end}`
    if (!unique.has(key)) unique.set(key, use)
    else if (JSON.stringify(unique.get(key)) !== JSON.stringify(use)) unique.set(key, null)
  }
  const result = { ...record, notations: [...unique.values()].filter(Boolean).sort((a, b) => a.line - b.line || a.start - b.start),
    ...(aliasBodies !== null && aliasBodies !== undefined ? { aliasBodies } : {}) }
  const checked = parseLeanCheckRecord(JSON.stringify(result))
  if (checked.error) throw new Error(`lean-check produced an invalid record: ${checked.error}`)
  return result
}

/**
 * The type of every term Lean elaborated in the companion (the notation
 * pass's `tlda-terms` reply), kept where `--terms` says: `record` puts them
 * in the check record; a directory gets them as their own document, named by
 * the bytes Lean read (`<sha256>.lean-terms.json`). Without `--terms` they
 * are not kept. Returns the record to write.
 */
function withTerms(record, file, terms, where) {
  if (!where) return record
  if (!Array.isArray(terms?.texts) || !Array.isArray(terms?.at)) {
    console.warn(`${file}: Lean term types were not recorded: the notation pass sent no ${termsPrefix.trim()} reply`)
    return record
  }
  // Each term's place, outermost first where they start together.
  const placed = { texts: terms.texts, at: [...terms.at].sort((a, b) => a[0] - b[0] || a[1] - b[1] || b[2] - a[2] || b[3] - a[3]) }
  const result = { ...record, terms: placed }
  const checked = parseLeanCheckRecord(JSON.stringify(result))
  if (checked.error) throw new Error(`lean-check produced invalid terms for ${file}: ${checked.error}`)
  if (where === 'record') return result
  mkdirSync(where, { recursive: true })
  const path = join(where, `${record.sha256}.lean-terms.json`)
  writeFileSync(path, leanTermsText({ file, sha256: record.sha256, toolchain: record.toolchain, terms: placed }))
  console.log(`terms: ${placed.at.length} elaborated terms, ${placed.texts.length} distinct types, written to ${path}`)
  return record
}

/** Lean's own version line, as an elan toolchain name. */
export function toolchainName(versionOutput) {
  const version = /version\s+(\d+\.\d+\.\d+(?:-[\w.]+)?)/.exec(versionOutput)?.[1]
  if (!version) throw new Error(`lean --version printed no version: ${firstLine(versionOutput)}`)
  return `leanprover/lean4:v${version}`
}

const lineCountOf = content => content.endsWith('\n') ? content.split('\n').length - 1 : content.split('\n').length

/**
 * What Lean is run on: the companion with its probe appended, or, when a def
 * is proved in another module, the probe alone after importing those modules.
 */
export function probedSource(content, endpoints) {
  const header = probeHeader(endpoints)
  const { lines } = probe(endpoints, header ? header.length : lineCountOf(content))
  const head = header ? header.join('\n') + '\n' : content.endsWith('\n') ? content : content + '\n'
  return head + lines.join('\n') + '\n' + (endpoints.length ? usesProbe(endpoints) + '\n' : '')
}

/** Lean's `--json` output as messages. */
const messagesOf = stdout => stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))

// A companion's probe file name in a probe directory: its path, flattened.
const probeName = file => file.replace(/[\\/]/g, '__')

function report(file, record, skipped) {
  for (const endpoint of record.endpoints) {
    console.log(`${endpoint.label}  ${endpoint.name}${endpoint.provedBy ? ` (proved by ${endpoint.provedBy})` : ''}  ${endpoint.error ? 'error: ' + endpoint.error : `axioms: [${endpoint.axioms.join(', ')}]`}`)
  }
  for (const block of skipped) {
    console.log(block.reason ? `${block.label}  skipped: line ${block.startLine}: ${block.reason}`
      : `${block.label}  skipped: line ${block.startLine} declares ${block.names.length} theorems (${block.names.join(', ')}); the record covers one theorem per header`)
  }
  if (record.references) console.log(`references: ${record.references.at.length} uses of ${record.references.names.length} project names`)
  if (record.notations) console.log(`notations: ${record.notations.length} elaborated uses`)
  if (record.library) console.log(`library: ${Object.keys(record.library).length} of ${record.libraryReferences.names.length} Mathlib and Lean names have a declaration to open`)
  if (record.aliasBodies) console.log(`alias bodies: ${Object.keys(record.aliasBodies).length} unfolded declarations`)
  if (record.terms) console.log(`terms: ${record.terms.at.length} elaborated terms, ${record.terms.texts.length} distinct types, in the record`)
  console.log(`uses: ${record.uses ? `${Object.keys(record.uses.edges).length} declarations${record.uses.truncated ? ' (truncated)' : ''}` : 'not recorded (the companion does not import Lean, or the probe did not reply)'}`)
  console.log(`wrote ${leanCheckRecordPath(file)} (${record.toolchain}, ok: ${record.ok})`)
}

async function main(argv) {
  const valued = ['--lean', '--revision', '--emit-probe', '--from-probe', '--toolchain', '--ilean', '--library', '--terms']
  const option = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null }
  const files = argv.filter((arg, i) => !arg.startsWith('--') && !valued.includes(argv[i - 1]))
  if (!files.length) throw new Error('usage: lean-check.mjs <companion.lean>... [--lean PATH] [--revision SHA] [--emit-probe DIR | --from-probe DIR --toolchain VERSION] [--ilean BUILD_LIB_LEAN [--library LAKE_PACKAGES]] [--terms record|DIR]')
  // References only: a record that checked these exact bytes keeps its
  // verdicts; what Lean resolved each name to (and, with --library, the
  // library declarations) is read again from the build's `.ilean`.
  if (argv.includes('--references-only')) {
    if (!option('--ilean')) throw new Error('--references-only needs --ilean BUILD_LIB_LEAN')
    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      const parsed = existsSync(leanCheckRecordPath(file)) ? parseLeanCheckRecord(readFileSync(leanCheckRecordPath(file), 'utf8')) : null
      if (!parsed?.record) throw new Error(`${file}: no readable record to refresh${parsed?.error ? ` (${parsed.error})` : ''}`)
      if (parsed.record.sha256 !== createHash('sha256').update(content).digest('hex')) {
        console.error(`${file}: skipped: its record checked other bytes than the file holds now; check it again instead`)
        continue
      }
      const { references: recorded, libraryReferences: _oldLib, library: _oldCards, ...kept } = parsed.record
      const record = withReferences(kept, file, option('--ilean'), option('--library'))
      // A build that did not compile these bytes places names on other lines:
      // where the record already has Lean's reading, the build must agree.
      if (recorded && JSON.stringify(recorded) !== JSON.stringify(record.references)) {
        console.error(`${file}: skipped: the .ilean under ${option('--ilean')} places this file's project names differently from its record (${record.references.at.length} uses against ${recorded.at.length}), so it is not the build of these bytes; rebuild and check it again`)
        continue
      }
      // In the record's own key order, so the file changes only where its reading did.
      const { references, libraryReferences, library } = record
      const refreshed = { ...parsed.record, references, ...(libraryReferences ? { libraryReferences, library } : {}) }
      writeFileSync(leanCheckRecordPath(file), leanCheckRecordText(refreshed))
      report(file, refreshed, [])
    }
    return
  }
  // Split mode, for Lean that runs elsewhere (qtm-lean): --emit-probe writes
  // each companion's probed source into DIR; Lean's --json output for it is
  // then expected at DIR/<name>.messages, and --from-probe writes the records.
  const emit = option('--emit-probe'), from = option('--from-probe')
  if (emit) {
    mkdirSync(join(emit, 'notation'), { recursive: true })
    writeFileSync(join(emit, 'notation', 'Probe.lean'), readFileSync(notationRunner))
    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      const endpoints = companionEndpoints(content)
      // A file with no claim to check is recorded for its references alone
      // (--from-probe --ilean); Lean need not run on it again.
      if (endpoints.length) writeFileSync(join(emit, `${probeName(file)}.lean`), probedSource(content, endpoints))
      writeFileSync(join(emit, 'notation', notationSource(file)), content)
      writeFileSync(join(emit, `${probeName(file)}.notation.lean`), notationProbe(file))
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
      const notationMessages = readNotationProbe(from, file, content)
      const notations = notationMessages && replyFrom(notationMessages, notationPrefix)
      const aliasBodies = notationMessages && replyFrom(notationMessages, aliasPrefix)
      const terms = notationMessages && replyFrom(notationMessages, termsPrefix)
      const addNotations = record => notationMessages ? withTerms(withNotations(record, file, notations, notations ? null :
        firstLine(notationMessages.find(message => message.severity === 'error')?.data
          || (existsSync(`${base}.notation.stderr`) && readFileSync(`${base}.notation.stderr`, 'utf8'))), aliasBodies), file, terms, option('--terms')) : record
      if (!endpoints.length && (option('--ilean') || notations)) {
        // No claim, so no probe: what Lean resolved its names to, from the
        // build that compiled these bytes.
        const record = addNotations(withReferences({ version: 1, toolchain, file, sha256: createHash('sha256').update(content).digest('hex'),
          ...(option('--revision') ? { revision: option('--revision') } : {}), checkedAt: new Date().toISOString(), ok: true, endpoints: [] }, file, option('--ilean'), option('--library')))
        writeFileSync(leanCheckRecordPath(file), leanCheckRecordText(record))
        report(file, record, skipped)
        continue
      }
      const probed = readFileSync(`${base}.lean`, 'utf8')
      if (probed !== probedSource(content, endpoints)) throw new Error(`${file} changed since its probe was emitted; emit and run it again`)
      const messages = messagesOf(readFileSync(`${base}.messages`, 'utf8'))
      if (!messages.length && !endpoints.length) throw new Error(`${file}: nothing to check: no reading block declares one theorem or lemma, or one def with a \`-- proved by:\` line${skipped.length ? `; ${skipped.map(block => `${block.label} (line ${block.startLine}): ${block.reason || `declares ${block.names.join(', ')}`}`).join('; ')}` : ''}`)
      if (!messages.length) throw new Error(`${file}: Lean printed no messages for its probe: ${firstLine(readFileSync(`${base}.stderr`, 'utf8'))}`)
      const record = addNotations(withReferences(checkRecord({ content, file, endpoints, messages, toolchain, revision: option('--revision') }), file, option('--ilean'), option('--library')))
      writeFileSync(leanCheckRecordPath(file), leanCheckRecordText(record))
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
    const header = probeHeader(endpoints)
    if (header) throw new Error(`${file}: a def here is proved in ${header.slice(0, -1).map(line => line.slice('import '.length)).join(', ')}; its probe imports the built modules, so run it with --emit-probe after \`lake build\` and record it with --from-probe (qtm-lean does all three)`)
    const dir = mkdtempSync(join(tmpdir(), 'lean-check-'))
    try {
      const probed = join(dir, basename(file))
      writeFileSync(probed, probedSource(content, endpoints))
      // Lean exits nonzero when the file has errors; its messages are the result.
      const result = await run(lean, ['--json', probed], { maxBuffer: 64 * 1024 * 1024 }).catch(error => error)
      if (typeof result.stdout !== 'string') throw result
      const messages = messagesOf(result.stdout)
      if (!messages.length && result.code) throw new Error(`lean exited ${result.code} with no messages: ${firstLine(result.stderr)}`)
      let record = withReferences(checkRecord({ content, file, endpoints, messages, toolchain, revision: option('--revision') }), file, option('--ilean'), option('--library'))
      if (record.ok) {
        const source = join(dir, notationSource(file))
        writeFileSync(source, content)
        const notation = await run(lean, ['--run', fileURLToPath(notationRunner), source, notationModule(file)], { maxBuffer: 64 * 1024 * 1024 }).catch(error => error)
        const replies = notation instanceof Error ? [] : notation.stdout.split('\n').map(data => ({ severity: 'information', data }))
        const reply = replyFrom(replies, notationPrefix)
        const detail = reply ? null : firstLine(notation.stderr || notation.stdout || notation.message)
        record = withTerms(withNotations(record, file, reply, detail, replyFrom(replies, aliasPrefix)), file, replyFrom(replies, termsPrefix), option('--terms'))
      }
      writeFileSync(leanCheckRecordPath(file), leanCheckRecordText(record))
      report(file, record, skipped)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

// Also when reached through a link: `/tmp` is one on a Mac, and doing nothing would look like success.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exit(1) })
}
