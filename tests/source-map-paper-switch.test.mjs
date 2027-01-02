// A page can move from one paper to another. Whichever map answers last, the
// labels are those of the paper that is open.
import assert from 'node:assert/strict'
import test from 'node:test'

const origin = 'https://tlda.example'
globalThis.window = { __TLDA_CONFIG__: { name: 'test', database: { http: origin, ws: origin }, store: { http: origin, ws: origin }, licenseKey: '', pages: 'store', basePath: '/' }, location: new URL(origin), addEventListener() {} }
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
const { clear, load, resolveLabel } = await import('../src/sourceMap.ts')

test("a map that arrives after its paper was left changes nothing", async () => {
  const waiting = new Map()
  const realFetch = globalThis.fetch
  globalThis.fetch = url => new Promise(resolve => {
    const project = String(url).split('/')[2]
    waiting.set(project, label => resolve(new Response(JSON.stringify({ labels: [{ label, number: '1', page: 1, type: 'sec', title: '' }] }))))
  })
  try {
    const first = load('paper-a')
    const second = load('paper-b')
    assert.deepEqual([...waiting.keys()], ['paper-a', 'paper-b'])
    waiting.get('paper-b')('sec:b')
    await second
    assert.equal(resolveLabel('sec:b')?.label, 'sec:b')
    waiting.get('paper-a')('sec:a')
    await first
    assert.equal(resolveLabel('sec:b')?.label, 'sec:b')
    assert.equal(resolveLabel('sec:a'), null)
    await load('paper-b')
    assert.equal(resolveLabel('sec:b')?.label, 'sec:b')
  } finally {
    globalThis.fetch = realFetch
    clear()
  }
})
