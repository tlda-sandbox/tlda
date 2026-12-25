/**
 * **`tlda project rename --name` prints each phase, and the exact command
 * that finishes a rename that stopped.** A refusal that changed nothing
 * gets no re-run hint: its cause needs fixing first.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renameCommand, renameFailureLines, renameReportLines } from '../cli/lib/project-rename.mjs'

test('each phase is printed, with what it did', () => {
  const lines = renameReportLines({ phases: [
    { phase: 'phase-0', state: 'start', checkouts: [{ daemonKey: 'mini:testing', sourceDir: '/work/course/_projects/deck-a' }] },
    { phase: 'phase-1', steps: [{ step: 'move-directory', action: 'moved' }, { step: 'build-artifacts', action: 'none' }], crossReferences: ['book'] },
    { phase: 'phase-2', followed: [{ daemonKey: 'mini:testing', sourceDir: '/work/course/_projects/deck-b' }] },
    { phase: 'phase-3' },
  ] })
  assert.deepEqual(lines, [
    'checked: 1 linked checkout(s): mini:testing /work/course/_projects/deck-a',
    'server renamed: move-directory moved; pointers in book',
    'checkouts followed: mini:testing /work/course/_projects/deck-b',
    'open clients told',
  ])
})

test('the GitHub branch rename is named, with where its result goes, or why it did not start', () => {
  const line = sandbox => renameReportLines({ phases: [{ phase: 'phase-2', followed: [{ daemonKey: 'mini:testing', sourceDir: '/work/deck-b', sandbox }] }] }).slice(1)
  assert.deepEqual(line({ launched: true, log: '/work/deck-b/.git/sandbox-push.log' }), ['GitHub branch: being renamed in the background; the result goes to /work/deck-b/.git/sandbox-push.log'])
  assert.deepEqual(line({ launched: false, error: 'no space left' }), ['GitHub branch NOT renamed: no space left'])
  assert.deepEqual(line({ launched: false }), [])
})

test('a rename that stopped after the server moved prints the command that finishes it', () => {
  const stopped = Object.assign(new Error('deck-a → deck-b: the server has renamed deck-a to deck-b, but the daemon mini:testing has not followed'), { body: { resumable: true } })
  assert.deepEqual(renameFailureLines(stopped, 'deck-a', 'deck-b'), [stopped.message, 'To finish it, run again: tlda project rename deck-a --name deck-b'])
  assert.equal(renameCommand('deck-a', 'deck-b'), 'tlda project rename deck-a --name deck-b')
})

test('a refusal that changed nothing gets no re-run hint', () => {
  const refused = Object.assign(new Error('"Bad Name" is not a project name'), { body: { resumable: false } })
  assert.deepEqual(renameFailureLines(refused, 'deck-a', 'Bad Name'), [refused.message])
  assert.deepEqual(renameFailureLines(new Error('Server not reachable'), 'a', 'b'), ['Server not reachable'])
})

test('--outer-dir reaches the server as the outer directory\'s name, and runs on its own', async t => {
  const config = await mkdtemp(join(tmpdir(), 'tlda-rename-cli-'))
  const requests = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    requests.push({ method: req.method, url: req.url, body: body && JSON.parse(body) })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.method === 'PATCH'
      ? { ok: true, renamed: true, previousOuterDir: '/work/old', outerDir: '/work/new', sourceDir: '/work/new/paper' }
      : { sourceDir: '/work/old/paper', bindingId: 'b1' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.close(); await rm(config, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${server.address().port}`
  await writeFile(join(config, 'server.yaml'), '')
  await writeFile(join(config, 'daemon.yaml'), `environments:\n  default: test\n  values:\n    test:\n      database: ${base}\n      store: ${base}\n      licenseKey: ""\n`)
  const cli = (...args) => new Promise(resolve => execFile(process.execPath, [fileURLToPath(new URL('../cli/tlda.mjs', import.meta.url)), 'project', 'rename', 'paper', ...args],
    { env: { ...process.env, TLDA_CONFIG_DIR: config, TLDA_ENV: 'test', TLDA_TOKEN: 'test-token' }, encoding: 'utf8' }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })))
  const renamed = await cli('--outer-dir', 'new')
  assert.equal(renamed.code, 0, renamed.stderr)
  assert.match(renamed.stdout, /Renamed \/work\/old → \/work\/new; "paper" is now at \/work\/new\/paper/)
  const patch = { method: 'PATCH', url: '/api/projects/paper/directory', body: { outerDirectoryName: 'new', expectedSourceDir: '/work/old/paper', bindingId: 'b1' } }
  assert.deepEqual(requests.filter(request => request.method === 'PATCH'), [patch])
  for (const args of [['--dir', 'other'], ['--title', 'Other'], ['--name', 'other']]) {
    const refused = await cli('--outer-dir', 'new', ...args)
    assert.equal(refused.code, 1)
    assert.match(refused.stderr, /runs on its own/)
  }
  assert.equal((await cli('--outer-dir', '../up')).code, 1)
  assert.equal(requests.filter(request => request.method !== 'GET').length, 1, 'a refused command changes nothing')
})
