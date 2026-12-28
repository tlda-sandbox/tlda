import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

// Over plain HTTP/1.1 a browser keeps six connections to a server, for all its
// tabs together, and a stream holds one for as long as its tab is open. Two of
// the same stream in each tab left nothing for a third tab to load with.
const src = new URL('../src/', import.meta.url)

test('only the shared reader opens the project event stream', () => {
  const opens = readdirSync(src, { recursive: true }).filter(file => /\.(tsx?|mjs|js)$/.test(file))
    .filter(file => /`[^`]*\/api\/projects\/events\/stream|['"][^'"]*\/api\/projects\/events\/stream/.test(readFileSync(new URL(file, src), 'utf8')))
  assert.deepEqual(opens, ['projectEvents.ts'])
})

test('every reader in a tab hears its events on one connection, which closes with the last of them', () => {
  const streams = [], timers = []
  class EventSource { static CLOSED = 2; readyState = 1; constructor(url) { this.url = url; streams.push(this) } close() { this.readyState = 2 } }
  const out = {}, env = { STORE_HTTP: 'https://store.example.test', appendToken: url => url, privateCredentials: () => 'include' }
  const code = ts.transpileModule(readFileSync(new URL('projectEvents.ts', src), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  runInNewContext(code, { exports: out, require: () => env, EventSource, setTimeout: run => timers.push(run), clearTimeout() {} })
  const heard = []
  const stopFirst = out.listenToProjectEvents({ onEvent: event => heard.push(['first', event.type]) })
  const stopSecond = out.listenToProjectEvents({ onEvent: event => heard.push(['second', event.type]) })
  assert.equal(streams.length, 1)
  streams[0].onmessage({ data: '{"type":"doc-arrived"}' })
  assert.deepEqual(heard, [['first', 'doc-arrived'], ['second', 'doc-arrived']])
  stopFirst()
  assert.equal(streams[0].readyState, 1, 'the other reader still needs it')
  // A server restart can end the stream for good: it is opened again, once.
  streams[0].readyState = 2; streams[0].onerror(); timers.shift()()
  assert.equal(streams.length, 2)
  streams[1].onmessage({ data: '{"type":"sync-changed"}' })
  assert.deepEqual(heard.at(-1), ['second', 'sync-changed'])
  stopSecond()
  assert.equal(streams[1].readyState, 2)
})
