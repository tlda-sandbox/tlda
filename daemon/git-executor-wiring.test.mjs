import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { createGitProjectSync } from './git-project-sync.mjs'
import { createDaemonGitExecutor } from './git-executor.mjs'

const ast = ts.createSourceFile('agents-process.mjs', readFileSync(new URL('./agents-process.mjs', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
// The papers' part builds the sync manager, on its own executor.
const papers = ts.createSourceFile('papers-process.mjs', readFileSync(new URL('./papers-process.mjs', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
let construction
function visit(node) {
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    if (node.expression.text === 'createGitSyncManager') construction = node
  }
  ts.forEachChild(node, visit)
}
visit(papers)
assert.ok(construction)
const shutdown = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'shutdown')
assert.ok(shutdown)

async function verifyDaemonArchiveExecution(t, documentFile) {
  const directory = await mkdtemp(path.join(tmpdir(), 'tlda-git-wiring-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const executor = createDaemonGitExecutor()
  t.after(() => executor.close('test finished'))
  const calls = []
  const observed = (...args) => { calls.push(args); return executor.execFile(...args) }
  const context = vm.createContext({
    SOURCE_BINDINGS_FILE: 'bindings', MACHINE_ID: 'test', ACTIVE_ENV: 'testing', SERVER: 'server', TOKEN: null, ACTOR_WAIT_MS: 1, log: {},
    part: { settings: {} }, fetchSourceViewing() {}, createEditAuthorLookup() {},
    gitExecutor: { execFile: observed }, createGitSyncManager: options => options,
    createGitProjectSync: options => {
      assert.equal(options.runGit, undefined, 'production does not select the test push branch')
      assert.equal(options.execFileImpl, observed)
      return createGitProjectSync(options)
    },
  })
  const options = vm.runInContext(`(${construction.getText(papers)})`, context)
  assert.equal(options.execFile, observed)
  await options.execFile('git', ['init', '-b', 'main'], { cwd: directory })
  const sync = options.createProjectSync({ sourceDir: directory, project: 'project', daemonId: 'daemon', bindingId: 'binding' })
  assert.deepEqual(await sync.members(), [])
  assert.ok(calls.length > 1, 'actual project Git calls reached the worker seam')
  const ordinary = calls.find(([, args]) => args[0] === 'for-each-ref' || args[0] === 'rev-parse')
  assert.equal(ordinary[2].timeout, 120000)
  assert.equal(ordinary[2].maxBuffer, 64 * 1024 * 1024)
  assert.equal(ordinary[2].encoding, 'utf8')
  assert.equal(ordinary[2].cwd, directory)

  // Exercise the copied Git index/env and immutable proposal through the same
  // factory, rather than proving only that read-only commands can be delegated.
  const git = (args, options = {}) => observed('git', args, { cwd: directory, encoding: 'utf8', ...options })
  const remote = path.join(directory, 'remote.git')
  const body = text => documentFile.endsWith('.tex')
    ? `\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n${text}\n\\includegraphics{figure.svg}\n\\end{document}\n`
    : `# Document\n\n${text}\n\n![Figure](figure.svg)\n`
  const before = body('Before.')
  const after = body('After.')
  const figure = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>π</text></svg>\n')
  await git(['config', 'user.name', 'executor control'])
  await git(['config', 'user.email', 'executor@example.test'])
  await writeFile(path.join(directory, documentFile), before)
  await writeFile(path.join(directory, 'figure.svg'), figure)
  await writeFile(path.join(directory, 'notes.txt'), 'Unrelated tracked bytes.\n')
  await git(['add', documentFile, 'figure.svg', 'notes.txt'])
  await git(['commit', '-qm', 'base'])
  await git(['init', '--bare', remote])
  const edit = options.createProjectSync({ sourceDir: directory, project: 'document', daemonId: 'daemon', bindingId: 'document', remote, documentRoots: [documentFile] })
  await edit.standOnWorkBranch()
  await writeFile(path.join(directory, documentFile), after)
  const settleCallStart = calls.length
  const proposed = await edit.editClusterSettled()
  assert.equal(proposed.ok, true)
  const settleCalls = calls.slice(settleCallStart)
  const archiveCalls = settleCalls.filter(([file, args]) => file === 'git' && args[0] === 'archive')
  const tarCalls = settleCalls.filter(([file]) => file === 'tar')
  assert.ok(archiveCalls.length > 0)
  assert.ok(tarCalls.length > 0, 'actual extraction must reach the existing worker')
  for (const [, args] of archiveCalls) assert.equal(args.includes('--'), !documentFile.endsWith('.tex'), 'selective archives use an explicit pathspec; bulk archives do not')
  for (const [, args, opts] of tarCalls) {
    assert.equal(args.length, 4)
    assert.equal(args[0], '-xf')
    assert.equal(path.basename(args[1]), 'tree.tar')
    assert.equal(args[2], '-C')
    assert.equal(path.basename(args[3]), 'tree')
    assert.deepEqual(opts, { timeout: 30000 })
  }
  assert.equal((await git(['--git-dir', remote, 'show', `${proposed.revision}:${documentFile}`])).stdout, after)
  assert.deepEqual((await git(['--git-dir', remote, 'show', `${proposed.revision}:figure.svg`], { encoding: 'buffer' })).stdout, figure)
  assert.deepEqual((await git(['--git-dir', remote, 'ls-tree', '-r', '--name-only', proposed.revision])).stdout.trim().split('\n').sort(), [documentFile, 'figure.svg'].sort())
  assert.equal((await git(['show', 'HEAD:notes.txt'])).stdout, 'Unrelated tracked bytes.\n')
  assert.equal(await readFile(path.join(directory, 'notes.txt'), 'utf8'), 'Unrelated tracked bytes.\n')
  assert.equal((await git(['status', '--porcelain', '--untracked-files=no'])).stdout, '')
  assert.ok(calls.some(([, , opts]) => opts.env?.GIT_INDEX_FILE), 'the actual settle uses its copied index in the worker')
  // Proposal submission leaves the shared head unchanged; admission advances it.
  await git(['--git-dir', remote, 'update-ref', 'refs/tlda/source/document', proposed.revision])
  await edit.headChanged(proposed.revision)
  assert.equal((await git(['rev-parse', 'refs/tlda/fetched/document'])).stdout.trim(), proposed.revision)
}

test('actual daemon factory uses the worker for bulk extraction and preserves immutable source', t => verifyDaemonArchiveExecution(t, 'main.tex'))
test('actual daemon factory uses the worker for selective extraction and preserves immutable source', t => verifyDaemonArchiveExecution(t, 'main.qmd'))
test('actual daemon factory extracts a Markdown root selectively and preserves immutable source', t => verifyDaemonArchiveExecution(t, 'main.md'))

test('the agents\' part lets its last activity reach the buffer before it stops the rest', async () => {
  for (const failed of [false, true]) {
    const events = []
    const warnings = []
    let finishFlush, rejectFlush
    const flushed = new Promise((resolve, reject) => { finishFlush = resolve; rejectFlush = reject })
    const context = vm.createContext({
      shutdownStarted: false, _serverReady: true, http2Recovery: { close() {} },
      // Programs are let go, not ended: one under way still gives its result.
      setProgramRunner: runner => { assert.equal(runner, null); events.push('programs-direct') },
      log: { info() {}, warn: message => warnings.push(message) },
      // Stopping agy polling flushes its last activity (215d6b975).
      agySupervisor: { stopActivityPolling: () => { events.push('agy'); return flushed } },
      jsonlIngestor: { shutdown: () => events.push('ingester') }, editOperationStore: { close: () => events.push('store') },
      teardownWatchers: () => events.push('watchers'),
    })
    const stopped = vm.runInContext(`(${shutdown.getText(ast)})`, context)('SIGTERM').catch(error => error)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(context._serverReady, false)
    assert.equal(context.shutdownStarted, true)
    assert.deepEqual(events, ['programs-direct', 'agy'], 'the stores stay open until the flush settles')
    if (failed) rejectFlush(new Error('index buffer unavailable'))
    else finishFlush()
    // A failure is passed on, so that the process ends with a failing status.
    assert.equal((await stopped)?.message, failed ? 'index buffer unavailable' : undefined)
    assert.deepEqual(events, ['programs-direct', 'agy', 'ingester', 'store', 'watchers'])
    assert.deepEqual(warnings, failed ? ['agy final activity flush failed: index buffer unavailable'] : [])
  }
})

test('the separate execFile seam retains current redaction and the explicit runGit override', async () => {
  const failure = Object.assign(new Error('Command failed: git https://user:test-secret@example.test/repo'), {
    code: 128, signal: null, killed: false, cmd: 'git https://user:test-secret@example.test/repo', stdout: 'output', stderr: 'detail',
  })
  const options = { sourceDir: tmpdir(), project: 'project', daemonId: 'daemon', bindingId: 'binding', log: { warn() {} } }
  const sync = createGitProjectSync({ ...options, execFileImpl: async () => { throw failure } })
  await assert.rejects(sync.recover(), error => {
    assert.equal(error, failure)
    assert.equal(error.code, 128)
    assert.equal(error.stdout, 'output')
    assert.equal(error.stderr, 'detail')
    for (const field of ['message', 'stack', 'cmd']) {
      assert.ok(!error[field].includes('test-secret'))
      assert.ok(error[field].includes('user:***@'))
    }
    return true
  })
  let overrides = 0
  const explicit = createGitProjectSync({
    ...options,
    execFileImpl: () => assert.fail('runGit override must retain its explicit test path'),
    runGit: async () => { overrides++; return { stdout: '', stderr: '' } },
  })
  assert.deepEqual(await explicit.members(), [])
  assert.ok(overrides > 0)
})
