import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import express from 'express'
import { appAddressRoutes, applyAppAddress } from './app-address.mjs'
import { mergeAddressDrafts, transferAddress } from './app-address-browser.mjs'
import { localAppLink } from '../../src/fleet/tldaUrl.mjs'

const primary = 'https://old.example.test'
const origin = 'https://new.example.test'
const pair = { primary, origin, licenseKey: 'second', returnAt: null }
const nonce = 'e8021c03-35d5-4845-99a1-86a8d870e415'

test('only the configured second address changes the license, HTTP and sockets', () => {
  for (const here of [primary, origin, origin + '.example.net', origin + ':8080', 'http://new.example.test']) {
    const cfg = { store: { http: primary }, licenseKey: 'first' }
    assert.equal(applyAppAddress(cfg, pair, here), [origin, primary].includes(here))
    assert.equal(cfg.licenseKey, here === origin ? 'second' : 'first')
    assert.equal(cfg.store.http, here === origin ? origin : primary)
    if (here === origin) assert.equal(cfg.database.ws, 'wss://new.example.test')
    if (here !== origin) assert.ok(!JSON.stringify(cfg).includes('second'))
  }
})

test('links in either direction use the current address, excluding foreign hosts and identities', t => {
  t.after(() => { delete globalThis.window })
  for (const [here, other] of [[primary, origin], [origin, primary]]) {
    globalThis.window = { location: { origin: here }, __TLDA_CONFIG__: { appAddress: pair } }
    assert.equal(localAppLink(other + '/docs/p/a?name=reader&place=1#L2'), here + '/docs/p/a?place=1#L2')
    for (const link of [other + '.example.net/', '/docs/p', other + ':88/chat#12']) assert.equal(localAppLink(link), link)
  }
})

test('unchanged, sent, edited and independently written drafts stay with their own recipients', () => {
  const old = { text: 'first', ts: 1 }
  const here = { text: 'independent', ts: 2 }
  const away = { text: 'last keystroke!', ts: 3 }
  const stored = { edited: old, sent: old, same: old, both: here, onlyHere: here }
  const incoming = { edited: away, same: old, both: away, onlyAway: away }
  const original = { edited: 1, sent: 1, same: 1, both: 1 }
  assert.deepEqual(mergeAddressDrafts(stored, incoming, original, true), {
    edited: away, same: old, both: { text: 'independent\n\nlast keystroke!', ts: 4 }, onlyHere: here, onlyAway: away,
  })
  assert.equal(stored.sent.text, 'first')
})

test('a second returning tab cannot replace an independent draft or bring back one already sent', () => {
  const original = { a: { text: 'stay', ts: 2 } }
  const incoming = { a: { text: 'here', ts: 3 }, b: { text: 'sent since', ts: 4 } }
  const merged = mergeAddressDrafts(original, incoming, {}, true)
  delete merged.b
  const again = mergeAddressDrafts(merged, incoming, { a: 3, b: 4 }, true)
  assert.deepEqual(again, merged)
  assert.equal(again.a.text, 'stay\n\nhere')
})

test('source drafts return as whole editor snapshots and a saved draft stays cleared', () => {
  const a = { project: 'notes', file: 'main.md', text: 'a', updatedAt: 1, undelivered: 'first', baseRevision: 'one' }
  const b = { ...a, text: 'b', updatedAt: 2, undelivered: 'second', baseRevision: 'two' }
  const merge = (current, incoming) => mergeAddressDrafts(current, incoming, { file: 1 }, true, 'updatedAt')
  assert.deepEqual(merge({ file: a }, { file: b }), { file: b })
  assert.deepEqual(merge({ file: a }, {}), {})
  assert.deepEqual(merge({ file: b }, { file: a }), { file: b })
  assert.deepEqual(merge({}, { file: a }), {})
  assert.deepEqual(merge({ file: b }, {}), { file: b })
  assert.deepEqual(merge({}, { file: b }), { file: b })
  assert.throws(() => merge({ file: b }, { file: { ...b, updatedAt: 3, text: 'independent' } }), /notes\/main.md/)
})

test('a wrong tab, expired value or frame cannot write browser data', async t => {
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  t.after(() => {
    delete globalThis.window
    if (prior) Object.defineProperty(globalThis, 'sessionStorage', prior)
    else delete globalThis.sessionStorage
  })
  globalThis.window = {}
  const pending = { nonce, until: Date.now() + 60000 }
  for (const [state, frame] of [[null, false], [{ ...pending, nonce: 'other' }, false], [{ nonce, until: 1 }, false], [pending, true]]) {
    window.top = frame ? {} : window
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: () => JSON.stringify(state) } })
    await assert.rejects(transferAddress({ step: 'import' }, { nonce }), frame ? /own tab/ : /no current transfer/)
  }
})

test('the same receiving tab consumes its request before writing and cannot replay it', async t => {
  const names = ['window', 'sessionStorage', 'localStorage', 'location']
  const descriptors = names.map(name => Object.getOwnPropertyDescriptor(globalThis, name))
  t.after(() => names.forEach((name, i) => {
    if (descriptors[i]) Object.defineProperty(globalThis, name, descriptors[i])
    else delete globalThis[name]
  }))
  const store = new Map()
  let request = JSON.stringify({ nonce, until: Date.now() + 10000, path: '/chat#42' })
  const replace = []
  const values = [
    {},
    { getItem: () => request, removeItem: () => { request = null } },
    { getItem: k => store.get(k) ?? null, setItem(k, v) { assert.equal(request, null); store.set(k, v) } },
    { origin, replace: url => replace.push(url) },
  ]
  names.forEach((name, i) => Object.defineProperty(globalThis, name, { configurable: true, value: values[i] }))
  window.top = window
  const packet = { nonce, exportedAt: 1, drafts: {}, original: {}, settings: { 'tlda-identity': 'reader', tlda_token: 'excluded' } }
  const receive = () => transferAddress({ step: 'import', other: primary, returning: false }, packet)
  await receive()
  assert.equal(store.get('tlda-identity'), 'reader')
  assert.ok(!store.has('tlda_token'))
  const before = new Map(store)
  await assert.rejects(receive(), /no current transfer/)
  assert.deepEqual(store, before)
  assert.deepEqual(replace, [origin + '/chat#42'])
  const sourceKey = 'tlda:recovery-snapshot:v1'
  const file = { project: 'book', file: 'intro.md', text: 'initial', updatedAt: 2, undelivered: 'one', baseRevision: 'one' }
  const later = { ...file, text: 'last keystroke', updatedAt: 3, undelivered: 'two', baseRevision: 'two' }
  async function returningTab(draft, exportedAt = draft.updatedAt) {
    request = JSON.stringify({ nonce, until: Date.now() + 10000, path: '/' })
    await transferAddress({ step: 'import', other: primary, returning: true }, {
      ...packet, exportedAt, drafts: draft ? { chat: { text: draft.text, ts: draft.updatedAt } } : {},
      recovery: { version: 1, sourceDrafts: draft ? { file: draft } : {} },
    })
    return JSON.parse(store.get(sourceKey)).sourceDrafts
  }
  await returningTab(file)
  assert.deepEqual(await returningTab(later), { file: later })
  const afterLater = new Map(store)
  await returningTab(file, 2)
  assert.deepEqual(store, afterLater, 'a delayed older response must not revert source or chat')
  await returningTab(null, 1)
  assert.deepEqual(store, afterLater, 'an empty older response must not clear drafts or change their baseline')
  store.set(sourceKey, JSON.stringify({ version: 1, sourceDrafts: { file: { ...later, text: 'local', updatedAt: 4 } } }))
  const independent = new Map(store)
  await assert.rejects(returningTab({ ...later, text: 'other tab', updatedAt: 5 }), /book\/intro.md/)
  assert.deepEqual(store, independent)
})

test('only the active pair can post to the two private, uncached transfer pages', async t => {
  for (const returning of [false, true]) {
    const app = express()
    app.use('/api/app-address', appAddressRoutes({ ...pair, returnAt: returning ? 1 : null }))
    const server = app.listen(0, '127.0.0.1')
    t.after(() => server.close())
    await once(server, 'listening')
    const post = async (step, host, from, dest = 'document') => {
      const headers = { host: new URL(host).host, 'x-forwarded-proto': 'https', 'sec-fetch-dest': dest }
      if (from) headers.origin = from
      const body = new URLSearchParams({ data: JSON.stringify({ nonce, path: '/', text: '</script><img>' }) })
      const http = await import('node:http')
      const req = http.request('http://127.0.0.1:' + server.address().port + '/api/app-address/' + step, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
      })
      req.end(body.toString())
      const [res] = await once(req, 'response')
      let content = ''
      for await (const chunk of res) content += chunk
      return { status: res.statusCode, headers: res.headers, content }
    }
    const [source, target] = returning ? [origin, primary] : [primary, origin]
    for (const [step, here, other] of [['export', source, target], ['import', target, source]]) {
      for (const bad of [null, 'null', here, other + '.example.net']) assert.equal((await post(step, here, bad)).status, 403)
      assert.equal((await post(step, here + '.example.net', other)).status, 403)
      assert.equal((await post(step, here, other, 'iframe')).status, 403)
      const ok = await post(step, here, other)
      assert.equal(ok.status, 200)
      assert.match(ok.headers['cache-control'], /no-store/)
      assert.match(ok.headers['content-security-policy'], /frame-ancestors 'none'/)
      assert.doesNotMatch(ok.content, /<\/script><img>/)
    }
  }
})
