import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { configuredBuildExecutorCommand } from './build-executor-up.mjs'

const settings = {
  identityFile: '/private/cluster key',
  imac: {
    host: 'serving-mac.example',
    checkout: "/path/to/owner's checkout",
    configDir: '/path/to/server config',
    node: '/bin/echo',
    sshBin: '/path/to/ssh-bin',
    serverUrl: 'http://127.0.0.1:5176',
  },
  cluster: {
    host: 'account@compute.example',
    checkout: '/path/to/cluster main',
    scratch: '/path/to/scratch',
    rsyncPort: 17712,
    partition: 'cpu-partition',
    minutes: 60,
  },
}

test('configured launcher forwards one identity with a terminal and preserves quoted paths', () => {
  const args = configuredBuildExecutorCommand(settings)
  assert.deepEqual(args.slice(4, -1), [
    settings.identityFile, '-A', '-tt', '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', '--', settings.imac.host,
  ])
  const output = execFileSync('/bin/sh', ['-c', args.at(-1)], { encoding: 'utf8' })
  assert.equal(output.trim(), "/path/to/owner's checkout/cli/tlda.mjs build-executor up account@compute.example /path/to/cluster main /path/to/scratch 17712 cpu-partition 60 --server http://127.0.0.1:5176")
})

test('configured launcher rejects nonlocal iMac URLs and incomplete cluster settings', () => {
  assert.throws(() => configuredBuildExecutorCommand({
    ...settings, imac: { ...settings.imac, serverUrl: 'http://other.example:5176' },
  }), /loopback/)
  assert.throws(() => configuredBuildExecutorCommand({
    ...settings, cluster: { ...settings.cluster, scratch: undefined },
  }), /cluster-scratch/)
  assert.throws(() => configuredBuildExecutorCommand({
    ...settings, identityFile: '-agent',
  }), /identityFile/)
})
