import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { appendTranscript, highlightTranscript } from '../src/voiceTranscript.ts'
import { appendVoiceTurns, readVoiceTranscript, validVoiceTurns } from '../server/lib/voice-transcript.mjs'
import { renderMarkdownColumnHtml } from '../server/lib/build-markdown.mjs'
import { formatHighlight } from '../mcp-server/format-annotation.mjs'
import { createDocumentReader } from '../mcp-server/lib/document-reader.mjs'
import { highlightFeedbackFromShape } from '../server/lib/highlight-feedback.mjs'

test('the shared document only appends and keeps existing Markdown lines stable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'voice-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'voice-transcript.md')
  const turn = { speaker: 'Reader', destination: 'nowhere', text: 'First.', at: 60000 }
  assert.equal(await readVoiceTranscript(file), '# Voice transcript\n')
  await appendVoiceTurns(file, [turn])
  const first = await readVoiceTranscript(file)
  await appendVoiceTurns(file, [
    { ...turn, text: 'Second.' },
    { ...turn, destination: 'Chat', text: 'Third.' },
    { ...turn, destination: 'Highlight “topics”', highlightId: 'shape:second', text: 'Keep this one.' },
    { ...turn, speaker: '<img src=x>', destination: '**Guest**', text: '\n<script>alert(1)</script> ![x](remote)' },
  ])
  const doc = await readVoiceTranscript(file)
  assert.ok(doc.startsWith(first))
  assert.equal(doc.match(/Reader → nowhere/g)?.length, 1)
  assert.match(doc, /First\.\n\nSecond\.[\s\S]*Reader → Chat[\s\S]*Third\./)
  const html = renderMarkdownColumnHtml({ source: doc, title: 'Voice transcript', isTaskDoc: false })
  assert.doesNotMatch(html, /<script>alert|<img |<strong>Guest/)
  assert.match(html, /id="line-5"[^>]*>First\./)
  assert.ok(html.includes('href="#shape:second"'))
  assert.equal(validVoiceTurns([turn]), true)
  assert.equal(validVoiceTurns([{ ...turn, highlightId: 'shape:x)(other' }]), false)
  assert.equal(validVoiceTurns([{ ...turn, text: ' ' }]), false)
  assert.equal(validVoiceTurns([{ ...turn, at: null }]), false)
  assert.equal(validVoiceTurns([{ replace: 'x' }]), false)

  const reader = createDocumentReader({ serverFetch: async (path: string) => {
    if (path === '/api/projects/paper') return {}
    assert.equal(path, '/api/projects/paper/voice-transcript.md')
    return doc
  } })
  const args = { project: 'paper', file: '.tlda/voice-transcript.md', lines: 1 }
  const newest = await reader.readSource(args)
  assert.ok(newest.content[0].text.endsWith(doc.trimEnd().split('\n').at(-1)!))
  const earlier = await reader.readSource({ ...args, startLine: 5 })
  assert.match(earlier.content[0].text, /\nFirst\./)
  assert.ok((await reader.readSource({ ...args, version: 'abcdef0' })).isError)
})

test('redrawing labels both sides of a call interruption and preserves the project of each turn', async t => {
  const results: string[] = []
  const ids: (string | undefined)[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    ids.push(JSON.parse(String(options.body)).turns[0].highlightId)
    const { speaker, destination, text } = JSON.parse(String(options.body)).turns[0]
    results.push([url, speaker, destination, text].join(' / '))
    return new Response('{}')
  })
  const draft = highlightTranscript('shape:first_1')
  const speak = (text: string) => appendTranscript('paper', 'Me', draft.destination, text)
  const writes = [
    speak('While drawing.'),
    appendTranscript('paper', 'Guest', 'LiveKit', 'Agreed.'),
    speak('After lifting.'),
  ]
  draft.finish('The corrected passage', true, 'shape:second')
  const canceled = highlightTranscript('shape:later')
  writes.push(appendTranscript('other', 'Me', canceled.destination, 'No thanks.'))
  canceled.finish('', false, 'shape:later')
  await Promise.all(writes)
  assert.deepEqual(ids, ['shape:second', undefined, 'shape:second', undefined])
  assert.deepEqual(results, [
    '/api/projects/paper/voice-transcript.md / Me / Highlight “The corrected passage” / While drawing.',
    '/api/projects/paper/voice-transcript.md / Guest / LiveKit / Agreed.',
    '/api/projects/paper/voice-transcript.md / Me / Highlight “The corrected passage” / After lifting.',
    '/api/projects/other/voice-transcript.md / Me / Highlight later (discarded) / No thanks.',
  ])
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
