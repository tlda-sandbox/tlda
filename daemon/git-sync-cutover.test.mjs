import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const fleetDaemon = fs.readFileSync(new URL('../bin/fleet-daemon.mjs', import.meta.url), 'utf8')

const papers = fs.readFileSync(new URL('./papers-process.mjs', import.meta.url), 'utf8')

test('exactly one Git source manager watches the folders, in the process for papers', () => {
  assert.equal((fleetDaemon.match(/createGitSyncManager\s*\(/g) || []).length, 0)
  assert.equal((fleetDaemon.match(/createPapers\s*\(/g) || []).length, 1)
  assert.equal((papers.match(/createGitSyncManager\s*\(/g) || []).length, 1)
  assert.doesNotMatch(fleetDaemon, /createGitSourceManager|\bgitSources\b/)
  assert.doesNotMatch(fleetDaemon, /afterMirror\s*:/)
})
