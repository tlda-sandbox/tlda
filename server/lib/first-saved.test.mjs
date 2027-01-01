import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { firstSaved } from './first-saved.mjs'

const repository = t => {
  const dir = mkdtempSync(join(tmpdir(), 'first-saved-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let day = 0
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.com', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'Ada', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_AUTHOR_DATE: `2026-03-${10 + day}T12:00:00Z`, GIT_COMMITTER_DATE: `2026-03-${10 + day}T12:00:00Z` } }).trim()
  git('init', '-q', '-b', 'main')
  const save = (message, files) => {
    day++
    for (const [path, text] of Object.entries(files)) { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text) }
    git('add', '-A'); git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  return { dir, git, save, first: async passages => (await firstSaved(dir, 'HEAD', passages)).map(save => save?.commit ?? null) }
}
const A = 'Pears ripen in the dark drawer.', B = 'Plums keep for a week\nin a cool cellar.', C = 'Figs do not keep at all.', D = 'Quinces are hard until they are cooked.'

test('each passage has the save that brought it in, and who was seen saving it', async t => {
  const { dir, save } = repository(t)
  const one = save('Update on Overleaf.', { 'main.tex': `${A}\n` })
  const two = save('tlda settled edit cluster\n\nTlda-Actor: fleet:abc\nTlda-Daemon: box:x', { 'main.tex': `${A}\n${B}\n` })
  const three = save('tlda settled edit cluster\n\nTlda-Actor-Unknown: no-observed-edit', { 'main.tex': `${C}\n${A}\n${B}\n` })
  const found = await firstSaved(dir, 'HEAD', [A, B, C, D, 'Then', ''])
  assert.deepEqual(found.map(save => save && [save.commit, save.actor, save.unknown, save.overleaf]), [[one, null, null, true], [two, 'fleet:abc', null, false], [three, null, 'no-observed-edit', false], null, null, null])
  assert.deepEqual([found[0].account, found[0].at.slice(0, 10)], ['Ada', '2026-03-11'])
})

test('spaces, line breaks and comments are not a change, and a word is', async t => {
  const { save, first } = repository(t)
  const one = save('a', { 'main.tex': `${A}\n${B}\n${C}\n` })
  save('wrapped again', { 'main.tex': `${A} Plums keep\n  for a week in % a note, 50\\% sure\n  a cool cellar.\n\n${C}\n` })
  const word = save('a word', { 'main.tex': `${A}\n${B.replace('cool', 'cold')}\n${C}\n` })
  assert.deepEqual(await first([A, B, C, B.replace('cool', 'cold')]), [one, one, one, word])
})

test('words that meet because what was between them went are that save’s', async t => {
  const { save, first } = repository(t)
  const one = save('a', { 'main.tex': 'The gate\nin the north wall\nsticks when it rains.\n' })
  const two = save('b', { 'main.tex': 'The gate\nsticks when it rains.\n' })
  assert.deepEqual(await first(['The gate in the north wall sticks when it rains.', 'The gate sticks when it rains.']), [one, two])
})

test('the first time counts, through a move, a cut and a return, and a branch that was merged', async t => {
  const { dir, git, save, first } = repository(t)
  const one = save('a', { 'main.tex': `${A}\n${B}\n` })
  save('cut', { 'main.tex': `${B}\n` })
  save('back', { 'main.tex': `${A}\n${B}\n` })
  mkdirSync(join(dir, 'parts')); renameSync(join(dir, 'main.tex'), join(dir, 'parts', 'body.tex'))
  save('moved', { 'main.tex': '\\input{parts/body}\n' })
  git('checkout', '-qb', 'other')
  const two = save('on a branch', { 'parts/new.tex': `${C}\n` })
  git('checkout', '-q', 'main')
  save('meanwhile', { 'parts/body.tex': `${D}\n${A}\n${B}\n` })
  git('merge', '-q', '--no-edit', 'other')
  assert.deepEqual(await first([A, B, C]), [one, one, two])
})

test('two changes far apart in one save are both found, and what it left alone is not its own', async t => {
  const { save, first } = repository(t)
  const filler = Array.from({ length: 400 }, (_, n) => `Row ${n} has ${n * 7} plants in it.`)
  const one = save('a', { 'main.tex': filler.join('\n') })
  const two = save('b', { 'main.tex': [A, ...filler, C].join('\n') })
  assert.deepEqual(await first([A, C, filler[0], filler[200], filler[399]]), [two, two, one, one, one])
})

test('it says so when it cannot look', async t => {
  const { dir } = repository(t)
  await assert.rejects(firstSaved(dir, 'f'.repeat(40), [A]), /bad object|unknown revision|git/i)
})
