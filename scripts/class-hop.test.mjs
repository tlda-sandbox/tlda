import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import tls from 'node:tls'
import { createEdgeHop, createOriginHop } from './class-hop.mjs'

function makeSelfSignedCert(dir, name, cn) {
  const keyFile = join(dir, `${name}.key.pem`)
  const certFile = join(dir, `${name}.cert.pem`)
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyFile, '-out', certFile, '-days', '7', '-nodes',
    '-subj', `/CN=${cn}`,
  ], { stdio: 'ignore' })
  return {
    key: readFileSync(keyFile, 'utf8'),
    cert: readFileSync(certFile, 'utf8'),
  }
}

async function waitUntil(fn, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await new Promise(r => setTimeout(r, 25))
  }
  return false
}

function httpsGetThroughHop(port, path, caCert, servername) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1',
      port,
      path,
      ca: [caCert],
      servername,
      checkServerIdentity: () => undefined,
      agent: false,
    }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('class-hop passes end-to-end sealed TLS for 60 concurrent connections, rejects wrong mTLS certs, logs counts only, and recovers from edge restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'class-hop-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Separate certs: edge mTLS, origin mTLS, rogue mTLS, and the origin HTTPS server's own TLS key (never given to edge).
  const edgeCreds = makeSelfSignedCert(dir, 'edge', 'class-hop-edge')
  const originCreds = makeSelfSignedCert(dir, 'origin', 'class-hop-origin')
  const rogueCreds = makeSelfSignedCert(dir, 'rogue', 'rogue-client')
  const targetTls = makeSelfSignedCert(dir, 'target', 'class.example.test')

  // Real HTTPS + raw bidirectional TLS target on origin (edge NEVER sees targetTls.key).
  const targetServer = https.createServer({ key: targetTls.key, cert: targetTls.cert }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(`ok:${req.url}`)
  })
  await new Promise(resolve => targetServer.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => targetServer.close(resolve)))
  const targetPort = targetServer.address().port

  const logs = []
  const log = line => logs.push(line)

  let edge = createEdgeHop({
    publicPort: 0,
    publicHost: '127.0.0.1',
    tunnelPort: 0,
    tunnelHost: '127.0.0.1',
    key: edgeCreds.key,
    cert: edgeCreds.cert,
    peerCert: originCreds.cert,
    holdMs: 3_000,
    pingIntervalMs: 5_000,
    statsIntervalMs: 0,
    log,
  })
  const ports = await edge.listen()
  t.after(async () => { await edge.close() })

  const origin = createOriginHop({
    edgeHost: '127.0.0.1',
    edgePort: ports.tunnelPort,
    targetHost: '127.0.0.1',
    targetPort,
    key: originCreds.key,
    cert: originCreds.cert,
    peerCert: edgeCreds.cert,
    poolSize: 4,
    pingIntervalMs: 5_000,
    statsIntervalMs: 0,
    reconnectMinMs: 100,
    reconnectMaxMs: 300,
    log,
  })
  origin.start()
  t.after(async () => { await origin.close() })

  assert.equal(await waitUntil(() => edge.tunnelCount === 4 && origin.tunnelCount === 4), true, 'all 4 mTLS tunnels should connect')

  // 1. Rogue client cert on the tunnel port must be rejected (in TLS 1.3 the
  //    server's fatal alert arrives right after the client's handshake turn).
  const rogueClosed = await new Promise((resolve) => {
    const s = tls.connect({
      host: '127.0.0.1',
      port: ports.tunnelPort,
      key: rogueCreds.key,
      cert: rogueCreds.cert,
      ca: [edgeCreds.cert],
      checkServerIdentity: () => undefined,
    })
    const timer = setTimeout(() => { s.destroy(); resolve(false) }, 2_000)
    const done = () => { clearTimeout(timer); resolve(true) }
    s.on('error', done)
    s.on('close', done)
    s.on('secureConnect', () => { s.write(Buffer.from([7, 0, 0, 0, 0, 0, 0, 0, 0])) })
  })
  assert.equal(rogueClosed, true, 'rogue mTLS certificate must be closed by edge')
  assert.equal(edge.tunnelCount, 4, 'rogue connection must not join tunnel pool')
  assert.ok(edge.stats.rejectedTunnels >= 1, 'edge must count rejected rogue tunnel')

  // 2. 60 concurrent end-to-end sealed HTTPS requests through the hop.
  const replies = await Promise.all(
    Array.from({ length: 60 }, (_, i) => httpsGetThroughHop(ports.publicPort, `/secret-student-${i}`, targetTls.cert, 'class.example.test')),
  )
  assert.equal(replies.length, 60)
  for (let i = 0; i < 60; i++) {
    assert.equal(replies[i].status, 200)
    assert.equal(replies[i].body, `ok:/secret-student-${i}`)
  }

  // 3. Edge logs must never contain SNI, request paths, or payload data — counts only.
  const joinedLogs = logs.join('\n')
  assert.doesNotMatch(joinedLogs, /secret-student|class\.example\.test/)

  // 4. Mid-session edge restart: shut down edge and bring up a fresh edge on the same tunnel port.
  const savedTunnelPort = ports.tunnelPort
  const savedPublicPort = ports.publicPort
  await edge.close()
  assert.equal(await waitUntil(() => origin.tunnelCount === 0), true, 'origin should notice edge disconnect')

  edge = createEdgeHop({
    publicPort: savedPublicPort,
    publicHost: '127.0.0.1',
    tunnelPort: savedTunnelPort,
    tunnelHost: '127.0.0.1',
    key: edgeCreds.key,
    cert: edgeCreds.cert,
    peerCert: originCreds.cert,
    holdMs: 3_000,
    pingIntervalMs: 5_000,
    statsIntervalMs: 0,
    log,
  })
  await edge.listen()
  assert.equal(await waitUntil(() => edge.tunnelCount === 4 && origin.tunnelCount === 4, 10_000), true, 'origin must automatically reconnect all 4 tunnels after edge restart')

  const afterBounce = await httpsGetThroughHop(savedPublicPort, '/after-restart', targetTls.cert, 'class.example.test')
  assert.equal(afterBounce.status, 200)
  assert.equal(afterBounce.body, 'ok:/after-restart')
})
