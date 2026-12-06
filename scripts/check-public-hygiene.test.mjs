import test from 'node:test'
import assert from 'node:assert/strict'
import { scanLines, scanPublicSurface } from './check-public-hygiene.mjs'

test('scanPublicSurface passes on current public release surface', () => {
  const { filesScanned, findings } = scanPublicSurface()
  assert.ok(filesScanned > 0)
  assert.deepEqual(findings, [], `Unexpected public-hygiene findings: ${JSON.stringify(findings, null, 2)}`)
})

test('counterfactual: detects personal paths, tailnet hosts, credentials, and private markers', () => {
  const bad = [
    'path = /Users/alice_real/secret-repo',
    'host = https://box.alpha-beta.ts.net/',
    'token = ghp_123456789012345678901234567890123456',
    'COPY deploy-teaching-authority/ /opt/tlda/',
  ].join('\n')
  const findings = scanLines(bad, 'example.md')
  const kinds = new Set(findings.map(f => f.kind))
  assert.ok(kinds.has('personal-path'))
  assert.ok(kinds.has('tailnet-host'))
  assert.ok(kinds.has('credential'))
  assert.ok(kinds.has('private-marker'))
})

test('allows documented placeholder paths and tailnets', () => {
  const ok = [
    'cd /Users/you/paper',
    'url = https://tlda.example-tailnet.ts.net/',
    'url2 = https://tlda.your-tailnet.ts.net/',
  ].join('\n')
  assert.deepEqual(scanLines(ok, 'README.md'), [])
})
