import test from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { injectPublicationBridge, injectSlidesBridge } from './html-injector.mjs'

// On a phone, Reveal's scrolling layout writes slide one over a deck's address
// before reading it. A deck opened on its own goes to the slide it was opened at.
const deck = '<!doctype html><html><head><title>d</title></head><body class="quarto-light"><div class="reveal"><div class="slides"><section id="a">A</section><section id="b">B</section></div></div></body></html>'
const ADDRESS_SCRIPT = /<script id="tlda-standalone-deck-address">([\s\S]*?)<\/script>/

function open(hash, { inject = injectPublicationBridge, search = '', embedded = false, scrolling = true, oneBased = false } = {}) {
  const shown = [], addresses = [], handlers = []
  const section = name => ({ closest: selector => selector === '.scroll-page' ? { scrollIntoView: () => shown.push(name) } : section(name) })
  const window = { location: { search, hash }, addEventListener() {} }
  window.parent = embedded ? {} : window
  runInNewContext(ADDRESS_SCRIPT.exec(inject(deck))[1], {
    window, URLSearchParams,
    history: { state: null, replaceState: (state, title, address) => addresses.push(address) },
    document: {
      getElementById: id => id === 'my plan' ? section(id) : id === 'toolbar' ? { closest: () => null } : null,
      querySelector: selector => section(selector.match(/\d+/g).join('/')),
    },
    Reveal: { isReady: () => false, on: (event, fn) => handlers.push(fn), isScrollView: () => scrolling, getConfig: () => ({ hashOneBasedIndex: oneBased }) },
  })
  window.location.hash = '#/title-slide' // what Reveal leaves there
  handlers.forEach(fn => fn())
  return { shown, addresses }
}

test('a served and a published deck go to the slide they were opened at, and keep its address', () => {
  for (const inject of [injectSlidesBridge, injectPublicationBridge]) {
    assert.deepEqual(open('#/my%20plan', { inject }), { shown: ['my plan'], addresses: ['#/my%20plan'] }, inject.name)
  }
})

test('an address names its slide by id or by number', () => {
  for (const hash of ['#my%20plan', '#/my%20plan', '#/my%20plan/2']) assert.deepEqual(open(hash).shown, ['my plan'], hash)
  assert.deepEqual(open('#/3/2').shown, ['3/2'])
  assert.deepEqual(open('#/3').shown, ['3/0'])
  assert.deepEqual(open('#/3/2', { oneBased: true }).shown, ['2/1'])
  for (const hash of ['', '#', '#/', '#gone', '#toolbar', '#%E0%A4%A']) assert.deepEqual(open(hash), { shown: [], addresses: [] }, hash)
})

test('Reveal finds the slide itself at laptop width, and a parent does inside tlda', () => {
  for (const options of [{ scrolling: false }, { embedded: true }, { search: '?_tldaShape=shape%3Adeck' }, { search: '?_tldaDeck=1' }]) {
    assert.deepEqual(open('#/my%20plan', options), { shown: [], addresses: [] }, JSON.stringify(options))
  }
})
