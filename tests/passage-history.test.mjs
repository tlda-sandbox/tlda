import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { readPassageHistory } from '../daemon/passage-history.mjs'
import { parseSourceCommitTrailer } from '../shared/build-tree-trailers.mjs'
import { createDocumentReader } from '../mcp-server/lib/document-reader.mjs'
import { SOURCE_TOOL } from '../mcp-server/lib/document-tools.mjs'
import { tldaFetch } from '../shared/http-client.mjs'

// Run on an isolated copy with its original publication and tags. The case
// names a statement with a following proof and a recorded saved revision.
// TLDA_PASSAGE_CASE is JSON { dir, target, file, ref, preservedCommit }.
const project = process.env.VITE_TLDA_PROVENANCE_PROJECT
const sample = process.env.TLDA_PASSAGE_CASE && JSON.parse(process.env.TLDA_PASSAGE_CASE)
const manifest = sample && join(sample.dir, 'manifest.json')

test('ref only offers provenance in an opted-in preview', async () => {
  const { include, target } = SOURCE_TOOL.inputSchema.properties
  assert.deepEqual(include.enum, project ? ['location', 'source', 'provenance'] : ['location', 'source'])
  assert.equal(include.description.includes('provenance'), !!project)
  assert.equal(target.description.includes('passage history'), !!project)
  const reader = createDocumentReader({ serverFetch: () => assert.fail('must refuse before lookup') })
  const result = await reader.readSource({ project: (project || 'example') + '-other', include: 'provenance' })
  assert.ok(result.isError)
  assert.match(result.content[0].text, /limited to the selected preview project/)
})

test('passage lookup refuses unpinned and non-project addresses before opening a checkout', async () => {
  const args = { file: 'chapter.tex', line: 1, revision: 'HEAD' }
  await assert.rejects(readPassageHistory(null, args), /Invalid passage address/)
  await assert.rejects(readPassageHistory(null, { ...args, revision: '1'.repeat(40), file: '../chapter.tex' }), /Invalid passage address/)
})

test('the rendered statement and its proof keep separate exact history across a re-root', { skip: !sample }, async () => {
  const { dir, target, file, ref, preservedCommit } = sample
  const root = join(dir, 'projects', project)
  const map = JSON.parse(readFileSync(join(root, 'output', `${target}-source-map.json`), 'utf8'))
  const { input, sourceRevision } = map.publication
  const git = (...args) => execFileSync('git', args, { cwd: join(root, '.source-lifecycle/git'), encoding: 'utf8' })
  const revision = parseSourceCommitTrailer(git('show', '-s', '--format=%B', sourceRevision))
  const text = git('show', `${input}:${file}`)
  const fileHash = createHash('sha256').update(text).digest('hex')
  const read = (line, tiedLines = [], overrides = {}) =>
    readPassageHistory(join(dir, 'checkout'), { file, fileHash, revision, line, tiedLines, ...overrides })
  const lines = text.split('\n')
  const line = lines.findIndex(s => s.includes(`\\label{${ref}}`)) + 1
  const page = map.labels.find(l => l.label === ref).page
  const rows = map.pages[page].filter(r => r.file === file)
  const tied = rows.filter(r => r.y === rows.find(other => other.line === line)?.y).map(r => r.line)
  assert.ok(tied.length > 1)
  const { passages } = await read(tied[0], tied.slice(1))
  assert.deepEqual(passages.map(p => p.type), ['statement', 'proof'])
  for (const p of passages) {
    const bytes = lines.slice(p.startLine - 1, p.endLine).join('\n')
    assert.equal(p.sha256, createHash('sha256').update(bytes).digest('hex'))
    assert.ok(p.preserved.some(c => c.commit === preservedCommit && c.overleaf))
    assert.ok(p.checkout.length && !p.checkout.some(c => c.commit === preservedCommit))
  }
  await assert.rejects(read(line, [passages[1].startLine]), /Ambiguous position/)
  await assert.rejects(read(line, [], { fileHash: '0'.repeat(64) }), /differ/)
  const repeated = lines.findIndex(s => s === '\\newpage' && lines.lastIndexOf(s) !== lines.indexOf(s)) + 1
  assert.ok(repeated)
  assert.match((await read(repeated)).passages[0].unavailable, /more than once/)
  const blank = lines.findIndex(s => !s.trim()) + 1
  assert.match((await read(blank)).passages[0].unavailable, /No bounded source passage/)
})

test('only the preview project serves history and ref must explicitly request it', { skip: !manifest || !existsSync(manifest) }, async () => {
  const { target, file, ref, preservedCommit } = sample
  const { base: server, tokens, sandbox, realFleet } = JSON.parse(readFileSync(manifest, 'utf8'))
  const token = tokens?.read
  assert.ok(server && token && sandbox && !realFleet)
  const serverFetch = (path, opts) => tldaFetch(path, { ...opts, server, token })
  const reader = createDocumentReader({ serverFetch })
  const args = { project, ref, target, file }
  const location = await reader.readSource({ ...args, include: 'location' })
  const address = JSON.parse(location.content[0].text)
  assert.equal(address.compiledPageStatus, 'verified')
  assert.equal(address.passages, undefined)
  const result = await reader.readSource({ ...args, include: 'provenance' })
  assert.ok(!result.isError, result.content[0].text)
  assert.equal(result.structuredContent.review.state, 'unknown')
  assert.deepEqual(result.structuredContent.passages.map(p => p.type), ['statement', 'proof'])
  assert.ok(result.structuredContent.passages.every(p => p.preserved.some(m => m.commit === preservedCommit)))
  const point = await reader.readSource({ project, file, target, startLine: address.line, include: 'provenance' })
  assert.deepEqual(point.structuredContent, result.structuredContent)
  const current = await reader.readSource({ ...args, lines: 1 })
  assert.ok(!current.isError && !current.structuredContent?.passages)
  const query = new URLSearchParams({ ...address.producer, target, file, line: address.line, acceptSeq: '0' })
  await assert.rejects(serverFetch(`/api/projects/${encodeURIComponent(project)}/history/passage?${query}`), /does not match revision/)
  await assert.rejects(serverFetch(`/api/projects/${encodeURIComponent(project)}-other/history/passage`), /selected preview project/)
})
