import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileProviderCommand } from '../bin/fence-seatbelt.mjs'

const cloud = os.tmpdir()
const provider = path.join(cloud, 'Provider', 'My Files', '**')
const command = ['zsh', '-lc', 'echo "$@"', 'literal argument']

test('only a writable provider or machine grant opts into download on open', () => {
  for (const roots of [[], ['/work/**'], [cloud + '-other/**']]) {
    assert.equal(fileProviderCommand(command, roots, cloud), command)
  }
  for (const roots of [[provider], ['**']]) {
    const wrapped = fileProviderCommand(command, roots, cloud)
    assert.ok(wrapped.length > command.length)
    assert.deepEqual(wrapped.slice(-command.length), command)
  }
})

test('the harness and its children override an inherited no-download policy', {
  skip: process.platform !== 'darwin',
}, () => {
  const python = '/usr/bin/python3'
  const off = `
import ctypes, os, sys
assert ctypes.CDLL(None).setiopolicy_np(3, 0, 1) == 0
os.execvp(sys.argv[1], sys.argv[1:])
`
  const probe = ['/bin/zsh', '-fc', '"/usr/bin/python3" -IS -c "$1"', 'zsh',
    'import ctypes; print(ctypes.CDLL(None).getiopolicy_np(3, 0) & 3)']
  const inherited = argv => execFileSync(python, ['-IS', '-c', off, ...argv], {
    encoding: 'utf8', timeout: 15000,
  }).trim()
  assert.equal(inherited(probe), '1')
  assert.equal(inherited(fileProviderCommand(probe, [provider], cloud)), '2')
})
