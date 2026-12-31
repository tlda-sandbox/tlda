import assert from 'node:assert/strict'
import test from 'node:test'

import { presentationRoute, routedHomeworkHandoutUrl } from '../src/presentationRoute.ts'
import { routedAppPageNumber } from '../src/routedAppPageNumber.ts'

// The authoring build gives the assignment one place on the canvas.
const PAGES = [{ src: '/docs/homework-07/homework/homework-07-solutions.html', source: { file: 'homework/homework-07.qmd' } }]
const ORIGIN = 'https://tlda.example'
const HANDOUT_PATH = '/docs/homework-07/app/homework/homework-07.html'
const SOLUTIONS_PATH = '/docs/homework-07/app/homework/homework-07-solutions.html'

test('the handout address uses checked delivery in the assignment’s canvas position', () => {
  const route = presentationRoute(HANDOUT_PATH)
  assert.equal(routedAppPageNumber(route, PAGES), 1)
  assert.equal(routedHomeworkHandoutUrl(route, 'homework-07', PAGES[0], ORIGIN),
    `${ORIGIN}/docs/homework-07/homework/homework-07.html?_tldaHandout=1`)
})

test('the solutions address opens its own rendered page', () => {
  const route = presentationRoute(SOLUTIONS_PATH)
  assert.equal(routedAppPageNumber(route, PAGES), 1)
  assert.equal(routedHomeworkHandoutUrl(route, 'homework-07', PAGES[0], ORIGIN), null)
})

test('an exact rendered filename wins over a source-derived match', () => {
  const handout = { ...PAGES[0], src: '/docs/homework-07/homework/homework-07.html' }
  const pages = [...PAGES, handout]
  assert.equal(routedAppPageNumber(presentationRoute(HANDOUT_PATH), pages), 2)
  assert.equal(routedAppPageNumber(presentationRoute(SOLUTIONS_PATH), pages), 1)
})

test('the bare project address names no page, so the document opens on its only page', () => {
  const route = presentationRoute('/docs/homework-07/app/')
  assert.ok(route)
  assert.equal(route.location, '')
  assert.equal(routedAppPageNumber(route, PAGES), null)
  assert.equal(routedHomeworkHandoutUrl(route, 'homework-07', PAGES[0], ORIGIN), null)
  assert.equal(PAGES.length, 1)
})

test('counterfactual: an address for another homework does not resolve to this one', () => {
  assert.equal(routedAppPageNumber(presentationRoute('/docs/homework-07/app/homework/homework-06.html'), PAGES), null)
})
