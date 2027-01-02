// The producer's pure parts. Lean's `--json` messages here are in the shape
// Lean 4 prints them (severity, pos {line, column}, data); the real-run
// evidence for the synthetic paper is recorded separately.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkRecord, companionEndpoints, probeHeader, probedSource, probeLines, toolchainName, usesFrom, usesProbe } from './lean-check.mjs'
import { leanCheckStatus } from '../shared/lean-check-record.mjs'

const companion = [
  'axiom borrowed_lemma (n : Nat) : n + 0 = n', // 1
  'namespace Claims',                             // 2
  '-- ---- \\ref{thm:exact} ----',                // 3
  '-- > Adding zero preserves the value.',        // 4
  'theorem exact (n : Nat) : n + 0 = n := borrowed_lemma n', // 5
  '',                                              // 6
  '-- ---- \\ref{thm:partial} ----',              // 7
  '-- > Zero added on the left preserves the value.', // 8
  '-- theorem not_this : True := trivial',         // 9
  'theorem partial_claim (n : Nat) : 0 + n = n := by sorry', // 10
  '',                                              // 11
  '-- ---- \\ref{thm:none} ----',                 // 12
  'def helper := 1',                               // 13
  'end Claims',                                    // 14
  '',
].join('\n')

test('each block\'s single theorem is its endpoint, qualified by its namespace; comments do not count', () => {
  const endpoints = companionEndpoints(companion)
  assert.deepEqual(endpoints.map(e => [e.label, e.name]), [['thm:exact', 'Claims.exact'], ['thm:partial', 'Claims.partial_claim']])
})

const info = (line, data) => ({ severity: 'information', pos: { line, column: 0 }, data })
const err = (line, column, data) => ({ severity: 'error', pos: { line, column }, data })

function run(messages, content = companion) {
  const endpoints = companionEndpoints(content)
  const probe = probeLines(endpoints, 14)
  const at = (label, kind) => probe.find(p => endpoints[p.index].label === label && p.kind === kind).line
  return { at, record: m => checkRecord({ content, file: 'checks/main/claims.lean', endpoints, messages: m(at), toolchain: 'leanprover/lean4:v4.36.0', revision: 'c'.repeat(40), checkedAt: 'T' }) }
}

test('Lean\'s printed type is the statement, and #print axioms the axioms', () => {
  const { record } = run()
  const result = record(at => [
    { severity: 'warning', pos: { line: 10, column: 8 }, data: "declaration uses 'sorry'" },
    info(at('thm:exact', 'statement'), 'Claims.exact : ∀ (n : Nat), n + 0 = n'),
    info(at('thm:exact', 'axioms'), "'Claims.exact' depends on axioms: [borrowed_lemma]"),
    info(at('thm:partial', 'statement'), 'Claims.partial_claim : ∀ (n : Nat), 0 + n = n'),
    info(at('thm:partial', 'axioms'), "'Claims.partial_claim' depends on axioms: [sorryAx]"),
  ])
  assert.equal(result.ok, true)
  assert.equal(result.sha256, createHash('sha256').update(companion).digest('hex'))
  const [exact, partial] = result.endpoints
  assert.deepEqual(exact, { label: 'thm:exact', name: 'Claims.exact', statement: '∀ (n : Nat), n + 0 = n', axioms: ['borrowed_lemma'], sorry: false })
  assert.equal(partial.sorry, true)
  const status = label => leanCheckStatus({ record: result, label, currentSha256: result.sha256 }).status
  assert.equal(status('thm:exact'), 'checked')
  assert.equal(status('thm:partial'), 'partial')
})

test('an error inside a block fails that endpoint and the run, with its first line and position', () => {
  const { record } = run()
  const result = record(at => [
    err(5, 40, 'type mismatch\n  borrowed_lemma n\nhas type ...'),
    err(at('thm:exact', 'statement'), 0, "unknown constant 'Claims.exact'"),
    info(at('thm:partial', 'statement'), 'Claims.partial_claim : ∀ (n : Nat), 0 + n = n'),
    info(at('thm:partial', 'axioms'), "'Claims.partial_claim' depends on axioms: [sorryAx]"),
  ])
  assert.equal(result.ok, false)
  assert.equal(result.error, 'checks/main/claims.lean:5:40: error: type mismatch')
  assert.equal(result.endpoints[0].error, 'checks/main/claims.lean:5:40: error: type mismatch')
  assert.equal(result.endpoints[0].statement, undefined)
  assert.equal(leanCheckStatus({ record: result, label: 'thm:exact', currentSha256: result.sha256 }).status, 'check-failed')
  assert.equal(leanCheckStatus({ record: result, label: 'thm:partial', currentSha256: result.sha256 }).status, 'check-failed', 'a failed run is never partial')
})

test('a proof with no axioms says so', () => {
  const { record } = run()
  const result = record(at => [
    info(at('thm:exact', 'statement'), 'Claims.exact : ∀ (n : Nat), n + 0 = n'),
    info(at('thm:exact', 'axioms'), "'Claims.exact' does not depend on any axioms"),
    info(at('thm:partial', 'statement'), 'Claims.partial_claim : ∀ (n : Nat), 0 + n = n'),
    info(at('thm:partial', 'axioms'), "'Claims.partial_claim' does not depend on any axioms"),
  ])
  assert.deepEqual(result.endpoints[1].axioms, [])
  assert.equal(leanCheckStatus({ record: result, label: 'thm:partial', currentSha256: result.sha256 }).status, 'checked')
})

test('the toolchain is named from lean --version', () => {
  assert.equal(toolchainName('Lean (version 4.36.0, x86_64-unknown-linux-gnu, commit abc, Release)'), 'leanprover/lean4:v4.36.0')
  assert.throws(() => toolchainName('nothing'), /no version/)
})

// #print axioms replies, in the two forms Lean prints (src/Lean/Elab/Print.lean
// at lean4 v4.36.0). A missing or unrecognised reply is never zero axioms.
function exactOnly(axiomsMessage) {
  const content = 'axiom borrowed_lemma (n : Nat) : n + 0 = n\n-- ---- \\ref{thm:exact} ----\ntheorem exact (n : Nat) : n + 0 = n := borrowed_lemma n\n'
  const endpoints = companionEndpoints(content)
  const [statement, axioms] = probeLines(endpoints, 3)
  const messages = [info(statement.line, 'exact : ∀ (n : Nat), n + 0 = n'), ...(axiomsMessage ? [axiomsMessage(axioms.line)] : [])]
  const result = checkRecord({ content, file: 'claims.lean', endpoints, messages, toolchain: 'leanprover/lean4:v4.36.0', checkedAt: 'T' })
  return { result, status: leanCheckStatus({ record: result, label: 'thm:exact', currentSha256: result.sha256 }) }
}

test('a zero-axiom reply is checked with nothing assumed', () => {
  const { status } = exactOnly(line => info(line, "'exact' does not depend on any axioms"))
  assert.equal(status.status, 'checked')
  assert.deepEqual(status.assumes, [])
})

test('a reply listing borrowed_lemma is checked, assuming borrowed_lemma', () => {
  const { status } = exactOnly(line => info(line, "'exact' depends on axioms: [borrowed_lemma, propext]"))
  assert.equal(status.status, 'checked')
  assert.deepEqual(status.assumes, ['borrowed_lemma'])
})

test('a missing, unmatched or unrecognised axioms reply is check failed with the reason', () => {
  const missing = exactOnly(null)
  assert.equal(missing.status.status, 'check-failed')
  assert.match(missing.status.error, /exact: no #print axioms reply/)
  const other = exactOnly(line => info(line, "'other' does not depend on any axioms"))
  assert.equal(other.status.status, 'check-failed')
  assert.match(other.status.error, /unrecognised #print axioms reply/)
  const garbled = exactOnly(line => info(line, "'exact' depends on axioms"))
  assert.equal(garbled.status.status, 'check-failed')
})

test('a block declaring two theorems is named as skipped, not silently dropped', () => {
  const skipped = []
  const endpoints = companionEndpoints([String.raw`-- ---- \ref{thm:pair} ----`, 'theorem a : True := trivial', 'theorem b : True := trivial', ''].join('\n'), skipped)
  assert.deepEqual(endpoints, [])
  assert.deepEqual(skipped, [{ label: 'thm:pair', startLine: 1, names: ['a', 'b'] }])
})

test('the uses reply is read only from its own information message', () => {
  const edges = { 'Demo.main': ['Demo.Hyp'], 'Demo.Hyp': [] }
  assert.deepEqual(usesFrom([{ severity: 'information', data: `tlda-uses ${JSON.stringify({ edges, truncated: false })}` }]), { edges, truncated: false })
  assert.equal(usesFrom([{ severity: 'error', data: `tlda-uses ${JSON.stringify({ edges })}` }]), null)
  assert.equal(usesFrom([{ severity: 'information', data: 'tlda-uses not json' }]), null)
  assert.equal(usesFrom([]), null)
  const conclusions = { 'Demo.main': ['Demo.Result'] }
  assert.deepEqual(usesFrom([{ severity: 'information', data: `tlda-uses ${JSON.stringify({ edges, conclusions, assumed: true, truncated: false })}` }]), { edges, assumed: true, conclusions, truncated: false })
  // The probe splits each endpoint's statement into what it assumes and what it concludes.
  const probe = usesProbe([{ name: 'Demo.main' }])
  assert.match(probe, /^meta partial def tldaUsesSplit[^]*\("assumed", Lean\.toJson true\)/m)
  assert.match(usesProbe([{ name: 'Demo.main' }, { name: 'Demo.«odd name»' }]), /let starts : List Lean\.Name := \[`Demo\.main, `Demo\.«odd name»\]/)
  // A `-- proved by:` definition's statement is its value, split after its
  // parameters; a Prop definition it concludes is opened once. Lean checked
  // this against a real paper on 2026-12-10: the probe's splits gave the
  // corollaries' bundles and the definitions' nested premises.
  assert.match(probe, /^meta partial def tldaStripLam/m)
  assert.match(probe, /\.defnInfo d => if info\.type\.getForallBody\.isProp then tldaUsesSplit \(tldaStripLam d\.value\) true/)
  assert.match(probe, /let assumed := concluded\.foldl \(fun acc c => acc \+\+ unfoldOnce c\) assumed1/)
})

// A def stating the claim, proved by a named theorem. The reply texts are the
// ones Lean v4.36.0 printed for the probe's helper on a real run.
const defCompanion = [
  'import Lean',                                      // 1
  'namespace Paper',                                  // 2
  '-- ---- \\ref{thm:main} ----',                     // 3
  '-- > Adding zero preserves the value.',            // 4
  '-- proved by: Proofs.main',                        // 5
  'def Main (n : Nat) : Prop := n + 0 = n',           // 6
  '/-! Proofs -/',                                    // 7
  'theorem Proofs.main (n : Nat) : Main n := rfl',    // 8
  'end Paper',                                        // 9
  '',
].join('\n')

test('a def with a proved-by line is an endpoint, with its proof and namespace; without one it is skipped with the reason', () => {
  const skipped = []
  assert.deepEqual(companionEndpoints(defCompanion, skipped), [{ label: 'thm:main', startLine: 3, endLine: 6, name: 'Paper.Main', provedBy: { declaration: 'Proofs.main' }, scope: 'Paper' }])
  assert.deepEqual(skipped, [])
  const bare = defCompanion.replace('-- proved by: Proofs.main\n', '')
  assert.deepEqual(companionEndpoints(bare, skipped), [])
  assert.match(skipped[0].reason, /def Main is read as source: add `-- proved by: <theorem>`/)
  const elsewhere = companionEndpoints(defCompanion.replace('Proofs.main\n', 'TheoremsProof.theorem31 from TheoremsProof\n'))
  assert.deepEqual(elsewhere[0].provedBy, { declaration: 'TheoremsProof.theorem31', module: 'TheoremsProof' })
})

test('a proved-by line on a theorem, a malformed one, or two of them is skipped, never an endpoint', () => {
  const reasons = content => { const skipped = []; assert.deepEqual(companionEndpoints(content, skipped), []); return skipped.map(s => s.reason).join() }
  assert.match(reasons('-- ---- \\ref{thm:t} ----\n-- proved by: other\ntheorem t : True := trivial\n'), /names the proof of a def, but this block declares theorem t/)
  assert.match(reasons('-- ---- \\ref{thm:m} ----\n-- proved by: a b c\ndef M : Prop := True\n'), /is not `-- proved by: <declaration>`/)
  assert.match(reasons('-- ---- \\ref{thm:m} ----\n-- proved by: a\n-- proved by: b\ndef M : Prop := True\n'), /2 `-- proved by:` lines/)
})

test('the probe verifies the def in Lean and only emits the helper for proved-by endpoints', () => {
  const endpoints = companionEndpoints(defCompanion)
  const source = probedSource(defCompanion, endpoints)
  assert.ok(source.startsWith(defCompanion), 'a same-file proof keeps the companion text')
  assert.match(source, /def tldaProvedBy \(scope claim : Name\) \(proof : Syntax\)/)
  assert.match(source, /goal\.mvarId!\.apply/)
  assert.match(source, /elabCommand \(← `\(#print axioms \$\(mkIdent proofName\)\)\)/)
  const [eval_] = probeLines(endpoints, 9)
  assert.equal(eval_.kind, 'proved-by')
  assert.equal(eval_.text, '#eval tldaProvedBy `Paper `Paper.Main (Lean.mkIdent `Proofs.main)')
  assert.equal(source.split('\n')[eval_.line - 1], eval_.text, 'the command stands on the line the record reads')
  assert.equal(probeHeader(endpoints), null)
  const theorems = probedSource(companion, companionEndpoints(companion))
  assert.doesNotMatch(theorems, /tldaProvedBy|tlda-modules/)
})

test('under open Classical each theorem keeps its own fully qualified axiom names', () => {
  const content = String.raw`import Lean
open Classical
axiom Paper.choice : True
-- ---- \ref{thm:classical} ----
theorem Paper.excluded (p : Prop) : p ∨ ¬ p := Classical.em p
-- ---- \ref{thm:local} ----
theorem Paper.localProof : True := Paper.choice
`
  const endpoints = companionEndpoints(content)
  const lines = probedSource(content, endpoints).split('\n')
  // Locate Lean's replies by the emitted commands, independently of probeLines.
  const reply = (command, data) => {
    const line = lines.indexOf(command) + 1
    assert.ok(line, command)
    return { severity: 'information', pos: { line, column: command.indexOf('#') }, data }
  }
  const messages = [
    reply('#check @Paper.excluded', 'Paper.excluded : ∀ (p : Prop), p ∨ ¬p'),
    reply('#check @Paper.localProof', 'Paper.localProof : True'),
    reply('set_option pp.fullNames true in #print axioms Paper.localProof', "'Paper.localProof' depends on axioms: [Paper.choice]"),
    reply('set_option pp.fullNames true in #print axioms Paper.excluded', "'Paper.excluded' depends on axioms: [propext, Classical.choice, Quot.sound]"),
  ]
  const record = checkRecord({ content, file: 'Claims.lean', endpoints, messages, toolchain: 'leanprover/lean4:v4.36.0' })
  const status = label => leanCheckStatus({ record, label, currentSha256: record.sha256 })
  assert.deepEqual(record.endpoints[0].axioms, ['propext', 'Classical.choice', 'Quot.sound'])
  assert.equal(status('thm:classical').status, 'checked')
  assert.deepEqual(status('thm:classical').assumes, [])
  assert.deepEqual(status('thm:local').assumes, ['Paper.choice'])
})

test('a proof in another module makes the probe import it instead of carrying the companion', () => {
  const content = defCompanion.replace('Proofs.main\n', 'TheoremsProof.theorem31 from TheoremsProof\n')
  const endpoints = companionEndpoints(content)
  assert.deepEqual(probeHeader(endpoints), ['import TheoremsProof', 'import Lean'])
  const source = probedSource(content, endpoints)
  assert.ok(source.startsWith('import TheoremsProof\nimport Lean\nopen Lean Meta Elab Command in\n'))
  assert.ok(!source.includes('def Main'), 'the companion is read from its built module')
  assert.match(source, /tlda-modules .*\[`Paper\.Main\]/)
  const [eval_] = probeLines(endpoints, 2)
  assert.equal(source.split('\n')[eval_.line - 1], '#eval tldaProvedBy `Paper `Paper.Main (Lean.mkIdent `TheoremsProof.theorem31)')
})

function defRun(reply, content = defCompanion, file = 'checks/Paper.lean') {
  const endpoints = companionEndpoints(content)
  const header = probeHeader(endpoints)
  const [eval_] = probeLines(endpoints, header ? header.length : 9)
  const result = checkRecord({ content, file, endpoints, messages: reply(eval_.line), toolchain: 'leanprover/lean4:v4.36.0', checkedAt: 'T' })
  return { result, status: leanCheckStatus({ record: result, label: 'thm:main', currentSha256: result.sha256 }) }
}
const verdict = (line, proof = 'Paper.Proofs.main', claim = 'Paper.Main') => info(line, `tlda-proved-by ${JSON.stringify({ claim, proof, statement: '∀ (n : Nat), Paper.Main n' })}`)

test('Lean\'s verdict and the theorem\'s axioms make the def checked, naming its proof', () => {
  const { result, status } = defRun(line => [verdict(line), info(line, "'Paper.Proofs.main' does not depend on any axioms")])
  assert.deepEqual(result.endpoints[0], { label: 'thm:main', name: 'Paper.Main', provedBy: 'Paper.Proofs.main', statement: '∀ (n : Nat), Paper.Main n', axioms: [], sorry: false })
  assert.equal(status.status, 'checked')
  assert.equal(status.provedBy, 'Paper.Proofs.main')
  assert.equal(status.name, 'Paper.Main')
})

test('a theorem of the wrong type, or one needing hypotheses the def does not state, is check failed with Lean\'s reason', () => {
  const wrong = defRun(line => [err(line, 0, 'tlda-proved-by: Paper.Proofs.main does not prove Paper.Main: Tactic `apply` failed: could not unify the conclusion of the term\n  Paper.Claim.{0} ?f\nwith the goal\n  Paper.Main n\n\nn : Nat\n⊢ Paper.Main n')])
  assert.equal(wrong.status.status, 'check-failed')
  assert.equal(wrong.status.error, 'Paper.Main is not proved by Proofs.main: tlda-proved-by: Paper.Proofs.main does not prove Paper.Main: Tactic `apply` failed: could not unify the conclusion of the term Paper.Claim.{0} ?f with the goal Paper.Main n')
  assert.equal(wrong.result.endpoints[0].statement, undefined)
  const extra = defRun(line => [err(line, 0, 'tlda-proved-by: Paper.Proofs.main does not prove Paper.Main: it needs 1 hypothesis(es) Paper.Main does not state: [n =\n   1]')])
  assert.equal(extra.status.status, 'check-failed')
  assert.match(extra.status.error, /does not state: \[n = 1\]$/)
  const unknown = defRun(line => [err(line, 0, 'Unknown constant `Proofs.main`')])
  assert.match(unknown.status.error, /Paper\.Main is not proved by Proofs\.main: Unknown constant/)
})

test('the proving theorem\'s axioms decide the status: a nonstandard one is assumed, sorry is partial, no reply is a failure', () => {
  const assumed = defRun(line => [verdict(line), info(line, "'Paper.Proofs.main' depends on axioms: [Paper.borrowed, propext]")])
  assert.equal(assumed.status.status, 'checked')
  assert.deepEqual(assumed.status.assumes, ['Paper.borrowed'])
  const admitted = defRun(line => [verdict(line), info(line, "'Paper.Proofs.main' depends on axioms: [sorryAx]")])
  assert.equal(admitted.status.status, 'partial')
  assert.equal(admitted.status.admitted, true)
  const silent = defRun(line => [verdict(line)])
  assert.equal(silent.status.status, 'check-failed')
  assert.match(silent.status.error, /Paper\.Proofs\.main: no #print axioms reply/)
  const none = defRun(() => [])
  assert.match(none.status.error, /Paper\.Main: no tlda-proved-by reply/)
  const other = defRun(line => [verdict(line, 'Paper.Proofs.main', 'Paper.Other'), info(line, "'Paper.Proofs.main' does not depend on any axioms")])
  assert.match(other.status.error, /the tlda-proved-by reply is about Paper\.Other/)
})

test('an importing probe must read the def from the companion\'s own module', () => {
  const content = defCompanion.replace('Proofs.main\n', 'Proofs.main from PaperProof\n')
  const modules = map => info(99, `tlda-modules ${JSON.stringify(map)}`)
  const ok = line => [verdict(line), info(line, "'Paper.Proofs.main' does not depend on any axioms")]
  assert.equal(defRun(line => [...ok(line), modules({ 'Paper.Main': 'Paper' })], content).status.status, 'checked')
  assert.equal(defRun(line => [...ok(line), modules({ 'Paper.Main': 'Paper' })], content, 'Paper.lean').status.status, 'checked')
  const other = defRun(line => [...ok(line), modules({ 'Paper.Main': 'OldPaper' })], content)
  assert.equal(other.status.status, 'check-failed')
  assert.equal(other.status.error, 'Paper.Main was read from module OldPaper, not from checks/Paper.lean')
  assert.match(defRun(ok, content).status.error, /no tlda-modules reply/)
  const failedImport = defRun(() => [err(1, 0, 'unknown module prefix \'PaperProof\'')], content)
  assert.equal(failedImport.result.ok, false)
  assert.equal(failedImport.status.status, 'check-failed')
  assert.match(failedImport.status.error, /checks\/Paper\.lean:1:0: error: unknown module prefix/)
})

// The check reads Lean's output, not its source text. Lake's `.ilean` says
// what Lean resolved every name in a module to; the record carries it, so the
// reader links `(row n).μ.ε` to the field Lean chose. A file with no claim to
// check is recorded for that alone.
test('--ilean records what Lean resolved each project name to, for a file with no claim too', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  const dir = mkdtempSync(join(tmpdir(), 'lean-check-ilean-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const model = 'structure ControlMean where\n  ε : Nat\n\ndef Bound (μ : ControlMean) : Prop :=\n  μ.ε ≤ 1\n'
  writeFileSync(join(dir, 'lakefile.toml'), 'name = "checks"\n[[lean_lib]]\nname = "Checks"\nsrcDir = "."\nroots = ["Model"]\n')
  writeFileSync(join(dir, 'Model.lean'), model)
  mkdirSync(join(dir, 'lib'))
  const ref = n => JSON.stringify({ c: { m: 'Model', n } })
  writeFileSync(join(dir, 'lib', 'Model.ilean'), JSON.stringify({ version: 4, module: 'Model', references: {
    [ref('ControlMean.ε')]: { definition: [1, 2, 1, 3, 'ControlMean'], usages: [[4, 4, 4, 5, 'Bound']] },
    [ref('ControlMean')]: { definition: [0, 10, 0, 21, 'ControlMean'], usages: [[3, 15, 3, 26, 'Bound']] },
    [JSON.stringify({ c: { m: 'Init.Prelude', n: 'Nat' } })]: { definition: null, usages: [[1, 6, 1, 9, 'ControlMean']] },
  } }))
  mkdirSync(join(dir, 'probe'))
  execFileSync(process.execPath, [new URL('./lean-check.mjs', import.meta.url).pathname, 'Model.lean', '--from-probe', 'probe',
    '--toolchain', 'Lean (version 4.36.0, release)', '--ilean', 'lib'], { cwd: dir, encoding: 'utf8' })
  const record = JSON.parse(readFileSync(join(dir, 'Model.lean.lean-check.json'), 'utf8'))
  assert.deepEqual(record.endpoints, [])
  assert.equal(record.sha256, createHash('sha256').update(model).digest('hex'))
  const lines = model.split('\n')
  const resolved = record.references.at.map(([line, col, end, name]) => `${lines[line - 1].slice(col, end)}→${record.references.names[name]}`)
  assert.deepEqual(resolved, ['ControlMean→ControlMean', 'ε→ControlMean.ε'], 'Lean\'s standard library is left out')
  // Without --ilean a file with no claim is still refused.
  assert.throws(() => execFileSync(process.execPath, [new URL('./lean-check.mjs', import.meta.url).pathname, 'Model.lean', '--from-probe', 'probe',
    '--toolchain', 'Lean (version 4.36.0, release)'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }))
})

test('--terms keeps the notation pass\'s term types in the record or as their own document; without it they are not kept', async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { execFileSync } = await import('node:child_process')
  const { leanTermsOf } = await import('../shared/lean-check-record.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'lean-check-terms-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const model = 'def Bound (n : Nat) : Prop :=\n  n ≤ 1\n'
  const sha256 = createHash('sha256').update(model).digest('hex')
  writeFileSync(join(dir, 'Model.lean'), model)
  // The notation pass as --emit-probe lays it out, and Lean's replies to it:
  // the terms arrive unordered, as the info trees gave them.
  mkdirSync(join(dir, 'probe', 'notation'), { recursive: true })
  writeFileSync(join(dir, 'probe', 'Model.lean.notation.lean'), '')
  writeFileSync(join(dir, 'probe', 'notation', 'source-Model.lean'), model)
  const terms = { texts: ['n : Nat', '⋯ : Prop'], at: [[2, 2, 2, 3, 0], [2, 2, 2, 7, 1], [1, 11, 1, 12, 0]] }
  const info = data => JSON.stringify({ severity: 'information', data })
  writeFileSync(join(dir, 'probe', 'Model.lean.notation.messages'), [info('tlda-notations []'), info(`tlda-terms ${JSON.stringify(terms)}`)].join('\n') + '\n')
  const run = (...extra) => execFileSync(process.execPath, [new URL('./lean-check.mjs', import.meta.url).pathname, 'Model.lean', '--from-probe', 'probe',
    '--toolchain', 'Lean (version 4.36.0, release)', ...extra], { cwd: dir, encoding: 'utf8' })
  const record = () => JSON.parse(readFileSync(join(dir, 'Model.lean.lean-check.json'), 'utf8'))
  const ordered = { texts: terms.texts, at: [[1, 11, 1, 12, 0], [2, 2, 2, 7, 1], [2, 2, 2, 3, 0]] }

  run()
  assert.equal(record().terms, undefined)

  run('--terms', 'record')
  assert.deepEqual(record().terms, ordered, 'by place, the outer term first where two start together')
  assert.ok(readFileSync(join(dir, 'Model.lean.lean-check.json'), 'utf8').includes('\n      [2,2,2,7,1],[2,2,2,3,0]\n'))

  const out = run('--terms', 'kept')
  assert.equal(record().terms, undefined, 'kept apart, the record does not carry them')
  const path = join(dir, 'kept', `${sha256}.lean-terms.json`)
  assert.ok(existsSync(path) && out.includes(join('kept', `${sha256}.lean-terms.json`)), 'the run says where it wrote them')
  assert.deepEqual(leanTermsOf({ sha256, read: () => readFileSync(path, 'utf8') }), ordered)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).toolchain, 'leanprover/lean4:v4.36.0')
})

test('the command works the same when its path leads through a link, as /tmp does on a Mac', t => {
  const dir = mkdtempSync(join(tmpdir(), 'lean-check-link-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = fileURLToPath(new URL('..', import.meta.url)); symlinkSync(repo, join(dir, 'tlda')); writeFileSync(join(dir, 'Main.lean'), companion)
  for (const [name, root] of [['straight', repo], ['linked', join(dir, 'tlda')]]) execFileSync(process.execPath, [join(root, 'scripts/lean-check.mjs'), 'Main.lean', '--emit-probe', name], { cwd: dir })
  const written = name => readdirSync(join(dir, name), { recursive: true }).sort()
  assert.ok(written('straight').length); assert.deepEqual(written('linked'), written('straight'))
})
