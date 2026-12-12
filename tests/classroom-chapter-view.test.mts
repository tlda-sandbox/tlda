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

test('updateBookFooter moves a Quarto footer into the page text, where the page is measured', () => {
  // Quarto writes its footer after the main text, in the page grid. A page is
  // sized to the bottom of its main text, so a footer left there is cut off.
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div id="quarto-content"><main><h1>Sampling</h1><p>Text.</p></main>
    <nav class="page-navigation"><div class="nav-page nav-page-previous"><a href="old-prev.html">Old previous</a></div>
    <div class="nav-page nav-page-next"><a href="old-next.html">Old next</a></div></nav></div></body></html>`)
  const doc = dom.window.document
  const base = new URL('https://reader.example.test/test-site/')
  const book = [
    { file: 'static/book/chapters/calibration.html', title: 'Calibration' },
    { file: 'static/book/chapters/sampling.html', title: 'Sampling' },
    { file: 'static/book/homework/hw1.html', title: 'Homework 1' },
  ]
  updateBookFooter(doc, 'static/book/chapters/sampling.html', book, base)
  const footers = doc.querySelectorAll('nav.page-navigation')
  assert.equal(footers.length, 1, 'the page keeps one footer')
  assert.equal(footers[0].parentElement, doc.querySelector('main'), 'and it is inside the main text')
  assert.equal(doc.querySelector('main')!.lastElementChild, footers[0], 'after everything else in it')
  assert.equal((footers[0].querySelector('.nav-page-next a') as HTMLAnchorElement).href, 'https://reader.example.test/test-site/static/book/homework/hw1.html')

  // Asking again leaves it where it is.
  updateBookFooter(doc, 'static/book/chapters/sampling.html', book, base)
  assert.equal(doc.querySelectorAll('main > nav.page-navigation').length, 1)
  dom.window.close()
})
