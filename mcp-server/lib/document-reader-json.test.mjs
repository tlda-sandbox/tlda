import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { tldaFetch } from '../../shared/http-client.mjs'
import { createDocumentReader } from './document-reader.mjs'

test('ref reads a JSON file of a project, such as a Lean check’s record, as it is written', async t => {
  const record = '{\n  "version": 1,\n  "ok": true,\n  "endpoints": [\n    { "label": "thm:bound" }\n  ]\n}\n'
  const server = createServer((request, response) => {
    const source = request.url.startsWith('/api/projects/beds/source/')
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'x-tlda-source-revision': 'a'.repeat(40) })
    response.end(source ? record : JSON.stringify({ name: 'beds', mainFile: 'main.tex', documentRoots: [{ path: 'main.tex', format: 'svg' }] }))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise(done => server.close(done)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const reader = createDocumentReader({ serverFetch: (url, options = {}) => tldaFetch(url, { ...options, server: origin }), serverUrl: origin })
  const result = await reader.readSource({ project: 'beds', file: 'checks/Main.lean.lean-check.json' })
  assert.ok(!result.isError, result.content?.[0]?.text)
  assert.match(result.content[0].text, /lines 1–\d+ of \d+[\s\S]*1: \{\n2: {3}"version": 1,[\s\S]*5: {5}\{ "label": "thm:bound" \}/)
})
