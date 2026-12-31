import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkFreshOutputs, renderArgs } from './class-check-book.mjs'

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'book-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a new allocation resumes only the same book, plan, schedule and runtime', t => {
  const dir = scratch(t)
  mkdirSync(join(dir, 'course'))
  const plan = join(dir, 'plan.json'), index = join(dir, 'course/index.qmd')
  writeFileSync(plan, JSON.stringify({ pages: ['index.html'] }))
  writeFileSync(index, '# Schedule')
  const settings = { nodeDir: '/node', rRoot: '/R', appDir: '/app' }
  const commit = 'a'.repeat(40)
  const step = (job, sha = commit, paths = settings) => renderArgs(dir, sha, paths, job)
  const args = step('123'), key = args.at(-1)
  assert.deepEqual(args.slice(0, 8), ['--direct', '--', 'srun', '--jobid=123', '--overlap',
    '--ntasks=1', '--cpus-per-task=2', '--mem=12G'])
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.equal(key, step('124').at(-1))
  assert.notEqual(key, step('124', 'b'.repeat(40)).at(-1))
  assert.notEqual(key, step('124', commit, { ...settings, rRoot: '/other' }).at(-1))
  writeFileSync(index, '# Revised schedule')
  assert.notEqual(key, step('124').at(-1))
  writeFileSync(index, '# Schedule')
  writeFileSync(plan, JSON.stringify({ pages: ['index.html', 'part1.html'] }))
  assert.notEqual(key, step('124').at(-1))
  const separate = step(null)
  assert.equal(separate[0], '--cpus')
  assert.equal(separate.at(-1), '')
  for (const command of [args, separate]) execFileSync('bash', ['-n', '-c', command[command.indexOf('-c') + 1]])
})

test('no assembly until every required page and handout has arrived', t => {
  const dir = scratch(t)
  const plan = { pages: ['deck.html', 'reader.html'], handouts: ['assignment.zip'], assets: ['exam.pdf'] }
  mkdirSync(join(dir, 'book'))
  const files = ['index.html', 'book/deck.html', 'book/reader.html', 'book/assignment.zip', 'book/exam.pdf']
  for (const file of files) writeFileSync(join(dir, file), 'complete')
  for (const file of files) {
    rmSync(join(dir, file))
    assert.throws(() => checkFreshOutputs(dir, plan), { message: 'Missing fresh render ' + file })
    writeFileSync(join(dir, file), '')
    assert.throws(() => checkFreshOutputs(dir, plan), { message: 'Missing fresh render ' + file })
    writeFileSync(join(dir, file), 'complete')
  }
  checkFreshOutputs(dir, plan)
})
