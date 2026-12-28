import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import historyRoutes from '../server/routes/history.mjs'
import * as store from '../server/lib/project-store.mjs'

const font = readFileSync(new URL('./fixtures/history-test-advance.woff2', import.meta.url)).toString('base64')
const page = text => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-72 -72 612 792"><style>
@font-face{font-family:Probe;src:url(data:application/x-font-woff2;base64,${font}) format('woff2');}
text.f1 {font-family:Probe;font-size:10px}</style><g id="page">${text.split(' ').map((word, i) => `<text class="f1" x="${i * 40}" y="20">${word}</text>`).join('')}</g></svg>`

test('each document is compared on its rendered pages, whatever became of the source files', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'printed-diff-'))
  let server
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    await store.closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  await store.initProjectStore(join(root, 'projects'))
  const name = 'garden'
  await store.createProject({ name, documentRoots: ['paper.tex', 'letter.tex', 'supplement.tex'].map(path => ({ path, format: 'svg' })) })
  await store.updateProject(name, { targets: [
    { texBase: 'paper', mainFile: 'paper.tex', pages: 2 }, { texBase: 'letter', mainFile: 'letter.tex', pages: 1 }, { texBase: 'supplement', mainFile: 'supplement.tex', pages: 1 },
  ] })
  const repo = join(store.projectDir(name), 'shadow-repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'fixture')
  // The old version kept its text in paper.tex and had no supplement.
  for (const file of ['paper.tex', 'letter.tex']) { writeFileSync(join(repo, file), 'old\n'); git('add', file) }
  git('commit', '-m', 'old')
  const version = git('rev-parse', 'HEAD')
  const old = join(store.projectDir(name), 'history', `shadow-${version.slice(0, 7)}`), now = store.outputDir(name)
  mkdirSync(old, { recursive: true }); mkdirSync(now, { recursive: true })
  const write = (dir, texBase, ...texts) => {
    writeFileSync(join(dir, `${texBase}.dvi`), 'dvi')
    texts.forEach((text, i) => writeFileSync(join(dir, `${texBase}-page-${i + 1}.svg`), page(text)))
  }
  for (const [texBase, pages] of [['paper', 1], ['letter', 1]]) {
    // What marks an old build as complete, so that none is started here.
    writeFileSync(join(old, `${texBase}.synctex.gz`), '')
    writeFileSync(join(old, `${texBase}-lookup.json`), JSON.stringify({ meta: { version: 2 }, lines: { 1: { page: 1, x: 0, y: 0 } } }))
    write(old, texBase, texBase === 'paper' ? 'beans peas squash kale' : 'dear neighbour')
    writeFileSync(join(old, `${texBase}.meta.json`), JSON.stringify({ pages }))
  }
  write(now, 'paper', 'beans peas', 'marrow kale')
  write(now, 'letter', 'dear gardener')
  write(now, 'supplement', 'seed list')

  const app = express()
  app.use('/api/projects/:name/history', historyRoutes)
  server = app.listen(0, '127.0.0.1')
  await new Promise(resolve => server.once('listening', resolve))
  const get = async (target, at = version) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${name}/history/printed-diff?version=${at}&target=${target}`)
    return { status: response.status, body: await response.json() }
  }

  const paper = await get('paper')
  assert.equal(paper.status, 200, JSON.stringify(paper.body))
  const places = side => side.marks.map(({ page, x, w }) => [page, Math.round(x * 612 - 72), Math.round(w * 612)])
  // "squash" became "marrow", on a page of its own; "kale" only moved.
  assert.deepEqual([places(paper.body.historical), places(paper.body.current)], [[[1, 80, 30]], [[2, 0, 30]]])
  assert.equal(paper.body.historical.first, 1)
  assert.deepEqual(paper.body.current.pages, ['beans peas', 'marrow kale'].map(text => createHash('sha256').update(page(text)).digest('hex')))

  const letter = await get('letter')
  assert.equal(letter.body.historical.first, 2, 'the old column has one page of the paper above the letter')
  assert.deepEqual([places(letter.body.historical), places(letter.body.current)], [[[1, 40, 45]], [[1, 40, 40]]])

  assert.deepEqual(await get('supplement'), { status: 200, body: { absent: true } })
  assert.equal((await get('index')).status, 404)
  assert.equal((await get('paper', 'HEAD')).status, 400)
})
