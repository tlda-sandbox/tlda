import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createLinkedVersions, versionsLinkedIn } from './linked-versions.mjs'
import * as store from './project-store.mjs'

test('the old versions a message links to, however they are written', () => {
  const hash = 'abcdef1'
  assert.deepEqual(versionsLinkedIn(`[then](/?project=garden&history=before-cut&page=7), https://example.test/?project=shed&history=${hash}, garden@${hash} and /?project=garden&page=2`), [
    { project: 'garden', history: 'before-cut', page: 7 }, { project: 'shed', history: hash, page: null }, { project: 'garden', history: hash, page: null },
  ])
  assert.deepEqual(versionsLinkedIn(`mail me@${'abcdef1'}.example or somebody@example.test`).filter(({ history }) => history !== hash), [])
  assert.equal(versionsLinkedIn(Array.from({ length: 40 }, (_, i) => `/?project=garden&history=t${i}`).join(' ')).length, 5)
})

test('a linked version is made ahead of the click, one document at a time, the page it links to after its document', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'linked-versions-'))
  t.after(async () => { await store.closeProjectStore(); rmSync(root, { recursive: true, force: true }) })
  await store.initProjectStore(join(root, 'projects'))
  await store.createProject({ name: 'garden', documentRoots: ['paper.tex', 'extra.tex'].map(path => ({ path, format: 'svg' })) })
  await store.updateProject('garden', { targets: [{ texBase: 'paper', mainFile: 'paper.tex', pages: 3 }, { texBase: 'extra', mainFile: 'extra.tex', pages: 4 }] })
  const repo = join(store.projectDir('garden'), 'shadow-repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'fixture')
  writeFileSync(join(repo, 'paper.tex'), 'old\n'); git('add', '-A'); git('commit', '-m', 'old')
  const hash = git('rev-parse', 'HEAD'), hash7 = hash.slice(0, 7), blob = git('rev-parse', 'HEAD:paper.tex')

  const made = [], warnings = []
  let running = 0, asked = 0
  const make = async (...what) => { assert.equal(++running, 1, 'one at a time'); await new Promise(done => setTimeout(done, 5)); running--; made.push(what.slice(2).join(' ')) }
  const linked = createLinkedVersions({
    readTags: async () => { asked++; return { tags: [{ name: 'before-cut', named: false, commit: hash, at: 1, changes: { 'paper.tex': blob.slice(0, 12) } }] } },
    makeTarget: (project, at, texBase) => { assert.deepEqual([project, at], ['garden', hash7]); return make(project, at, texBase) },
    makePage: (project, at, page, texBase) => make(project, at, texBase, page),
    log: { warn: message => warnings.push(message) },
  })
  assert.equal(linked.known('garden', 'before-cut'), null)
  linked.prepare('/?project=garden&history=before-cut&page=5')
  await linked.prepare('see /?project=garden&history=before-cut&page=5 again')
  assert.deepEqual(made.slice(0, 3), ['paper', 'extra', 'extra 2'], 'page 5 of the canvas is the second of the second document')
  assert.equal(linked.known('garden', 'before-cut').hash, hash)
  assert.ok(linked.known('garden', 'before-cut').timestamp > 1_000_000_000_000)

  made.length = 0; asked = 0
  await linked.prepare(`garden@${hash7}`)
  assert.deepEqual([made, asked], [['paper', 'extra'], 0], 'a build needs no other machine')
  made.length = 0
  await linked.prepare('/?project=garden&history=never-was /?project=nowhere&history=abc')
  assert.deepEqual([made, warnings], [[], []])
})
