import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Worker } from 'node:worker_threads'

test('the ribbon’s thread answers for each person, and says which versions it could not read', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ribbon-'))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' }).trim()
  const version = text => { writeFileSync(join(dir, 'main.tex'), `\\documentclass{article}\\begin{document}${text}\\end{document}`); git('add', '-A'); git('commit', '-qm', 'v'); return git('rev-parse', 'HEAD') }
  const worker = new Worker(new URL('./ribbon-worker.mjs', import.meta.url))
  t.after(async () => { await worker.terminate(); rmSync(dir, { recursive: true, force: true }) })
  git('init', '-q')
  const first = version('Pears are green. Plums are blue.'), second = version('Pears are green. Plums are dark.'), gone = 'f'.repeat(40)
  const mark = (id, by, approvedAtCommit) => ({ id, by, approvedAtCommit, status: 'approved', whole: true, at: 1 })
  const ask = job => new Promise(resolve => { worker.once('message', resolve); worker.postMessage({ id: 1, job }) })
  const job = {
    what: 'sentences', name: 'p', output: dir, targets: [{ texBase: 'main', mainFile: 'main.tex' }], roots: ['main.tex'], file: 'main.tex',
    commit: second, repoDir: dir, at: { [first]: dir, [second]: dir }, marks: [mark('a', 'one', first), mark('b', 'two', second)], person: 'one', others: ['two'],
  }
  const { result } = await ask(job)
  assert.deepEqual(result.sentences.map(([from, to, own, , theirs]) => [result.text.slice(from, to), own, theirs]).filter(([says]) => /are/.test(says)), [['Pears are green.', true, true], ['Plums are dark.', false, true]])
  const lost = await ask({ ...job, what: 'report', person: null, others: null, at: { ...job.at, [gone]: dir }, marks: [mark('c', 'one', gone)] })
  assert.deepEqual(lost.result.missing.map(({ version }) => version), [gone])
  assert.ok(lost.result.stretches.every(({ status }) => !status))
  const refused = await ask({ ...job, what: 'report', file: 'nope.tex' })
  assert.equal(refused.error.status, 404)
})
