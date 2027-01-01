import test from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import { createServer } from 'node:http'

async function listen(app) {
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

test('recognize capability and reading against a stand-in MyScript service', async (t) => {
  const seen = []
  const upstream = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(body || '{}') })
      res.writeHead(200, { 'Content-Type': 'application/x-latex' })
      res.end('x^2')
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const prev = { ...process.env }
  process.env.MYSCRIPT_APP_KEY = 'test-app-key'
  process.env.MYSCRIPT_HMAC_KEY = 'test-hmac-key'
  process.env.MYSCRIPT_API_URL = `http://127.0.0.1:${upstream.address().port}/batch`
  t.after(async () => {
    Object.assign(process.env, prev)
    delete process.env.MYSCRIPT_API_URL
    upstream.close()
  })

  const { default: recognizeRoutes, recognizeConfigured } = await import(`./recognize.mjs?standin=${Date.now()}`)
  assert.equal(recognizeConfigured({}), false)
  assert.equal(recognizeConfigured({ MYSCRIPT_APP_KEY: 'a' }), false)
  assert.equal(recognizeConfigured({ MYSCRIPT_APP_KEY: 'a', MYSCRIPT_HMAC_KEY: 'b' }), true)

  const app = express()
  app.use(express.json())
  app.use('/api/recognize', recognizeRoutes)
  const { server, base } = await listen(app)
  t.after(() => server.close())

  const capability = await fetch(`${base}/api/recognize`).then(r => r.json())
  assert.deepEqual(capability, { ok: true, available: true })

  const result = await fetch(`${base}/api/recognize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ strokes: [{ x: [0, 10], y: [0, 10], t: [0, 16] }], width: 100, height: 50 }),
  }).then(r => r.json())
  assert.equal(result.latex, 'x^2')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].headers.applicationkey, 'test-app-key')
  assert.match(seen[0].headers.hmac, /^[0-9a-f]{128}$/)
  assert.equal(seen[0].body.contentType, 'Math')

  delete process.env.MYSCRIPT_APP_KEY
  const unavailable = await fetch(`${base}/api/recognize`).then(r => r.json())
  assert.deepEqual(unavailable, { ok: true, available: false })
  const refused = await fetch(`${base}/api/recognize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ strokes: [{ x: [0], y: [0], t: [0] }] }),
  })
  assert.equal(refused.status, 503)
  assert.equal(seen.length, 1, 'nothing is sent to the service without a key')
})
