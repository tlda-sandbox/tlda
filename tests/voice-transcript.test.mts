import assert from 'node:assert/strict'
import test from 'node:test'
import { appendTranscript, clearTranscript, highlightTranscript, readTranscript } from '../src/voiceTranscript.ts'
import { formatHighlight } from '../mcp-server/format-annotation.mjs'
import { highlightFeedbackFromShape } from '../server/lib/highlight-feedback.mjs'

test('the transcript groups speech by speaker and destination and separates identities', () => {
  const a = 'reader-a'
  const b = 'reader-b'
  clearTranscript(a)
  appendTranscript(a, 'Reader', 'Chat', 'First.')
  appendTranscript(a, 'Reader', 'Chat', 'Second.')
  appendTranscript(a, 'Reader', 'Highlight', 'A comment.')
  appendTranscript(a, 'Guest', 'LiveKit', 'A reaction.')
  const doc = readTranscript(a)
  assert.equal(doc.match(/Reader → Chat/g)?.length, 1)
  assert.match(doc, /First\. Second\.[\s\S]*Reader → Highlight[\s\S]*A comment\.[\s\S]*Guest → LiveKit[\s\S]*A reaction\./)
  assert.equal(readTranscript(b), '')
  appendTranscript(b, 'Reader', 'Transcript', 'Private.')
  assert.doesNotMatch(readTranscript(b), /A reaction/)
  clearTranscript(b)
  assert.equal(readTranscript(b), '')
})

test('redrawing labels both sides of a call interruption with the corrected passage', () => {
  const reader = 'reader'
  clearTranscript(reader)
  const draft = highlightTranscript('shape:first_1')
  const speak = (text: string) => appendTranscript(reader, 'Me', 'Paper / ' + draft.label, text, draft)
  speak('While drawing.')
  appendTranscript(reader, 'Guest', 'Paper / LiveKit', 'Agreed.')
  speak('After lifting.')
  draft.finish(reader, 'The corrected passage', true)
  const doc = readTranscript(reader)
  assert.equal(doc.match(/Highlight “The corrected passage”/g)?.length, 2)
  assert.match(doc, /While drawing\.[\s\S]*Guest → Paper \/ LiveKit[\s\S]*Agreed\.[\s\S]*After lifting\./)
  assert.doesNotMatch(doc, /first/)
  const canceled = highlightTranscript('shape:later')
  appendTranscript(reader, 'Me', canceled.label, 'No thanks.', canceled)
  canceled.finish(reader, '', false)
  assert.match(readTranscript(reader), /later \(discarded\)[\s\S]*No thanks\./)
})

test('the agent sees comments attributed to the same highlight even before text resolves', () => {
  const comments = [{ author: 'Reader', text: 'One', rawTranscript: 'Won' }, { author: 'Guest', text: 'Two' }]
  const feedback = highlightFeedbackFromShape({ id: 'shape:mark', meta: { voiceComments: comments } })
  assert.equal(feedback.shapeId, 'shape:mark')
  assert.match(formatHighlight(feedback), /Reader · One\n  Guest · Two/)
  const text = formatHighlight({ ...feedback, highlightText: 'Year' })
  assert.match(text, /⟦Year⟧\n  Reader · One\n  Guest · Two/)
  assert.doesNotMatch(text, /Won/)
  assert.equal(highlightFeedbackFromShape({ meta: {} }), null)
})
