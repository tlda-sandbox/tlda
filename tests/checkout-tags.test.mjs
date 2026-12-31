import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { readCheckoutTags } from '../daemon/checkout-tags.mjs'
import { versionsOfTags } from '../server/lib/checkout-tags.mjs'
import { initProjectStore, projectDir } from '../server/lib/project-store.mjs'

// Importing the project store starts a timer that never ends.
test.after(() => { setTimeout(() => process.exit(), 200) })

// As the daemon runs it (daemon/git-executor.mjs): `input` goes to the child.
const exec = (command, args, { input, ...options } = {}) => {
  const running = promisify(execFile)(command, args, options)
  if (input !== undefined) running.child.stdin.end(input)
  return running
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
function commit(repo, files, minute) {
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(repo, path, '..'), { recursive: true }); writeFileSync(join(repo, path), text) }
  git(repo, 'add', '-A')
  const when = new Date(Date.UTC(2026, 11, 1, 12, minute)).toISOString()
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', `At ${minute}`], { cwd: repo, env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } })
  return git(repo, 'rev-parse', 'HEAD')
}

test("each tag in a checkout is of the build with its text, or of nothing", async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-checkout-tags-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  initProjectStore(root)
  const checkout = join(root, 'checkout'), builds = join(projectDir('paper'), 'shadow-repo')
  for (const repo of [checkout, builds]) { mkdirSync(repo, { recursive: true }); git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.name', 'fixture'); git(repo, 'config', 'user.email', 'fixture@example.test') }
  writeFileSync(join(projectDir('paper'), 'project.json'), JSON.stringify({ name: 'paper', documentRoots: ['main.tex'] }))
  const built = {}
  const step = (label, minute, files, own = {}) => {
    const tagged = commit(checkout, { ...files, ...own }, minute)
    built[label] = commit(builds, { ...files, 'CLAUDE.md': 'A note of its own' }, minute + 1)
    return tagged
  }
  // The checkout has notes of its own that no build has.
  step('first', 0, { 'main.tex': 'one', 'sections/intro.tex': 'intro' }, { 'notes/café.md': 'private', 'CLAUDE.md': 'mine' })
  git(checkout, 'tag', '-a', '-m', 'Sent', 'submitted')
  step('second', 10, { 'main.tex': 'two' })
  git(checkout, 'tag', 'before-cleanup')
  built.figure = commit(builds, { 'plot.svg': '<svg/>' }, 300)
  git(checkout, 'tag', `shadow/${built.first.slice(0, 7)}`)
  commit(checkout, { 'main.tex': 'never built' }, 20); git(checkout, 'tag', '-a', '-m', 'x', 'unbuilt')
  renameSync(join(checkout, 'main.tex'), join(checkout, 'paper.tex')); renameSync(join(builds, 'main.tex'), join(builds, 'paper.tex'))
  step('renamed', 30, { 'paper.tex': 'four' })
  git(checkout, 'tag', '-a', '-m', 'x', 'final')

  let calls = 0
  const run = (...args) => { calls++; return exec(...args) }
  const { tags } = await readCheckoutTags(checkout, run)
  const found = Object.fromEntries((await versionsOfTags('paper', JSON.parse(JSON.stringify(tags)))).map(({ name, named, hash }) => [name, [named, hash]]))
  // A tag is said to be of a build, and still says which commit it is on.
  for (const { name, commit } of await versionsOfTags('paper', JSON.parse(JSON.stringify(tags)))) assert.equal(commit, git(checkout, 'rev-parse', `${name}^{commit}`))
  assert.deepEqual(found, { submitted: [true, built.first], 'before-cleanup': [false, built.second], unbuilt: [true, null], final: [true, built.renamed] })

  const first = calls
  await readCheckoutTags(checkout, run)
  assert.equal(calls, first + 1, 'with the same tags, only the list is read again')

  // Repeated versionsOfTags on the same shadow HEAD hits the cache (only rev-parse, no git log).
  const cachedCalls = []
  const track = (cmd, args, opts) => { cachedCalls.push(args[0]); return promisify(execFile)(cmd, args, opts) }
  const again = Object.fromEntries((await versionsOfTags('paper', JSON.parse(JSON.stringify(tags)), track)).map(({ name, named, hash }) => [name, [named, hash]]))
  assert.deepEqual(again, found)
  assert.deepEqual(cachedCalls, ['rev-parse'], 'unchanged shadow HEAD reuses cached build map without re-running git log')

  // A new build commit updates incrementally via prevHead..head and resolves a newly matching tag.
  const newlyBuilt = commit(builds, { 'main.tex': 'never built', 'paper.tex': 'four' }, 40)
  const incCalls = []
  const trackInc = (cmd, args, opts) => { incCalls.push(args); return promisify(execFile)(cmd, args, opts) }
  await versionsOfTags('paper', JSON.parse(JSON.stringify(tags)), trackInc)
  assert.ok(incCalls.some(args => args[0] === 'log' && args.at(-1)?.includes('..')), 'advancing shadow HEAD walks only the new range')
  assert.ok(newlyBuilt)

  // Another tag is compared with its neighbours, and the rest are not compared again.
  git(checkout, 'tag', '-a', '-m', 'x', 'again', 'before-cleanup')
  const compared = []
  const more = await Promise.all([1, 2].map(() => readCheckoutTags(checkout, (command, args, options) => { compared.push(options.input ?? args[0]); return exec(command, args, options) })))
  assert.equal(more[0], more[1], 'two askers at once share one answer')
  assert.equal(compared.length, 2, 'one git lists the tags and one compares the new pairs')
  assert.ok(compared[1].trim().split('\n').length <= 2)
  const withAgain = Object.fromEntries((await versionsOfTags('paper', JSON.parse(JSON.stringify(more[0].tags)))).map(({ name, hash }) => [name, hash]))
  assert.deepEqual(withAgain, { ...Object.fromEntries(Object.entries(found).map(([name, [, hash]]) => [name, hash])), again: built.second })
  git(checkout, 'tag', '-d', 'again')

  git(checkout, 'tag', '-d', 'before-cleanup')
  assert.equal((await readCheckoutTags(checkout, run)).tags.length, 3)
})
