import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  closeProjectStore,
  createProject,
  initProjectStore,
  projectDir,
  sourceDir,
} from '../server/lib/project-store.mjs'
import { closeAllRooms, initSyncRooms } from '../server/lib/sync-rooms.mjs'
import { sourceTextSpanToPdfSpans } from '../server/lib/synctex-query.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function synctex(inputPath, xs) {
  const sp = n => Math.round(n * 65536)
  return gzipSync([
    'SyncTeX Version:1',
    `Input:1:${inputPath}`,
    'Unit:1',
    'Magnification:1000',
    '{1',
    ...xs.map(x => `x1,1:${sp(x)},${sp(100)}`),
    '}',
    '',
  ].join('\n'))
}

function seedArtifacts(dir, inputPath, xs) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'main.dvi'), 'fixture')
  writeFileSync(join(dir, 'main.synctex.gz'), synctex(inputPath, xs))
  writeFileSync(join(dir, 'main-lookup.json'), JSON.stringify({
    meta: { version: 2 },
    lines: { 1: { page: 1, x: xs[0], y: 100 } },
  }))
}

test('a span is placed on the version it was asked about', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-version-span-'))
  const projects = join(root, 'projects')

  t.after(async () => {
    closeAllRooms()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })

  await initProjectStore(projects)
  initSyncRooms(projects)
  createProject({ name: 'span-fixture', mainFile: 'main.tex', format: 'svg' })

  const currentSource = 'alpha newword gamma\n'
  const historicalSource = 'alpha oldword gamma\n'
  const currentDir = sourceDir('span-fixture')
  writeFileSync(join(currentDir, 'main.tex'), currentSource)
  seedArtifacts(currentDir, join(currentDir, 'main.tex'), [100, 130, 190, 250])

  const repo = join(projectDir('span-fixture'), 'shadow-repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'span-test@example.invalid'])
  git(repo, ['config', 'user.name', 'span test'])
  writeFileSync(join(repo, 'main.tex'), historicalSource)
  git(repo, ['add', 'main.tex'])
  git(repo, ['commit', '-m', 'historical'])
  const hash7 = git(repo, ['rev-parse', '--short=7', 'HEAD'])

  const historicalDir = join(projectDir('span-fixture'), 'history', `shadow-${hash7}`)
  seedArtifacts(historicalDir, join(root, 'historical-checkout', 'main.tex'), [200, 240, 300, 380])

  const currentGeometry = await sourceTextSpanToPdfSpans(
    'span-fixture', 'main.tex', currentSource.split('\n'),
    { startLine: 1, startCol: 6, endLine: 1, endCol: 13 },
    { texBase: 'main' },
  )
  const historicalGeometry = await sourceTextSpanToPdfSpans(
    'span-fixture', 'main.tex', historicalSource.split('\n'),
    { startLine: 1, startCol: 6, endLine: 1, endCol: 13 },
    { texBase: 'main', version: hash7 },
  )
  assert.ok(currentGeometry?.pdfSpans.length)
  assert.ok(historicalGeometry?.pdfSpans.length)
  assert.notEqual(currentGeometry.pdfSpans[0].xStart, historicalGeometry.pdfSpans[0].xStart)
})

test('a paragraph spanning a page break retains the page of every selected baseline', async () => {
  const geometry = await sourceTextSpanToPdfSpans('paper', 'intro.tex', ['one two three four'], {
    startLine: 1, startCol: 0, endLine: 1, endCol: 18,
  }, {
    texBase: 'main',
    synctexData: {
      inputMap: new Map([[1, '/source/intro.tex']]),
      records: [
        { inputId: 1, line: 1, page: 2, x: 101, y: 80 },
        { inputId: 1, line: 1, page: 3, x: 59, y: 80 },
      ],
    },
  })
  assert.deepEqual(geometry.pdfSpans.map(s => [s.page, s.xStart, s.xEnd]), [[2, 101, 101], [3, 59, 59]])
})
