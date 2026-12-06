import test from 'node:test'
import assert from 'node:assert/strict'
import { scanLines, scanPublicSurface } from './check-public-hygiene.mjs'

test('scanPublicSurface passes on current public release surface', () => {
  const { filesScanned, findings } = scanPublicSurface()
  assert.ok(filesScanned > 0)
  assert.deepEqual(findings, [], `Unexpected public-hygiene findings: ${JSON.stringify(findings, null, 2)}`)
})

test('counterfactual: detects personal paths, tailnet hosts, credentials, and private markers', () => {
  // Assemble synthetic test patterns dynamically so static repository scanners
  // do not mistake test inputs for real leaks.
  const personalPath = ['', 'Users', 'alice_real', 'secret-repo'].join('/')
  const tailnetHost = ['box', 'alpha-beta', 'ts', 'net'].join('.')
  const fakeToken = 'gh' + 'p_' + '123456789012345678901234567890123456'
  const privateDir = ['deploy', 'teaching', 'authority'].join('-')
  const bad = [
    `path = ${personalPath}`,
    `host = https://${tailnetHost}/`,
    `token = ${fakeToken}`,
    `COPY ${privateDir}/ /opt/tlda/`,
  ].join('\n')
  const findings = scanLines(bad, 'example.md')
  const kinds = new Set(findings.map(f => f.kind))
  assert.ok(kinds.has('personal-path'))
  assert.ok(kinds.has('tailnet-host'))
  assert.ok(kinds.has('credential'))
  assert.ok(kinds.has('private-marker'))
})

test('allows documented placeholder paths and tailnets', () => {
  const placeholderPath = ['', 'Users', 'you', 'paper'].join('/')
  const placeholderHost1 = ['tlda', 'example-tailnet', 'ts', 'net'].join('.')
  const placeholderHost2 = ['tlda', 'your-tailnet', 'ts', 'net'].join('.')
  const ok = [
    `cd ${placeholderPath}`,
    `url = https://${placeholderHost1}/`,
    `url2 = https://${placeholderHost2}/`,
  ].join('\n')
  assert.deepEqual(scanLines(ok, 'README.md'), [])
})
