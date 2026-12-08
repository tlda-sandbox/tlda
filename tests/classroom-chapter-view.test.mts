import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { EMBEDDED_PAGE_CHROME_CSS } from '../shared/html-snapshot-resources.mjs'
import { updateBookFooter } from '../src/classroom/publishedBookOrder'

test('EMBEDDED_PAGE_CHROME_CSS hides Quarto margin sidebar, Other Formats, and Other Links', () => {
  assert.match(EMBEDDED_PAGE_CHROME_CSS, /#quarto-margin-sidebar/)
  assert.match(EMBEDDED_PAGE_CHROME_CSS, /\.quarto-alternate-formats/)
  assert.match(EMBEDDED_PAGE_CHROME_CSS, /\.quarto-other-links/)
})

test('updateBookFooter creates prev/next arrows on standalone reader chapters without a Quarto footer', () => {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main><h1>Introduction</h1></main></body></html>')
  const base = new URL('https://reader.example.test/test-site/')
  const book = [
    { file: 'static/book/index.html', title: 'Course Book' },
    { file: 'static/book/readers/decks/intro.html', title: 'Introduction' },
    { file: 'static/book/homework/hw0.html', title: 'Homework 0' },
  ]
  updateBookFooter(dom.window.document, 'static/book/readers/decks/intro.html', book, base)
  const nav = dom.window.document.querySelector('nav.page-navigation.tlda-book-nav')
  assert.ok(nav, 'book footer created')
  const prev = nav.querySelector('.nav-page-previous a') as HTMLAnchorElement
  const next = nav.querySelector('.nav-page-next a') as HTMLAnchorElement
  assert.equal(prev?.href, 'https://reader.example.test/test-site/static/book/index.html')
  assert.match(prev?.textContent || '', /←\s*Course Book/)
  assert.equal(next?.href, 'https://reader.example.test/test-site/static/book/homework/hw0.html')
  assert.match(next?.textContent || '', /Homework 0\s*→/)

  // First page gets Next only (no empty Previous link).
  const firstDom = new JSDOM('<!doctype html><html><head></head><body><main><h1>Book</h1></main></body></html>')
  updateBookFooter(firstDom.window.document, 'static/book/index.html', book, base)
  assert.equal(firstDom.window.document.querySelector('.nav-page-previous a'), null)
  assert.match(firstDom.window.document.querySelector('.nav-page-next a')?.textContent || '', /Introduction\s*→/)

  dom.window.close()
  firstDom.window.close()
})
