import assert from 'node:assert/strict'
import test from 'node:test'

import { isPriorFinalSuffixEcho, normalizeTranscriptText, reclaimVoiceInterim, trimSubmittedPrefixFromDeepgramText } from '../src/voice-indicator.mjs'

test('drops a final that only repeats the suffix of the preceding final', () => {
  assert.equal(isPriorFinalSuffixEcho('on the quotient', 'quotient', false), true)
})

test('reclaims voice-painted interim from a re-partitioned textarea tail', () => {
  assert.deepEqual(
    reclaimVoiceInterim(
      'Good. Here are a couple of notes to start with, say, the project tab,',
      'the project tab',
    ),
    {
      left: 'Good. Here are a couple of notes to start with, say, ',
      staleLen: 'the project tab,'.length,
    },
  )
})

test('keeps revised and newly-interimmed finals', () => {
  assert.equal(isPriorFinalSuffixEcho('very', 'very', true), false)
  assert.equal(isPriorFinalSuffixEcho('', 'quotient', false), false)
  assert.equal(isPriorFinalSuffixEcho('on the quotient', 'new words', false), false)
})

test('keeps a corrected carried word without repeating the submitted suffix', () => {
  assert.deepEqual(
    trimSubmittedPrefixFromDeepgramText(
      'possible. This title is too long. Can you shorten?',
      normalizeTranscriptText("Okay. Well, this couldn't beThis title is too long. Can you shorten?"),
    ),
    { text: 'possible.', droppedWords: 8 },
  )
})

test('keeping a command ending still removes an old prefix or a pure echo', () => {
  const trim = text => trimSubmittedPrefixFromDeepgramText(text, 'First bed, send.', { keepRepeatedEnding: true })
  assert.deepEqual(trim('Second bed, send.'), { text: 'Second bed, send.', droppedWords: 0 })
  assert.deepEqual(trim('Bed, send. Second bed, send.'), { text: 'Second bed, send.', droppedWords: 2 })
  assert.deepEqual(trim('Bed, send.'), { text: '', droppedWords: 2 })
})

test('removes a submitted prefix from a carried continuation', () => {
  assert.deepEqual(
    trimSubmittedPrefixFromDeepgramText('world, new words', 'hello world'),
    { text: 'new words', droppedWords: 1 },
  )
})

test('removes submitted message carryover before next-message text', () => {
  assert.deepEqual(
    trimSubmittedPrefixFromDeepgramText('Okay, previous message new message words', 'Okay, previous message'),
    { text: 'new message words', droppedWords: 3 },
  )
})

test('drops a pure submitted message carryover', () => {
  assert.deepEqual(
    trimSubmittedPrefixFromDeepgramText('Okay, previous message.', 'Okay, previous message'),
    { text: '', droppedWords: 3 },
  )
})
