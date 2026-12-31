import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

// The function itself, out of a module that needs a browser to load.
const source = readFileSync(new URL('../src/voice.mjs', import.meta.url), 'utf8')
const start = source.indexOf('export function wordsNotYetWritten')
const body = source.slice(start, source.indexOf('\n}\n', start) + 3).replace('export ', '')
const wordsNotYetWritten = runInNewContext(`${body}; wordsNotYetWritten`, {
  normalizeDeepgramText: text => text.toLowerCase().replace(/[^\p{L}\p{N}'\s]+/gu, ' ').replace(/\s+/g, ' ').trim(),
})

test('only the words that were missing are added to the message they were said into', () => {
  assert.equal(wordsNotYetWritten('apples baskets carrots', 3, 'Apples, baskets, carrots, daisies.'), 'daisies.')
  assert.equal(wordsNotYetWritten('Earlier words. apples baskets', 2, 'apples baskets carrots'), 'carrots')
  assert.equal(wordsNotYetWritten('apples baskets carrots', 3, 'apples baskets carrots'), '', 'the same final twice adds nothing')
  assert.equal(wordsNotYetWritten('apple basket', 2, 'apples baskets carrots'), 'carrots', 'heard differently: nothing is written twice')
  assert.equal(wordsNotYetWritten('', 0, 'empties'), 'empties')
})
