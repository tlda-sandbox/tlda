import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { reversibleSpan } from '../shared/compare-text.mjs'
import { parseCompareMessage, renderCompareCard } from '../src/fleet/compare-card.mjs'

const HASH = 'abc1234' + '0'.repeat(33)
const now = 'Beans need water every day in July, and more when it is hot.\n\nWe choose the water to fit the soil.\n\nOur beds are small, and they drain well.\n'
const before = now.replace('to fit the soil', 'for each kind of soil')
const old = now.replace('We choose the water to fit the soil.', 'We water by the soil.')
let viewing = {}, cited = false
const asked = [], writes = []
const applications = []
let paper = now, rejectAt = 0
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  asked.push(url.pathname + url.search)
  const json = (body, status = 200) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)) }
  if (url.pathname === '/api/projects/garden/passage') {
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => {
      const input = JSON.parse(data)
      applications.push(input)
      if (rejectAt === applications.length) return json({ written: false, error: 'Revision changed' }, 409)
      const replaced = reversibleSpan(paper, input.passage, input.next, input.file)
      if (replaced.error) return json({ written: false, error: replaced.error }, 409)
      paper = replaced.text
      const id = applications.length
      json({ written: true, line: replaced.line, slot_id: 'applied' + id, revision: 'r' + id }, 202)
    })
    return
  }
  if (url.pathname.startsWith('/api/projects/garden/passage-options')) {
    if (req.method === 'GET') return json({ slots: [{ slot_id: 'beds', context_before: 'Wet.', options: [{ source: now }] }, { slot_id: 'pots' }] })
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => {
      const input = JSON.parse(data)
      writes.push(input)
      if (url.pathname.endsWith('/withdraw')) return json({ slot_id: 'beds', option_id: input.option_id })
      json({ slot_id: input.file === 'pots.md' ? 'pots' : 'beds', ordered_option_ids: ['live'] })
    })
    return
  }
  res.setHeader('X-TLDA-Source-Revision', HASH)
  if (url.pathname === '/api/projects/garden/source/parts%2Fbeds.tex') return res.end(cited ? `${now}Moss knew it \\citep{moss}.\n` : { r2: now, r1: before }[url.searchParams.get('revision')] ?? paper)
  if (url.pathname === '/api/projects/garden/source/pots.md') return res.end('Pots dry quite quickly.')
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
const { __setFleetTransportForTest, getFleetTools, handleFleetTool } = await import('./fleet-tools.mjs')
after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })

const sent = []
test('withdraw uses the signed-in writer, with no comparison, edit or message', async () => {
  const args = { project: 'garden', withdraw: 'opt_1' }
  const result = await handleFleetTool('compare', args)
  assert.match(result.content[0].text, /Withdrew opt_1 from beds/)
  assert.deepEqual(writes.pop(), { option_id: 'opt_1', author: 'fleet:writer' })
  assert.equal(asked.pop(), '/api/projects/garden/passage-options/withdraw')
  for (const mixed of [{ after: 'new' }, { apply: true }, { author: 'fleet:other' }]) {
    assert.equal((await handleFleetTool('compare', { ...args, ...mixed })).isError, true)
  }
  assert.equal(sent.length + writes.length + applications.length, 0)
})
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

const passage = 'We choose the water to fit the soil.'
const next = 'We water by the soil and not by the clock.'
const edit = (title, original, replacement, attrs = '') =>
  [`## ${title} {.edit ${attrs}}`, '### Before {.before}', original,
    '### Shorten {.option why="The aim is missing."}', replacement, ''].join('\n')
const first = edit('Water', passage, next)
const second = edit('Pots', 'Pots dry quite quickly.', 'Pots dry quickly.', 'file="pots.md"')
const batch = (content, args) => {
  const source_file = join(dir, 'edits.md')
  writeFileSync(source_file, '# Garden {file="parts/beds.tex"}\n' + content)
  return handleFleetTool('compare', { project: 'garden', to: 'fleet:reader', source_file, ...args })
}
function reset() {
  viewing = {}
  paper = now
  rejectAt = 0
  asked.length = writes.length = applications.length = sent.length = 0
}

test('the schema supports both forms and refuses mixed or contradictory inputs', async () => {
  reset()
  const { inputSchema } = getFleetTools().find(tool => tool.name === 'compare')
  assert.deepEqual(inputSchema.required, ['project'])
  for (const field of ['apply', 'selector', 'source_file']) assert.ok(inputSchema.properties[field])
  for (const [args, reason] of [[{ source_file: 'both.md' }, /inline/], [{ apply: true }, /conflicts/],
    [{ edited: undefined }, /edited missing/], [{ selector: 'water' }, /requires source_file/]]) {
    const result = await option(args)
    assert.ok(result.isError)
    assert.match(result.content[0].text, reason)
  }
  assert.equal(writes.length + applications.length + sent.length, 0)
})

test('a selected single edit is identical to inline compare in chat and Edits', async () => {
  reset()
  viewing = { doc: 'garden', compareRef: 'abc1234' }
  await option()
  const result = await batch(first + second, { selector: 'water', file: 'wrong.md' })
  assert.ok(!result.isError, JSON.stringify(result))
  assert.equal(sent.length, 2)
  assert.equal(sent[0].body.message, sent[1].body.message)
  assert.deepEqual(sent[0].body.metadata.compare, sent[1].body.metadata.compare)
  assert.deepEqual(writes[0], writes[1])
})

test('named alternatives share a slot and a single copy of open History', async () => {
  reset()
  viewing = { doc: 'garden', compareRef: 'abc1234' }
  const result = await batch(first + '### Simplify {.option why="Keep the subject."}\nWe choose the water for the soil.')
  assert.ok(!result.isError, JSON.stringify(result))
  assert.equal(sent.length, 1)
  const { message, metadata } = sent[0].body
  assert.equal(writes.length, 2)
  assert.equal(writes[0].slot_id, undefined)
  assert.equal(writes[1].slot_id, 'beds')
  assert.equal(metadata.compare.slot_id, 'beds')
  assert.equal(message.match(/open in History/g).length, 1)
  assert.match(message, /\*\*Option 1 — Shorten\*\* The aim is missing\./)
  assert.match(message, /\*\*Option 2 — Simplify\*\* Keep the subject\./)
  assert.match(message, /~~to fit~~ \*\*for\*\*/)
  const parsed = parseCompareMessage(message, metadata.compare)
  assert.equal(parsed.editsHref, '/?project=garden&edits=beds')
  assert.equal(parsed.why, '')
})

test('several files produce one framed card with working project and slot links', async () => {
  reset()
  const result = await batch(first + second)
  assert.ok(!result.isError, JSON.stringify(result))
  assert.deepEqual(writes.map(w => w.file), ['parts/beds.tex', 'pots.md'])
  assert.equal(sent.length, 1)
  const { message, metadata } = sent[0].body
  assert.match(message, /^\*\*2 edits proposed\*\* in garden/)
  assert.match(message, /parts\/beds.tex`, line 3 — Water\./)
  assert.match(message, /pots.md`, line 1 — Pots\./)
  assert.deepEqual(metadata.compare.entries.map(e => e.slot_id), ['beds', 'pots'])
  assert.equal(parseCompareMessage(message), null)
  const card = renderCompareCard(parseCompareMessage(message, metadata.compare), { esc: String, renderSegment: String })
  assert.match(card, /compare-card--proposed/)
  assert.match(card, /edits=1"/)
  assert.match(card, /edits=beds\)/)
  assert.match(card, /edits=pots\)/)
})

test('missing, ambiguous, overlapping and irreversible later entries all prevent the first write', async () => {
  for (const [other, reason] of [
    [edit('Missing', 'Nobody waters.', 'Changed.'), /not in parts/],
    [edit('Ambiguous', 'and', 'plus'), /more than once/],
    [edit('Nested', 'choose the water', 'check'), /Overlapping/],
    [edit('Cut', 'Pots dry quite quickly.', '', 'file="pots.md"'), /undo/],
  ]) {
    reset()
    const result = await batch(first + other, { apply: true })
    assert.ok(result.isError)
    assert.match(result.content[0].text, reason)
    assert.equal(writes.length + applications.length + sent.length, 0)
  }
  reset()
  const result = await batch(edit('Repeat', passage, 'they drain well.') + edit('Drain', 'they drain well.', 'they drain.'),
    { apply: true })
  assert.match(result.content[0].text, /more than once/)
  assert.equal(writes.length + applications.length + sent.length, 0)
})

test('inline and file apply each use the passage endpoint once, keeping the displaced version and slot', async () => {
  for (const run of [() => option({ apply: true, edited: undefined }), () => batch(first, { apply: true })]) {
    reset()
    viewing = { doc: 'garden', compareRef: 'abc1234' }
    const result = await run()
    assert.ok(!result.isError, JSON.stringify(result))
    assert.deepEqual(applications, [{ file: 'parts/beds.tex', passage, next, editedBy: 'writer', why: 'The aim is missing.', base_revision: HASH }])
    assert.equal(paper, now.replace(passage, next))
    assert.equal(writes.length, 0)
    assert.equal(sent.length, 1)
    assert.ok(!asked.some(path => path.includes('source-revisions')))
    const { message, metadata } = sent[0].body
    assert.equal(metadata.compare.edited, true)
    assert.equal(metadata.compare.slot_id, 'applied1')
    assert.match(message, /Before this edit/)
    assert.match(message, /open in History/)
    assert.match(message, /~~choose the~~/)
    assert.match(message, /\[Open in Edits\]\(\/\?project=garden&edits=applied1\)/)
  }
})

test('an ambiguous displaced passage on a later already-made edit prevents every registration', async () => {
  reset()
  const result = await batch(first + edit('Beds', 'Beans need water every day', 'Our beds are small,', 'edited=true'))
  assert.ok(result.isError)
  assert.match(result.content[0].text, /displaced passage is repeated/)
  assert.equal(writes.length + applications.length + sent.length, 0)
})

test('sequential edits advance the revision, track lines and report a later write conflict honestly', async () => {
  const changes = edit('Water', passage, 'We water.\nEvery day.') + edit('Beds', 'Our beds are small,', 'Our beds are narrow,')
  reset()
  const result = await batch(changes, { apply: true })
  assert.ok(!result.isError, JSON.stringify(result))
  assert.equal(asked.filter(url => url.endsWith('/source/parts%2Fbeds.tex')).length, 1)
  assert.deepEqual(applications.map(a => a.base_revision), [HASH, 'r1'])
  assert.equal(sent.length, 1)
  assert.match(sent[0].body.message, /2 edits applied/)
  assert.match(sent[0].body.message, /line 6 — Beds/)
  assert.equal(sent[0].body.metadata.compare.edited, true)
  reset()
  rejectAt = 2
  const failure = await batch(changes, { apply: true })
  assert.ok(failure.isError)
  assert.match(failure.content[0].text, /Revision changed.*applied parts\/beds.tex line 3 at r1/)
  assert.equal(sent.length, 0)
})

test('mixed batches distinguish applied text from proposals, including their revisions', async () => {
  reset()
  const result = await batch(edit('Water', passage, next, 'apply=true') + second)
  assert.ok(!result.isError, JSON.stringify(result))
  assert.equal(sent.length, 1)
  assert.equal(applications.length, 1)
  assert.equal(writes[0].base_revision, 'r1')
  assert.match(sent[0].body.message, /Applied · .*Water\./)
  assert.match(sent[0].body.message, /Proposed · .*Pots\./)
})
