// role-status.sh inspects only the listeners declared for its own installed
// role root ($ROLE/bin/role-status.sh). On a split iMac install where testing
// and Preview live in separate roots, a testing-only root has no preview-store
// configuration and must never fail reading one or report Preview's listeners.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const here = import.meta.dirname
const repoRoot = resolve(here, '..', '..')

function makeRoleFixture(t, { roleDirName = 'testing-root', imacEnv = '', previewServerYaml = null } = {}) {
  const base = fs.mkdtempSync(join(tmpdir(), 'role-status-scope-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const root = join(base, roleDirName)
  for (const dir of ['bin', 'config', 'run', 'venv/bin', 'checkout']) {
    fs.mkdirSync(join(root, dir), { recursive: true })
  }
  fs.copyFileSync(join(here, 'role-status.sh'), join(root, 'bin/role-status.sh'))
  fs.chmodSync(join(root, 'bin/role-status.sh'), 0o755)
  fs.symlinkSync(join(repoRoot, 'shared'), join(root, 'checkout/shared'))
  fs.symlinkSync(join(repoRoot, 'node_modules'), join(root, 'checkout/node_modules'))
  fs.writeFileSync(join(root, 'checkout/package.json'), '{"type":"module"}\n')
  if (imacEnv !== null) {
    fs.writeFileSync(join(root, 'config/imac.env'), imacEnv)
  }
  if (previewServerYaml !== null) {
    const previewConfigDir = join(root, 'data/preview-store/config')
    fs.mkdirSync(previewConfigDir, { recursive: true })
    fs.writeFileSync(join(previewConfigDir, 'server.yaml'), previewServerYaml)
  }
  const probeLog = join(base, 'probes.log')
  fs.writeFileSync(
    join(root, 'venv/bin/curl'),
    `#!/bin/sh\nfor last; do :; done\necho "curl:$last" >> '${probeLog}'\necho '{"ok":true}'\n`,
    { mode: 0o755 },
  )
  fs.writeFileSync(
    join(root, 'venv/bin/nc'),
    `#!/bin/sh\nfor last; do :; done\necho "nc:$last" >> '${probeLog}'\nexit 0\n`,
    { mode: 0o755 },
  )
  return { base, root, probeLog }
}

function runStatus(fixture) {
  const result = spawnSync('/bin/sh', [join(fixture.root, 'bin/role-status.sh')], {
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: '/usr/bin:/bin',
      HOME: join(fixture.base, 'unused-home'),
    },
  })
  const probes = fs.existsSync(fixture.probeLog)
    ? fs.readFileSync(fixture.probeLog, 'utf8').trim().split('\n').filter(Boolean)
    : []
  return { ...result, probes }
}

test('split testing root without preview-store config succeeds and checks only owned listeners', t => {
  const fixture = makeRoleFixture(t, {
    roleDirName: 'split-testing-role',
    imacEnv: 'IMAC_ROLE_LISTENERS="testing static executor voice"\nIMAC_FRONT_DOOR_PORT=8443\n',
    previewServerYaml: null,
  })
  fs.writeFileSync(join(fixture.root, 'run/testing.pid'), `${process.pid}\n`)
  fs.writeFileSync(join(fixture.root, 'run/testing.child.pid'), `${process.pid}\n`)

  const result = runStatus(fixture)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /testing: loop live, child live/)
  assert.match(result.stdout, /^testing : up/m)
  assert.match(result.stdout, /^static : up/m)
  assert.match(result.stdout, /^executor : up/m)
  assert.match(result.stdout, /^broker : listening/m)
  assert.match(result.stdout, /^voice : listening/m)
  assert.match(result.stdout, /^front-door : listening on 127\.0\.0\.1:8443$/m)
  assert.doesNotMatch(result.stdout, /^preview :/m)
  assert.doesNotMatch(result.stdout, /^preview-broker :/m)
  assert.deepEqual(result.probes, [
    'curl:http://127.0.0.1:5176/api/health',
    'curl:http://127.0.0.1:5180/',
    'curl:http://127.0.0.1:7711/health',
    'nc:4222',
    'nc:4223',
    'nc:8180',
    'nc:8443',
  ])
})

test('split preview root in classroom mode checks only preview and skips preview-broker and front-door', t => {
  const fixture = makeRoleFixture(t, {
    roleDirName: 'split-preview-role',
    imacEnv: 'IMAC_ROLE_LISTENERS=preview\nIMAC_FRONT_DOOR_PORT=8443\n',
    previewServerYaml: 'serverEntry: classroom\nclassroomCourseUrl: https://course.example/static/\nserveCourseContent: false\n',
  })

  const result = runStatus(fixture)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^preview : up/m)
  assert.doesNotMatch(result.stdout, /^testing :/m)
  assert.doesNotMatch(result.stdout, /^static :/m)
  assert.doesNotMatch(result.stdout, /^executor :/m)
  assert.doesNotMatch(result.stdout, /^broker :/m)
  assert.doesNotMatch(result.stdout, /^preview-broker :/m)
  assert.doesNotMatch(result.stdout, /^voice :/m)
  assert.doesNotMatch(result.stdout, /^front-door :/m)
  assert.deepEqual(result.probes, ['curl:http://127.0.0.1:5179/api/health'])
})

test('split preview root with preview broker declared checks preview and preview-broker', t => {
  const fixture = makeRoleFixture(t, {
    roleDirName: 'split-preview-broker-role',
    imacEnv: 'IMAC_ROLE_LISTENERS=preview\n',
    previewServerYaml: [
      'broker:',
      '  url: nats://127.0.0.1:4224',
      '  maxBytes: 1048576',
      '  maxAge: 24h',
      '  duplicateWindow: 2m',
      '  ackWait: 30s',
      '  clientWebsocketUrl: ws://127.0.0.1:4225',
      '  user: tlda-server',
      '  passwordEnv: TLDA_BROKER_PASSWORD',
      '',
    ].join('\n'),
  })

  const result = runStatus(fixture)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^preview : up/m)
  assert.match(result.stdout, /^preview-broker : listening/m)
  assert.doesNotMatch(result.stdout, /^testing :/m)
  assert.doesNotMatch(result.stdout, /^broker :/m)
  assert.deepEqual(result.probes, [
    'curl:http://127.0.0.1:5179/api/health',
    'nc:4224',
    'nc:4225',
  ])
})

test('pre-split root without IMAC_ROLE_LISTENERS checks the full default listener set', t => {
  const fixture = makeRoleFixture(t, {
    roleDirName: 'pre-split-role',
    imacEnv: '',
    previewServerYaml: '{}\n',
  })

  const result = runStatus(fixture)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  for (const name of ['testing', 'preview', 'static', 'executor', 'broker', 'voice']) {
    assert.match(result.stdout, new RegExp(`^${name} :`, 'm'))
  }
  assert.doesNotMatch(result.stdout, /^preview-broker :/m)
  assert.doesNotMatch(result.stdout, /^front-door :/m)
})

test('invalid or duplicate IMAC_ROLE_LISTENERS fails closed before probing listeners', t => {
  const unknown = makeRoleFixture(t, {
    imacEnv: 'IMAC_ROLE_LISTENERS="testing unknown"\n',
  })
  const unknownResult = runStatus(unknown)
  assert.equal(unknownResult.status, 1)
  assert.match(unknownResult.stderr, /names unknown listener 'unknown'/)
  assert.deepEqual(unknownResult.probes, [])

  const duplicate = makeRoleFixture(t, {
    imacEnv: 'IMAC_ROLE_LISTENERS="testing testing"\n',
  })
  const duplicateResult = runStatus(duplicate)
  assert.equal(duplicateResult.status, 1)
  assert.match(duplicateResult.stderr, /names 'testing' twice/)
  assert.deepEqual(duplicateResult.probes, [])
})
