import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const source = name => fs.readFileSync(new URL(name, import.meta.url), 'utf8')

test('exactly one Git source manager watches the folders, in the papers\' part', () => {
  const papers = source('./papers-process.mjs')
  assert.equal((papers.match(/createGitSyncManager\s*\(/g) || []).length, 1)
  for (const other of [source('./agents-process.mjs'), source('../bin/fleet-daemon.mjs')]) {
    assert.doesNotMatch(other, /createGitSyncManager\s*\(/)
  }
  // The agents' part has one that only reads the list of links.
  const client = source('./papers-client.mjs')
  assert.equal((client.match(/createGitSyncManager\s*\(/g) || []).length, 1)
  assert.doesNotMatch(client, /reader\.(?:sync|bindSource|unbindSource|submit)/)
  for (const text of [papers, client]) {
    assert.doesNotMatch(text, /createGitSourceManager|\bgitSources\b/)
    assert.doesNotMatch(text, /afterMirror\s*:/)
  }
})
