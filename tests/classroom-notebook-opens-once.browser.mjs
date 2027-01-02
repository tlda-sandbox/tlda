// A student's first visit to a homework, with the class server slow to say who
// they are. The canvas is kept by reader, so one made before the answer was
// thrown away for another as it came: the homework loaded twice, and the fonts
// of the first canvas failed with "AtomMap: key [object Object] not found".
//
// Usage, after vite build: node --import tsx tests/classroom-notebook-opens-once.browser.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as playwright from 'playwright'
import { strToU8, zipSync } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'
import { classroomSite } from './helpers/classroom-site.mjs'
import { precompressDist } from '../scripts/precompress-dist.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opens-once-')), book = path.join(dir, 'pub/static/book/homework')
fs.mkdirSync(path.join(book, 'handouts'), { recursive: true })
for (const name of ['files', 'rooms']) fs.mkdirSync(path.join(dir, name))
fs.writeFileSync(path.join(dir, 'pub/manifest.json'), '{}')
const box = (id, title, kind) => `<div id="${id}" class="callout callout-${kind}"><div class="callout-header"><div class="callout-title-container">${title}</div></div><div class="callout-body"></div></div>`
fs.writeFileSync(path.join(book, 'hw.html'), `<!doctype html><html><head><title>Beds</title></head><body><main>${box('exr-one', 'Exercise', 'exercise')}${box('ans-exr-one', 'Answer', 'answer')}</main></body></html>`)
fs.writeFileSync(path.join(book, 'handouts/hw-handout.zip'), zipSync({ 'hw/hw.qmd': strToU8('---\ntitle: Beds\n---\n\n::: {#exr-one .callout-exercise}\nExplain.\n:::\n\n::: {#ans-exr-one .callout-answer}\n\n:::\n') }))

const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: path.join(dir, 'files'), roomsRoot: path.join(dir, 'rooms'), clientLogFile: path.join(dir, 'log'), publicationManifestPath: path.join(dir, 'pub/manifest.json') })
await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
const site = await classroomSite({ port: () => backend.server.address().port }), { origin } = site, { store } = backend
store.upsertCourse({ id: 'garden', title: 'Gardening', preferredName: 'Fern' })
store.upsertAssignment({ id: 'hw', courseId: 'garden', title: 'Beds', dueAt: '2999-01-21T23:59:00-05:00', bookPageFile: 'homework/hw.html' })

const browser = await playwright[process.env.TLDA_TEST_BROWSER || 'chromium'].launch()
const device = process.env.TLDA_TEST_DEVICE ? playwright.devices[process.env.TLDA_TEST_DEVICE] : { viewport: { width: 1200, height: 838 } }
let students = 0
/** A new student opens the homework. `answer` is what becomes of the request that says who they are. */
const visit = async (answer, options = {}) => {
  const joined = await fetch(`${origin}/api/classroom/courses/garden/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ preferredName: 'Ada', universityLogin: `ada${++students}@school.example` }) })
  const context = await browser.newContext({ ...device, ...options }), page = await context.newPage()
  const pages = [], errors = []
  page.on('request', request => { if (new URL(request.url()).pathname.endsWith('/draft/page')) pages.push(request.url()) })
  page.on('pageerror', error => errors.push(error.message))
  await page.route(/\/api\/classroom\/me(\?|$)/, answer)
  await page.goto(`${origin}/classroom/assignments/hw/draft?course=garden&classroomToken=${(await joined.json()).enrollmentToken}`)
  await page.frameLocator('.classroom-reader iframe').locator('.nb-empty').first().waitFor({ timeout: 20_000 })
  await page.waitForTimeout(1000)
  await context.close()
  return { pages: pages.length, errors: errors.filter(error => /AtomMap/.test(error)).length }
}
try {
  // The reader's own files are megabytes, so they travel as the compressed copies the build makes.
  await precompressDist('dist')
  const script = fs.readdirSync('dist/assets').find(name => /^tldraw-.*\.js$/.test(name)), plain = fs.readFileSync(path.join('dist/assets', script))
  const sent = await fetch(`${origin}/assets/${script}`, { headers: { 'accept-encoding': 'gzip' } })
  assert.equal(sent.headers.get('content-encoding'), 'gzip', `${script} is sent uncompressed`)
  assert.ok(Buffer.from(await sent.arrayBuffer()).equals(plain), 'it opens to the file itself')
  console.log(`${script}: ${plain.length} bytes, sent as ${sent.headers.get('content-length')}`)

  for (const colorScheme of ['light', 'dark']) for (const wait of [0, 300, 1500]) {
    const seen = await visit(async route => {
      const response = await route.fetch()
      await route.request().frame().page().locator('.tl-canvas').first().waitFor({ state: 'attached', timeout: 1500 }).catch(() => {})
      await new Promise(resolve => setTimeout(resolve, wait))
      await route.fulfill({ response })
    }, { colorScheme })
    console.log(`${colorScheme}, answered ${wait} ms late:`, seen)
    assert.deepEqual(seen, { pages: 1, errors: 0 }, 'the homework loads once, on one canvas')
  }
  // The homework still opens when the server cannot say who is reading.
  await visit(route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"Not now"}' }))
  console.log('opens with no answer')
} finally { await browser.close(); site.close(); backend.server.close() }
process.exit(0)
