import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { tldaFetch } from '../../shared/http-client.mjs'
import { createDocumentReader } from './document-reader.mjs'

/** The reader with the app's own client, and a server that has these files. */
async function readerWith(t, files) {
  const asked = []
  const server = createServer((request, response) => {
    const file = /^\/api\/projects\/beds\/source\/(.+)$/.exec(request.url)?.[1]
    if (!file) { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ name: 'beds', mainFile: 'main.tex', documentRoots: [{ path: 'main.tex', format: 'svg' }] })); return }
    asked.push(decodeURIComponent(file))
    const content = files[asked.at(-1)]
    response.writeHead(content === undefined ? 404 : 200, { 'content-type': 'application/json; charset=utf-8', 'x-tlda-source-revision': 'a'.repeat(40) })
    response.end(content ?? JSON.stringify({ error: 'No such file in beds' }))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise(done => server.close(done)))
  const origin = `http://127.0.0.1:${server.address().port}`
  return { asked, reader: createDocumentReader({ serverFetch: (url, options = {}) => tldaFetch(url, { ...options, server: origin }), serverUrl: origin }) }
}
const numbered = text => text.split('\n').filter(line => /^\d+:/.test(line))

test('ref reads a file that is JSON as it is written, with one request', async t => {
  const files = {
    'checks/Main.lean.lean-check.json': '{\n  "version": 1,\n  "endpoints": [\n    { "label": "thm:bound" }\n  ]\n}',
    'quoted.txt': '"one\\ntwo"', 'null.json': 'null', 'number.txt': '1.50',
  }
  const { reader, asked } = await readerWith(t, files)
  for (const [file, content] of Object.entries(files)) {
    asked.length = 0
    const result = await reader.readSource({ project: 'beds', file })
    assert.ok(!result.isError, result.content?.[0]?.text)
    assert.deepEqual(numbered(result.content[0].text), content.split('\n').map((line, index) => `${index + 1}: ${line}`), file)
    assert.deepEqual(asked, [file])
  }
})

test('a file that isn’t there is reported with what the server said', async t => {
  const { reader, asked } = await readerWith(t, {})
  const result = await reader.readSource({ project: 'beds', file: 'gone.json' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /couldn't read gone\.json: No such file in beds$/)
  assert.deepEqual(asked, ['gone.json'])
})
