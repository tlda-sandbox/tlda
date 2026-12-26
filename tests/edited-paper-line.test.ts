import assert from 'node:assert/strict'
import test from 'node:test'

Object.assign(globalThis, { window: globalThis, location: { origin: 'https://example.test', href: 'https://example.test/' }, __TLDA_CONFIG__: { name: 'test', database: { http: 'https://example.test', ws: '' }, store: { http: 'https://example.test', ws: '' }, licenseKey: '', pages: 'store', basePath: '/' } })
const { clearLookupCache, resolveAnchorStatic } = await import('../src/synctexLookup')

const paper = (lines: Record<number, string>) => {
  clearLookupCache()
  globalThis.fetch = (async () => new Response(JSON.stringify({ meta: { texFile: 'main.tex' }, lines: Object.fromEntries(Object.entries(lines).map(([line, content]) => [line, { page: 1, x: 0, y: Number(line) * 10, content }])) }), { headers: { 'content-type': 'application/json' } })) as typeof fetch
}
const BUCKET = 'By the gate there is a cracked blue bucket that nobody has moved.'

test('a mark on a line of a paper that was edited goes to it, and is told its new words', async () => {
  const anchor = { file: './main.tex', line: 4, content: BUCKET }
  paper({ 2: 'First.', 4: 'Something new about the hose.', 6: BUCKET.replace('By the gate', 'Out by the old gate') })
  assert.deepEqual(await resolveAnchorStatic('p', anchor), { page: 1, x: 0, y: 60, edited: { line: 6, content: 'Out by the old gate there is a cracked blue bucket that nobody has moved.' } })
  paper({ 2: 'First.', 4: 'Something new about the hose.', 6: BUCKET })
  assert.deepEqual(await resolveAnchorStatic('p', anchor), { page: 1, x: 0, y: 60 }, 'one that was only moved')
  paper({ 2: 'First.', 4: 'Something new about the hose.' })
  assert.deepEqual(await resolveAnchorStatic('p', anchor), { page: 1, x: 0, y: 40 }, 'one that was deleted')
})
