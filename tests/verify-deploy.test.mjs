import assert from 'node:assert/strict'
import test from 'node:test'
import { extractServedAssets, parseLatestRuntimeStamp, shaMatches, verifyDeploy } from '../bin/verify-deploy.mjs'

const SHA = '3ac48c9d6844a702178fc1c2aee804805c54ae8c'
const OTHER_SHA = 'deadbeef00000000000000000000000000000000'

function mockFetch(routes) {
  return async (url) => {
    const path = new URL(url).pathname
    const entry = routes[path]
    if (!entry) return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } })
    return new Response(entry.body, { status: entry.status ?? 200, headers: { 'content-type': entry.type ?? 'application/json' } })
  }
}

const baseRoutes = () => ({
  '/api/build-info': { body: JSON.stringify({ ok: true, gitSha: SHA, sha: SHA, ref: 'main', branch: 'main', dirty: false, builtAt: '2026-12-29T20:25:24.626Z' }) },
  '/api/health': { body: JSON.stringify({ ok: true, store: 'up', broker: 'up', disk: { status: 'ok' }, machines: ['mini:testing'], quietWindow: { active: null } }) },
  '/': { body: '<html><head><link rel="stylesheet" href="/assets/app-abc.css"></head><body><div id="root"></div><script type="module" src="/assets/app-abc.js"></script></body></html>', type: 'text/html' },
  '/assets/app-abc.js': { body: 'console.log(1)', type: 'application/javascript' },
  '/assets/app-abc.css': { body: 'body{}', type: 'text/css' },
})

test('shaMatches enforces exact 40-char match and allows short prefix match', () => {
  assert.equal(shaMatches(SHA, SHA), true)
  assert.equal(shaMatches('3ac48c9d6', SHA), true)
  assert.equal(shaMatches(OTHER_SHA, SHA), false)
  assert.equal(shaMatches('3ac48c9d6', OTHER_SHA), false)
  assert.equal(shaMatches('not-a-sha', SHA), false)
})

test('extractServedAssets and parseLatestRuntimeStamp read exact live formats', () => {
  const html = '<link rel="modulepreload" href="/assets/a-1.js"><link rel="stylesheet" href="/assets/a-1.css"><script src="/assets/b-2.js?v=1"></script><script src="/other/skip.js"></script>'
  assert.deepEqual(extractServedAssets(html), ['/assets/a-1.js', '/assets/a-1.css', '/assets/b-2.js'])
  const log = [
    '2026-12-29T15:00:00Z [daemon] tlda-runtime sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa root=/r/a env=testing',
    '2026-12-29T20:27:36Z [daemon] tlda-runtime sha=3ac48c9d6844a702178fc1c2aee804805c54ae8c root=/Users/skip/work/deploy/testing-releases/3ac48c9d6844a702178fc1c2aee804805c54ae8c env=testing',
    '2026-12-29T20:28:00Z [daemon] heartbeat ok',
  ].join('\n')
  const stamp = parseLatestRuntimeStamp(log)
  assert.equal(stamp?.sha, SHA)
  assert.equal(stamp?.env, 'testing')
})

test('verifyDeploy passes when server, health, daemon, and assets all match expected SHA', async () => {
  const result = await verifyDeploy({
    expectedSha: SHA,
    origin: 'https://example.test',
    fetchImpl: mockFetch(baseRoutes()),
    readlinkImpl: () => `/Users/skip/work/deploy/testing-releases/${SHA}`,
    readFileImpl: () => `2026-12-29T20:27:36Z [daemon] tlda-runtime sha=${SHA} root=/Users/skip/work/deploy/testing-releases/${SHA} env=testing\n`,
    psImpl: () => `55647 1 /opt/homebrew/bin/node --import tsx /Users/skip/work/deploy/testing-current/bin/fleet-daemon.mjs\n`,
    lockLookupImpl: () => ({ file: '/tmp/lock', pid: 55647, installPath: `/Users/skip/work/deploy/testing-releases/${SHA}/bin/fleet-daemon.mjs` }),
    observedAt: '2026-12-29T23:30:00.000Z',
  })
  assert.equal(result.ok, true)
  assert.equal(result.checks.every(c => c.ok), true)
})

test('verifyDeploy fails with inline evidence on wrong SHA, bad health, or HTML SPA fallback for JS asset', async () => {
  const routes = baseRoutes()
  routes['/api/health'] = { body: JSON.stringify({ ok: true, store: 'down', broker: 'up' }) }
  routes['/assets/app-abc.js'] = { body: '<html>spa fallback</html>', type: 'text/html' }
  const result = await verifyDeploy({
    expectedSha: OTHER_SHA,
    origin: 'https://example.test',
    fetchImpl: mockFetch(routes),
    readlinkImpl: () => `/Users/skip/work/deploy/testing-releases/${SHA}`,
    readFileImpl: () => `2026-12-29T20:27:36Z [daemon] tlda-runtime sha=${SHA} root=/Users/skip/work/deploy/testing-releases/${SHA} env=testing\n`,
    psImpl: () => `55647 1 /opt/homebrew/bin/node --import tsx /Users/skip/work/deploy/testing-current/bin/fleet-daemon.mjs\n`,
    lockLookupImpl: () => ({ file: '/tmp/lock', pid: 55647, installPath: `/Users/skip/work/deploy/testing-releases/${SHA}/bin/fleet-daemon.mjs` }),
    observedAt: '2026-12-29T23:30:00.000Z',
  })
  assert.equal(result.ok, false)
  const failed = new Map(result.checks.filter(c => !c.ok).map(c => [c.name, c.detail]))
  assert.match(failed.get('server.build-info') || '', new RegExp(OTHER_SHA))
  assert.match(failed.get('server.build-info') || '', new RegExp(SHA))
  assert.match(failed.get('server.health') || '', /down/)
  assert.match(failed.get('daemon.symlink') || '', new RegExp(SHA))
  assert.match(failed.get('daemon.boot-stamp') || '', new RegExp(SHA))
  assert.match(failed.get('daemon.process') || '', new RegExp(SHA))
  assert.match(failed.get('served.app-assets') || '', /contentType=text\/html/)
})
