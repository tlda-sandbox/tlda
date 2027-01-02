import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { stableRuntimePath } from '../agent-launch/stable-runtime-path.mjs'
import { PARTS, reachedFiles, restartScope } from '../scripts/restart-scope.mjs'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const script = join(root, 'scripts/restart-scope.mjs')

function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-restart-scope-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  const commit = (files, remove = []) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true })
      writeFileSync(join(dir, path), text)
    }
    for (const path of remove) git('rm', '-q', path)
    git('add', '.')
    git('commit', '-q', '-m', 'c')
    return git('rev-parse', 'HEAD')
  }
  const base = commit({
    'package.json': '{}', 'README.md': 'r', 'docs/a.md': 'a', 'index.html': '<p>',
    'src/App.tsx': '1', 'src/read-by-server.ts': '1', 'public/icon.png': '1',
    'server/unified-server.mjs': "import '../shared/both.mjs'\nimport './lib/only-server.mjs'\nreadFileSync(join(root, 'src', 'read-by-server.ts'))\n// src/App.tsx is only mentioned here\n",
    'server/lib/only-server.mjs': '1', 'server/lib/lent.mjs': '1',
    'shared/both.mjs': '1', 'shared/unused.mjs': '1',
    'bin/fleet-daemon.mjs': "import '../daemon/sync.mjs'\n",
    'daemon/sync.mjs': "import '../shared/both.mjs'\nimport { lent } from '../server/lib/lent.mjs'\nnew Worker(new URL('./sync.worker.mjs', import.meta.url))\n",
    'daemon/sync.worker.mjs': '1', 'daemon/sync.test.mjs': '1',
    'mcp-server/index.mjs': "import '../shared/tools.mjs'\n", 'shared/tools.mjs': '1', 'cli/tlda.mjs': '1',
  })
  return { dir, base, commit, ask: (running, candidate) => Object.fromEntries(['server', 'daemon', 'release']
    .map(part => [part, restartScope({ dir, running, candidate, part }).restart])) }
}

const NOTHING = { server: false, daemon: false, release: false }

test('each part restarts for what it runs, and for nothing else', t => {
  const h = repository(t)
  let before = h.base
  const after = (files, remove) => {
    const to = h.commit(files, remove)
    const answer = h.ask(before, to)
    before = to
    return answer
  }
  assert.deepEqual(after({ 'src/App.tsx': '2', 'docs/a.md': 'b', 'README.md': 's', 'public/icon.png': '2', 'daemon/sync.test.mjs': '2' }), NOTHING)
  assert.deepEqual(after({ 'src/read-by-server.ts': '2' }), { ...NOTHING, server: true })
  assert.deepEqual(after({ 'server/lib/only-server.mjs': '2' }), { ...NOTHING, server: true })
  assert.deepEqual(after({ 'server/lib/lent.mjs': '2' }), { server: true, daemon: true, release: true })
  assert.deepEqual(after({ 'shared/both.mjs': '2' }), { server: true, daemon: true, release: true })
  assert.deepEqual(after({ 'daemon/sync.worker.mjs': '2' }), { server: true, daemon: true, release: true })
  assert.deepEqual(after({ 'shared/tools.mjs': '2' }), { server: true, daemon: false, release: true })
  assert.deepEqual(after({ 'package.json': '{"a":1}' }), { server: true, daemon: true, release: true })
  assert.deepEqual(after({ 'somewhere/new.mjs': '1' }), { server: true, daemon: true, release: true })
  assert.deepEqual(after({}, ['daemon/sync.worker.mjs']), { server: true, daemon: true, release: true })
})

test('updates that kept a part running add up from the revision it runs', t => {
  const h = repository(t)
  const daemonChange = h.commit({ 'daemon/sync.mjs': '2' })
  const page = h.commit({ 'src/App.tsx': '2' })
  assert.equal(h.ask(daemonChange, page).daemon, false)
  assert.equal(h.ask(h.base, page).daemon, true)
})

test('a question it cannot answer fails, so that the caller restarts', t => {
  const h = repository(t)
  const run = (...args) => { try { return execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', stdio: 'pipe' }) } catch (error) { return error.status } }
  assert.deepEqual(JSON.parse(run(h.dir, h.base, h.base, 'daemon')), { part: 'daemon', restart: false, changed: 0, why: [], paths: 0 })
  assert.equal(run(h.dir, '0'.repeat(40), h.base, 'daemon'), 1)
  assert.equal(run(h.dir, h.base, h.base, 'nothing'), 1)
  assert.equal(run(h.dir, '', h.base, 'server'), 1)
})

// The names written in code must cover everything a bundler finds imported:
// a file this misses would change under a process that is then left running.
test('in this repository, every file the running parts import is reached', async () => {
  const require = createRequire(import.meta.url)
  const esbuild = createRequire(require.resolve('vite'))('esbuild')
  const git = (args, input) => execFileSync('git', ['-C', root, ...args], { input, maxBuffer: 1024 ** 3 })
  const tracked = new Set(git(['ls-tree', '-r', '--name-only', 'HEAD']).toString().split('\n'))
  // Dynamic import templates (e.g. `../agent-launch/harness/${harness}.mjs`)
  // expand in esbuild as a directory glob that matches sibling *.test.mjs files
  // never loaded at runtime; stub them so test-only imports stay out of the graph.
  const skipTests = {
    name: 'skip-tests',
    setup(build) {
      build.onLoad({ filter: /\.(?:test|browser)\.[a-z]+$/ }, () => ({ contents: '', loader: 'js' }))
    },
  }
  const serverEntries = ['server/unified-server.mjs', 'server/classroom-server.mjs', 'bin/build-executor.mjs', 'bin/preview-integration-watch.mjs', 'scripts/hosted-front-door.mjs']
  const daemonEntries = ['bin/fleet-daemon.mjs', 'daemon/agents-process.mjs', 'daemon/papers-process.mjs']
  const toolEntries = ['mcp-server/index.mjs', 'cli/tlda.mjs']
  for (const [label, entries, entry, elsewhere] of [
    ['server', serverEntries, PARTS.server.entry, PARTS.server.elsewhere],
    ['daemon (exact entries)', daemonEntries, path => daemonEntries.includes(path), PARTS.daemon.elsewhere],
    ['daemon (part)', daemonEntries, PARTS.daemon.entry, PARTS.daemon.elsewhere],
    ['mcp+cli', toolEntries, path => toolEntries.includes(path), undefined],
    ['release (part)', [...daemonEntries, ...toolEntries], PARTS.release.entry, PARTS.release.elsewhere],
  ]) {
    const built = await esbuild.build({
      entryPoints: entries, absWorkingDir: root, bundle: true, write: false, metafile: true,
      platform: 'node', format: 'esm', packages: 'external', outdir: join(root, 'unwritten'),
      logLevel: 'silent', external: ['*.node', '*.wasm'], plugins: [skipTests],
    })
    const imported = Object.keys(built.metafile.inputs)
    assert.ok(imported.length > 20, `${label} imports ${imported.length} files`)
    const reached = reachedFiles({ git, sha: 'HEAD', entry, elsewhere })
    assert.deepEqual(imported.filter(path => tracked.has(path) && !/\.(?:test|browser)\.[a-z]+$/.test(path) && !reached.has(path)), [], `${label}: imported but not reached`)
  }
})

test('a daemon left running names its tools through the current release', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-stable-path-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const path of ['releases/old/bin', 'releases/new/bin', 'elsewhere/bin']) mkdirSync(join(dir, path), { recursive: true })
  for (const path of ['releases/old/bin/a.mjs', 'releases/old/bin/gone.mjs', 'releases/new/bin/a.mjs', 'elsewhere/bin/a.mjs']) writeFileSync(join(dir, path), '')
  const current = join(dir, 'current')
  symlinkSync(join(dir, 'releases/new'), current)
  const named = (release, path) => stableRuntimePath(join(dir, release, path), { runtime: { declared: true, runtimeRoot: current }, releaseRoot: join(dir, release) })
  assert.equal(named('releases/new', 'bin/a.mjs'), join(current, 'bin/a.mjs'))
  assert.equal(named('releases/old', 'bin/a.mjs'), join(current, 'bin/a.mjs'))
  assert.equal(named('releases/old', 'bin/gone.mjs'), join(dir, 'releases/old/bin/gone.mjs'))
  assert.equal(named('elsewhere', 'bin/a.mjs'), join(dir, 'elsewhere/bin/a.mjs'))
})
