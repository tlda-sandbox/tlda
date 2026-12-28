import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

const HASH = 'abc1234' + '0'.repeat(33)
const now = 'Beans need water every day in July, and more when it is hot.\n\nWe choose the water to fit the soil.\n\nOur beds are small, and they drain well.\n'
const before = now.replace('to fit the soil', 'for each kind of soil')
const old = now.replace('We choose the water to fit the soil.', 'We water by the soil.')
let viewing = {}, cited = false
const asked = [], writes = []
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  asked.push(url.pathname + url.search)
  const json = (body, status = 200) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)) }
  if (url.pathname.startsWith('/api/projects/garden/passage-options')) {
    if (req.method === 'GET') return json({ slots: [{ slot_id: 'beds', context_before: 'Wet.', options: [{ source: now }] }, { slot_id: 'pots' }] })
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => {
      writes.push(JSON.parse(data))
      json({ slot_id: 'beds', ordered_option_ids: ['live'] })
    })
    return
  }
  res.setHeader('X-TLDA-Source-Revision', HASH)
  if (url.pathname === '/api/projects/garden/source/parts%2Fbeds.tex') return res.end(cited ? `${now}Moss knew it \\citep{moss}.\n` : { r2: now, r1: before }[url.searchParams.get('revision')] ?? now)
  if (url.pathname === '/api/projects/garden/history/shadow/source') {
    return url.searchParams.get('version') === 'abc1234' ? json({ content: cited ? `${old}Fern knew it \\citep{fern}.\n` : old, timestamp: '2026-05-18T19:42:00.000Z' }) : json({ error: 'no' }, 404)
  }
  if (url.pathname === '/api/projects/garden/history/version-index') return json({ hashes: HASH, times: [1], names: [{ name: 'submitted', hash: HASH }] })
  if (url.pathname === '/api/projects/garden/history/source-revisions') return json({ versions: [{ hash: 'r2' }, { hash: 'r1' }] })
  if (url.pathname === '/api/projects/garden') return json({ targets: [{ texBase: 'main' }] })
  if (url.pathname === '/docs/garden/main.bbl') return res.end(cited && '\\bibitem[{Moss(2001)}]{moss}')
  if (url.pathname === '/docs/garden/history/shadow-abc1234/main.bbl') return res.end(cited && '\\bibitem[{Fern(1998)}]{fern}')
  if (url.pathname === '/api/fleet/viewing') return json(viewing)
  json({ error: 'File not found' }, 404)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const dir = mkdtempSync(join(tmpdir(), 'compare-text-'))
process.env.FLEET_ID = 'fleet:writer'
process.env.TLDA_CONFIG_DIR = dir
process.env.TLDA_ENV = 'compare-text-test'
writeFileSync(join(dir, 'daemon.yaml'), `environments:\n  default: compare-text-test\n  values:\n    compare-text-test:\n      database: ${origin}\n      store: ${origin}\n      licenseKey: ""\n`)
writeFileSync(join(dir, 'server.yaml'), JSON.stringify({ tokenGating: true, tokensFromEnvironmentOnly: true }))
process.env.TLDA_TOKEN_AGENT = 'compare-text-token'
const { __setFleetTransportForTest, handleFleetTool } = await import('./fleet-tools.mjs')
after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })

const sent = []
__setFleetTransportForTest({
  ephemeral: async operation => operation === 'resolve-agent' ? { agent: { id: 'fleet:writer', friendly_name: 'writer' } }
    : operation === 'store-agents-by-ids' ? [{ id: 'fleet:reader', friendly_name: 'reader', status: 'awake' }] : null,
  durable: async (operation, body) => { sent.push({ operation, body }); return { ok: true, event_ids: [77] } },
})
const option = args => handleFleetTool('compare', { project: 'garden', file: 'parts/beds.tex', before: 'We choose the water to fit the soil.',
  after: 'We water by the soil and not by the clock.', edited: false, why: 'The aim is missing.', to: 'fleet:reader', ...args })
const names = message => message.match(/^\*\*[^`\n]+$/gm)

test('the comparison registers its revision and caller and shows each open ref once', async () => {
  viewing = { doc: 'garden', compareRefs: ['abc1234', 'def5678', 'abc1234'], compareRef: 'other' }
  const result = await option({ author: 'fleet:other' })
  assert.ok(!result.isError, JSON.stringify(result))
  const { message } = sent.pop().body
  assert.equal(message.match(/open in History/g).length, 2)
  assert.match(message, /submitted, from/)
  assert.match(message, /Version def5678/)
  assert.deepEqual(writes.pop(), {
    author: 'fleet:writer', author_name: 'writer', base_revision: HASH, file: 'parts/beds.tex',
    before: 'We choose the water to fit the soil.', after: 'We water by the soil and not by the clock.', edited: false, why: 'The aim is missing.',
  })
})

test('list filters slots verbatim and rank uses the authenticated caller', async () => {
  const args = { project: 'garden', slot_id: 'beds' }
  const list = await handleFleetTool('list_options', { ...args, file: 'parts/beds.tex', include_superseded: true })
  assert.deepEqual(JSON.parse(list.content[0].text).slots, [{ slot_id: 'beds', context_before: 'Wet.', options: [{ source: now }] }])
  assert.match(asked.at(-1), /file=parts%2Fbeds.tex&includeSuperseded=1/)
  const rank = await handleFleetTool('rank_options', { ...args, ranking: ['live'], voter_id: 'fleet:other', note: 'Clearer.' })
  assert.deepEqual(JSON.parse(rank.content[0].text).ordered_option_ids, ['live'])
  assert.deepEqual(writes.pop(), { voter_id: 'fleet:writer', voter_name: 'writer', ranking: ['live'], note: 'Clearer.' })
})

test('the reader gets the version they have open, named, then one inline diff of the option', async () => {
  viewing = { doc: 'garden', compareRef: 'abc1234' }
  const result = await option()
  assert.ok(!result.isError, JSON.stringify(result))
  const { operation, body } = sent.pop()
  assert.equal(operation, 'chat')
  assert.match(body.message, /^\*\*`parts\/beds\.tex`, line 3\.\*\* The aim is missing\. · \[Open in Edits\]\(\/\?project=garden&edits=beds\)\n\n\*\*submitted, from May 18, .+ \(open in History\)\*\*\n\n> We water by the soil\.\n\n\*\*Option, not in the paper\*\* \(~~cut~~ \/ \*\*added\*\*\)\n\n> We ~~choose the~~ water ~~to fit~~ \*\*by\*\* the soil \*\*and not by the clock\*\*\.$/)
  assert.ok(asked.some(url => url.startsWith('/api/fleet/viewing?user=fleet%3Areader')))
})

test('with nothing open, or another project open, it is shown against the text now', async () => {
  for (viewing of [{ error: 'no viewing context' }, { doc: 'garden', compareRef: null }, { doc: 'orchard', compareRef: 'abc1234' }]) {
    await option()
    const { message } = sent.pop().body
    assert.doesNotMatch(message, /History/)
    assert.match(message, /\*\*Option, not in the paper\*\* \(~~cut~~ \/ \*\*added\*\*\)\n\n> We ~~choose the~~ water/)
  }
})

test('an open version that has no such file is still named', async () => {
  viewing = { doc: 'garden', compareRef: 'def5678' }
  await option()
  assert.match(sent.pop().body.message, /\*\*Version def5678 \(open in History\)\*\*\n\n> \*parts\/beds\.tex could not be read in that version\.\*/)
})

test('nothing is sent when the passage is not in the file', async () => {
  viewing = {}
  const result = await option({ before: 'We water every Tuesday.' })
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /^Not sent: `before` is not in parts\/beds\.tex as garden has it now/)
  assert.equal(sent.length, 0)
})

test('a file name in the text stays words, even when the writer has that file', async () => {
  writeFileSync(join(dir, 'notes.txt'), 'private')
  const result = await option({ after: `We water by the soil, as in ${join(dir, 'notes.txt')}.` })
  const { body } = sent.pop()
  assert.match(body.message, /\/notes\.txt/)
  assert.equal(body.inline_attachments, undefined)
  assert.doesNotMatch(result.content[0].text, /⚠/)
})

test('an edit shows the open version and an inline diff of before vs now', async () => {
  viewing = { doc: 'garden', compareRef: 'abc1234' }
  await option({ edited: true, before: 'We choose the water for each kind of soil.', after: 'We choose the water to fit the soil.' })
  assert.equal(writes.pop().edited, true)
  const { message } = sent.pop().body
  assert.deepEqual(names(message).map(name => name.replace(/from .* \(/, '(')), ['**submitted, (open in History)**', '**Now** (~~cut~~ / **added**)'])
  assert.match(message, /> We choose the water ~~for each kind of~~ \*\*to fit the\*\* soil\.$/)
})

test('an edit whose earlier text was never in the paper is refused', async () => {
  const result = await option({ edited: true, before: 'We choose the water by the moon.', after: 'We choose the water to fit the soil.' })
  assert.match(result.content[0].text, /^Not sent: `before` is not in any of the last 2 versions/)
  assert.equal(sent.length, 0)
})

test('each version\'s citations are named, including ones only the old version has', async t => {
  viewing = { doc: 'garden', compareRef: 'abc1234' }
  cited = true
  t.after(() => { cited = false })
  await option({ before: 'Moss knew it \\citep{moss}.', after: 'Everybody knew it.' })
  const { message } = sent.pop().body
  assert.match(message, /Fern knew it \(Fern, 1998\)\./)
  assert.match(message, /~~Moss~~ \*\*Everybody\*\* knew it ~~\(Moss, 2001\)~~\./)
})

test('the message is set with the macros of the paper compared', async () => {
  await option()
  assert.equal(sent.pop().body.preambleRef?.doc, 'garden')
})
