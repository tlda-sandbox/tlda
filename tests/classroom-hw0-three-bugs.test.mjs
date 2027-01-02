import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { createClassroomBackend } from '../server/classroom-app.mjs'
import { correctedParts, homeworkParts } from '../server/lib/classroom-homework-corrections.mjs'

process.env.TLDA_TOKEN_RW ||= 'hw0-three-bugs-test-bearer'
registerHooks({
  load(url, context, next) {
    if (/\.(?:svg|png)(?:[?#]|$)/i.test(url)) return { format: 'module', source: 'export default "data:image/png;base64,"', shortCircuit: true }
    return next(url, context)
  },
})

const SAMPLE_QMD = `---
title: "Homework 0"
---

::: {.callout-exercise #exr-1}
## Exercise 1
Write something.
:::

::: {.callout-answer #ans-exr-1}
My answer to exercise 1.
:::

::: {.callout-exercise #exr-2}
## Exercise 2
Run code and add a photo.
:::

::: {.callout-answer #ans-exr-2}
\`\`\`{r}
x <- 1
\`\`\`
:::
`

test('homeworkParts and correctedParts ignore .qmd.support/baseline.txt and internal support folders while tracking real data files', () => {
  const beganFiles = [
    { path: 'homework-00.qmd.support/baseline.txt', bytes: Buffer.from('v1 baseline\n') },
    { path: 'homework-00/homework-00.qmd.support/baseline.txt', bytes: Buffer.from('nested v1\n') },
    { path: '.support/notes.txt', bytes: Buffer.from('internal v1\n') },
    { path: '.quarto/cache.json', bytes: Buffer.from('{"v":1}') },
    { path: '_extensions/tlda/meta.json', bytes: Buffer.from('{"v":1}') },
    { path: '__MACOSX/data.csv', bytes: Buffer.from('junk1') },
    { path: 'data/heights.txt', bytes: Buffer.from('170\n180\n') },
    { path: 'survey.csv', bytes: Buffer.from('a,b\n1,2\n') },
  ]
  const postedOnlySupportChanged = [
    { path: 'homework-00.qmd.support/baseline.txt', bytes: Buffer.from('v2 baseline changed\n') },
    { path: 'homework-00/homework-00.qmd.support/baseline.txt', bytes: Buffer.from('nested v2\n') },
    { path: '.support/notes.txt', bytes: Buffer.from('internal v2\n') },
    { path: '.quarto/cache.json', bytes: Buffer.from('{"v":2}') },
    { path: '_extensions/tlda/meta.json', bytes: Buffer.from('{"v":2}') },
    { path: '__MACOSX/data.csv', bytes: Buffer.from('junk2') },
    { path: 'data/heights.txt', bytes: Buffer.from('170\n180\n') },
    { path: 'survey.csv', bytes: Buffer.from('a,b\n1,2\n') },
  ]

  const began = homeworkParts(SAMPLE_QMD, beganFiles)
  assert.equal(began['/homework-00.qmd.support/baseline.txt'], undefined)
  assert.equal(began['/homework-00/homework-00.qmd.support/baseline.txt'], undefined)
  assert.equal(began['/.support/notes.txt'], undefined)
  assert.equal(began['/.quarto/cache.json'], undefined)
  assert.equal(began['/_extensions/tlda/meta.json'], undefined)
  assert.equal(began['/__MACOSX/data.csv'], undefined)
  assert.ok(began['/data/heights.txt'], 'real .txt data file must still be tracked')
  assert.ok(began['/survey.csv'], 'real .csv data file must still be tracked')

  const postedSameData = homeworkParts(SAMPLE_QMD, postedOnlySupportChanged)
  const diffSupportOnly = correctedParts({ began, posted: postedSameData })
  assert.deepEqual(diffSupportOnly.data, [])
  assert.deepEqual(diffSupportOnly.exercises, [])

  // Even if legacy snapshots already stored a baseline.txt key, correctedParts ignores it.
  const diffLegacySnapshot = correctedParts({
    began: { ...began, '/homework-00.qmd.support/baseline.txt': 'oldhash' },
    posted: { ...postedSameData, '/homework-00.qmd.support/baseline.txt': 'newhash' },
  })
  assert.deepEqual(diffLegacySnapshot.data, [])

  // Real student data file updates still trigger a data correction notice.
  const postedRealDataChanged = homeworkParts(SAMPLE_QMD, [
    ...postedOnlySupportChanged.filter(f => f.path !== 'data/heights.txt'),
    { path: 'data/heights.txt', bytes: Buffer.from('171\n182\n') },
  ])
  const diffRealData = correctedParts({ began, posted: postedRealDataChanged })
  assert.deepEqual(diffRealData.data, ['data/heights.txt'])
})

test('unsigned-in /?course=<id> preserves course and routes to join page without breaking signed-in students or instructors', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-course-join-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const filesDir = join(root, 'files')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(filesDir, { recursive: true })

  const backend = createClassroomBackend({
    database: join(dataDir, 'classroom.db'),
    filesRoot: filesDir,
    roomsRoot: join(dataDir, 'rooms'),
    clientLogFile: join(dataDir, 'client.log'),
  })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(() => backend.close())

  backend.store.upsertCourse({ id: 'qtm285-spring27', title: 'QTM 285', preferredName: 'Prof' })
  backend.store.registerStudent({ courseId: 'qtm285-spring27', preferredName: 'Ada', universityLogin: 'ada', enrollmentToken: 'tok-ada' })
  backend.store.registerInstructor({ courseId: 'qtm285-spring27', displayName: 'Prof', universityLogin: 'prof', token: 'tok-prof' })

  const base = `http://127.0.0.1:${backend.server.address().port}`

  // Unsigned-in visitor opening /?course=<id> gets sent to the course's join/sign-in page.
  const unauthCourse = await fetch(`${base}/?course=qtm285-spring27`, { redirect: 'manual' })
  assert.equal(unauthCourse.status, 302)
  assert.equal(unauthCourse.headers.get('location'), '/app.html?course=qtm285-spring27&workspace=classroom-register')

  // Signed-in student opening /?course=<id> keeps course without being bounced to registration.
  const studentCourse = await fetch(`${base}/?course=qtm285-spring27`, {
    redirect: 'manual',
    headers: { cookie: 'tlda_classroom_token=tok-ada' },
  })
  assert.equal(studentCourse.status, 302)
  assert.equal(studentCourse.headers.get('location'), '/app.html?course=qtm285-spring27')

  // Signed-in instructor opening /?course=<id> keeps course without being bounced to registration.
  const instructorCourse = await fetch(`${base}/?course=qtm285-spring27`, {
    redirect: 'manual',
    headers: { cookie: 'tlda_classroom_token=tok-prof' },
  })
  assert.equal(instructorCourse.status, 302)
  assert.equal(instructorCourse.headers.get('location'), '/app.html?course=qtm285-spring27')

  // Bare / still redirects cleanly to /app.html.
  const bareRoot = await fetch(`${base}/`, { redirect: 'manual' })
  assert.equal(bareRoot.status, 302)
  assert.equal(bareRoot.headers.get('location'), '/app.html')

  // Special links (transfer / location) preserve query params verbatim.
  const transferLink = await fetch(`${base}/?course=qtm285-spring27&transfer=code123`, { redirect: 'manual' })
  assert.equal(transferLink.status, 302)
  assert.equal(transferLink.headers.get('location'), '/app.html?course=qtm285-spring27&transfer=code123')
})

test('clicking empty bottom space of another answer box moves focus there so + photo lands in the clicked answer', async t => {
  const html = `<!doctype html><html><head></head><body><main id="quarto-document-content">
    <div id="exr-1" class="callout callout-exercise"><div class="callout-header"><div class="callout-title-container">Exercise 1</div></div><div class="callout-body-container callout-body"><p>Write something.</p></div></div>
    <div id="ans-exr-1" class="callout callout-answer"><div class="callout-header"><div class="callout-title-container">Answer</div></div><div class="callout-body-container callout-body"><p>My answer to exercise 1.</p></div></div>
    <div id="exr-2" class="callout callout-exercise"><div class="callout-header"><div class="callout-title-container">Exercise 2</div></div><div class="callout-body-container callout-body"><p>Run code and add a photo.</p></div></div>
    <div id="ans-exr-2" class="callout callout-answer"><div class="callout-header"><div class="callout-title-container">Answer</div></div><div class="callout-body-container callout-body"><div class="cell"><div class="sourceCode cell-code"><pre class="sourceCode r"><code class="sourceCode r">x &lt;- 1</code></pre></div></div></div></div>
  </main></body></html>`

  const dom = new JSDOM(html, { url: 'https://class.example/classroom/assignments/hw0/draft/page', pretendToBeVisual: true })
  const saved = {}
  const setGlobal = (key, value) => {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  setGlobal('window', dom.window)
  setGlobal('document', dom.window.document)
  setGlobal('location', dom.window.location)
  setGlobal('Element', dom.window.Element)
  setGlobal('HTMLElement', dom.window.HTMLElement)
  setGlobal('Node', dom.window.Node)
  setGlobal('Event', dom.window.Event)
  setGlobal('MouseEvent', dom.window.MouseEvent)
  setGlobal('KeyboardEvent', dom.window.KeyboardEvent)
  setGlobal('File', dom.window.File)
  setGlobal('FileReader', dom.window.FileReader)
  setGlobal('localStorage', dom.window.localStorage)
  setGlobal('getSelection', () => ({ isCollapsed: true, toString: () => '' }))
  setGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window))
  setGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  setGlobal('MutationObserver', dom.window.MutationObserver)
  setGlobal('requestAnimationFrame', cb => setTimeout(() => cb(Date.now()), 0))
  setGlobal('cancelAnimationFrame', id => clearTimeout(id))
  setGlobal('CSS', { escape: s => s })
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })

  t.after(() => {
    for (const [key, desc] of Object.entries(saved)) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  })

  // Stub minimal editor module so clicking pieces/gaps opens synchronously in JSDOM.
  const makeFakeEditor = (parent, initialText) => {
    let current = initialText
    const viewDom = dom.window.document.createElement('div')
    viewDom.className = 'cm-editor'
    viewDom.tabIndex = 0
    parent.append(viewDom)
    return {
      view: { dom: viewDom, hasFocus: true, coordsAtPos: () => ({ top: 0, bottom: 20 }) },
      get text() { return current },
      get caret() { return current.length },
      focus() { viewDom.focus() },
      insert(content) { current += content },
      follow(next) { current = next },
      destroy() { viewDom.remove() },
    }
  }
  const fakeEditorModule = {
    setVim() {},
    createProseEditor: (parent, text) => makeFakeEditor(parent, text),
    createCodeEditor: (parent, code) => makeFakeEditor(parent, code),
  }

  const uploaded = []
  let draftText = SAMPLE_QMD
  const adapter = {
    name: 'classroom',
    capabilities: { text: true, pdfs: true, pollIntervalMs: 0 },
    async openDraft() {
      return {
        document: draftText,
        publishedDocument: SAMPLE_QMD,
        update(next) { draftText = next },
        async save() {},
      }
    },
    async listLibrary() { return { questions: {} } },
    async addMedia(scope, payload) {
      const idx = uploaded.length + 1
      const item = { id: payload.id, kind: 'photo', name: `Photo ${idx}`, path: `photos/${scope}-photo-${idx}.png`, url: `data:image/png;base64,AA==` }
      uploaded.push({ scope, item })
      return { photos: uploaded.filter(u => u.scope === scope).map(u => u.item), tables: [] }
    },
  }

  const { mountNotebook } = await import('../packages/tlda-notebook/src/runtime/notebook.mjs')
  const body = dom.window.document.querySelector('#quarto-document-content')
  const nb = await mountNotebook({
    adapter,
    loadEditor: async () => fakeEditorModule,
    body,
    lockedByDefault: true,
    host: dom.window.document.body,
  })

  // Assign deterministic layout boxes: Exercise 1 at y=100..140, Exercise 2 box at y=220..380
  // with its code chunk at y=240..300 and empty bottom space at y=300..380.
  const rect = (left, top, width, height) => ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top })
  const ans1 = body.querySelector('#ans-exr-1')
  const ans1Para = ans1.querySelector('p')
  const ans2 = body.querySelector('#ans-exr-2')
  const ans2Body = ans2.querySelector('.callout-body')
  const ans2Cell = ans2.querySelector('.nb-cell')
  assert.ok(ans1Para && ans2Body && ans2Cell, 'expected Exercise 1 paragraph and Exercise 2 code cell')

  ans1.getBoundingClientRect = () => rect(40, 80, 700, 80)
  ans1Para.getBoundingClientRect = () => rect(60, 100, 660, 40)
  ans2.getBoundingClientRect = () => rect(40, 220, 700, 160)
  ans2Body.getBoundingClientRect = () => rect(60, 230, 660, 150)
  ans2Cell.getBoundingClientRect = () => rect(60, 240, 660, 60)

  const clickAt = (el, clientX, clientY) => {
    el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, clientX, clientY }))
  }

  // 1. Click inside Exercise 1's answer -> active editor opens in exr-1.
  clickAt(ans1Para, 100, 120)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(nb.active, 'Exercise 1 editor should open on click')
  assert.ok(ans1.contains(nb.active.holder), 'active editor should be inside Exercise 1')

  // 2. Click empty space 8px above bottom edge of Exercise 2's answer box (under its code chunk).
  clickAt(ans2Body, 200, 372)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(nb.active, 'clicking empty bottom space of Exercise 2 should open cursor in Exercise 2')
  assert.ok(ans2.contains(nb.active.holder), 'active editor must move into Exercise 2, not stay in Exercise 1')

  // 3. Choose a photo via + library: must save under exr-2 and insert into Exercise 2, never Exercise 1.
  const photo1 = new dom.window.File(['fake-png'], 'work.png', { type: 'image/png' })
  await nb.library.addFile(photo1)
  assert.equal(uploaded.length, 1)
  assert.equal(uploaded[0].scope, 'exr-2', 'photo must target exr-2, not exr-1')
  const afterFirst = nb.currentText()
  const exr1Section = afterFirst.slice(afterFirst.indexOf('#ans-exr-1'), afterFirst.indexOf('#exr-2'))
  const exr2Section = afterFirst.slice(afterFirst.indexOf('#ans-exr-2'))
  assert.doesNotMatch(exr1Section, /exr-2-photo-1\.png/, 'photo must not land in Exercise 1')
  assert.match(exr2Section, /!\[Photo 1\]\(photos\/exr-2-photo-1\.png\)/, 'photo must land in Exercise 2')

  // 4. Also verify clicking in Exercise 2's horizontal padding (left of cell.left) while Exercise 1 was last touched.
  clickAt(ans1Para, 100, 120)
  await new Promise(resolve => setTimeout(resolve, 20))
  nb.close()
  assert.equal(nb.active, null)
  // Click inside ans2 left padding (x=45 < cell.left=60, y=372).
  clickAt(ans2, 45, 372)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(nb.active && ans2.contains(nb.active.holder), 'clicking side/bottom padding inside Exercise 2 must focus Exercise 2')
  const photo2 = new dom.window.File(['fake-png-2'], 'work2.png', { type: 'image/png' })
  await nb.library.addFile(photo2)
  assert.equal(uploaded[1].scope, 'exr-2', 'second photo must also target exr-2')
})
