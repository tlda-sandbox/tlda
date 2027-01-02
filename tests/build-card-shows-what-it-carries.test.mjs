import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { buildCardMetadata } from '../server/lib/build-timings.mjs'
import { buildFailureRetentionText } from '../shared/build-failure-retention.mjs'

// The inline renderer once omitted warnings and source files. Compare it with
// the metadata builder used by the server, including fields sent on cancellation.
const chat = readFileSync(new URL('../src/shapes/FleetChatShape.tsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/shapes/fleet-chat.css', import.meta.url), 'utf8')

const card = chat.slice(
  chat.indexOf("m.metadata?.type === 'build_result'"),
  chat.indexOf(":build`, html })"),
)

test('the chat renderer reads each browser-facing field from build card metadata', () => {
  const sent = Object.keys(buildCardMetadata({ buildCancelled: true }))
  const otherConsumers = new Set([
    'type', 'sourceRevision', 'acceptSeq', 'lastMirrorSuccess',
    'unresolved', 'documents', 'timings',
  ])
  for (const field of sent) {
    if (otherConsumers.has(field)) continue
    assert.match(card, new RegExp(`\\b${field}\\b`), `the build card renderer drops "${field}", which the server sends`)
  }
})

test('a build with only warnings has a body and says so on its header', () => {
  assert.match(card, /warnings\.length > 0/, 'warnings must open the body')
  assert.match(card, /build-result-warning-badge/, 'the warning count belongs on the header, which is the whole card until it is clicked')
  assert.match(card, /warnings\.map/, 'the warnings themselves must be drawn')
})

test('a failed build renders the retention message carried by its payload', () => {
  assert.match(card, /lastBuildSuccess/)
  assert.match(card, /buildFailureRetentionText\(lastBuildSuccess\)/)
})

test('a failed build names the prior successful version only when one exists', () => {
  assert.equal(
    buildFailureRetentionText('2026-09-21T10:35:37.845Z', () => 'Sep 21, 2026'),
    'The last successful built version from Sep 21, 2026 remains served.',
  )
  assert.equal(
    buildFailureRetentionText(null),
    'No successful built version is available to serve.',
  )
  assert.equal(
    buildFailureRetentionText('not-a-date'),
    'No successful built version is available to serve.',
  )
})

test('every class the card draws has a style', () => {
  for (const cls of [...card.matchAll(/class="(build-result-[a-z-]+)"/g)].map(m => m[1])) {
    assert.ok(css.includes(`.${cls}`), `${cls} is drawn by the renderer and has no rule, so it renders as unmarked body text`)
  }
})

// The declarations of one rule, as written in fleet-chat.css.
function rule(selector) {
  const at = css.indexOf(`${selector} {`)
  assert.notEqual(at, -1, `${selector} has no rule`)
  return css.slice(at, css.indexOf('}', at))
}

// The build card used to both fold and wrap, which was no help. Folded, the
// header is the whole card: one summary line of result, counts and time, which
// wraps on a narrow panel instead of being cut off.
test('the folded card is a summary line that is never cut off', () => {
  assert.match(card, /build-result-time/, 'the summary line says when the build finished')
  assert.match(rule('.fleet-chat-shape .build-result-header'), /flex-wrap:\s*wrap/)
  const title = rule('.fleet-chat-shape .build-result-title')
  assert.doesNotMatch(title, /text-overflow:\s*ellipsis|white-space:\s*nowrap|overflow:\s*hidden/, 'the title is cut off instead of wrapping')
})

// Open, the card shows everything it carries. Wheel input over the chat
// scrolls the chat log, never a box inside a card (CanvasClipPanel), so a
// height cap on the body hid whatever lay past it.
test('the open card shows all of its body', () => {
  const body = rule('.fleet-chat-shape .build-result-body')
  assert.doesNotMatch(body, /max-height|overflow(-y)?:\s*(auto|hidden|scroll)/, 'the open body is capped, so content past the cap cannot be reached')
})
