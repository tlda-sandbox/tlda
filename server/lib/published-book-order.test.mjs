// Posting a page changes that page's entry in the site's contents list and
// nothing else. The course's own list can be ahead of the site's; taking all of
// it is a separate step (`courseContentsList` shows what that would change).
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { courseContentsList, refreshPublishedSiteReader } from './publish-copy.mjs'

const page = (title, h1 = title) => `<!doctype html><html><head><meta name="generator" content="quarto-1.9.38">`
  + `<title>${title} – The Course</title></head><body><header><h1 class="title">${h1}</h1></header><p>Text.</p></body></html>`
const deck = title => `<!doctype html><html><head><meta name="generator" content="quarto-1.9.38"><title>${title}</title></head>`
  + `<body><div class="reveal"><div class="slides"><section id="title-slide"><h1 class="title">${title}</h1></section>`
  + '<section id="one" class="slide level2"><h2>One</h2></section></div></div></body></html>'

async function site(files) {
  const root = await mkdtemp(join(tmpdir(), 'published-book-order-'))
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true })
    await writeFile(join(root, rel), content)
  }
  execFileSync('git', ['init', root], { stdio: 'ignore' })
  execFileSync('git', ['-C', root, 'add', '.'])
  return root
}

const source = file => ({ type: 'project-source', format: 'qmd', file })
const files = {
  'app.html': 'installed app',
  'manifest.json': JSON.stringify({ documents: { course: { classroomCourseId: 'course', pages: 1, pageFiles: [] } } }),
  'static/index.html': page('The Course'),
  'static/book/index.html': page('The Course'),
  'static/book/part2.html': page('Two-Sample Problems'),
  'static/book/chapters/comparing.html': page('Comparing Two Groups', '<span class="chapter-number">9</span>&nbsp; <span class="chapter-title">Comparing Two Groups</span>'),
  'static/book/chapters/why.html': page('Why Randomization Works'),
  'static/book/chapters/precision.html': page('Precision and Power'),
  'static/book/homework/hw6.html': page('HW6'),
  'static/book/homework/hw6-solutions.html': page('HW6'),
  'static/book/decks/nov03.html': deck('Why Randomization Works'),
  'static/book/chapters/retired.html': page('A Retired Chapter', '<span class="chapter-number">4</span>&nbsp; <span class="chapter-title">A Retired Chapter</span>'),
  // The last full render's manifest: an old order, a retired chapter, no WRW,
  // and the index titled with a chapter's name by a render that got it wrong.
  'static/book/tlda-manifest.json': JSON.stringify({ version: 1, kind: 'tlda', pages: [
    { file: 'index.html', title: 'Comparing Two Groups', source: source('index.qmd') },
    { file: 'chapters/retired.html', title: 'A Retired Chapter', source: source('chapters/retired.qmd') },
    { file: 'chapters/precision.html', title: 'Precision and Power', source: source('chapters/precision.qmd') },
    { file: 'homework/hw6.html', title: 'HW6', source: source('homework/hw6.qmd') },
    { file: 'homework/hw6-solutions.html', title: 'HW6 solutions', variant: 'solutions', source: source('homework/hw6.qmd') },
  ] }),
}
// `declaredEntriesOfRevision`'s answer for the current `book.chapters`; one
// declared root (`chapters/unposted.qmd`) has no posted page.
const bookEntries = [
  { path: 'index.qmd', level: 'part' },
  { path: 'part2.qmd', level: 'part' },
  { path: 'chapters/comparing.qmd' },
  { path: 'chapters/why.qmd' },
  { path: 'chapters/precision.qmd' },
  { path: 'chapters/unposted.qmd' },
  { path: 'homework/hw6.qmd' },
  { path: 'decks/nov03.qmd' },
]

const json = async (root, file) => JSON.parse(await readFile(join(root, file), 'utf8'))
const listPath = 'static/book/tlda-manifest.json'

test('posting a new page adds one entry, after its nearest earlier neighbor, and leaves the rest byte for byte', async t => {
  const root = await site(files)
  t.after(() => rm(root, { recursive: true, force: true }))
  // The site as an earlier post left it, with headings and titles of its own.
  await refreshPublishedSiteReader(root, { decorateFiles: [], bookEntries })
  const pagesBefore = await json(root, 'page-info.json')
  const tocBefore = await json(root, 'toc.json')
  for (const row of tocBefore) row.title = `Kept: ${row.title}`
  await writeFile(join(root, 'toc.json'), JSON.stringify(tocBefore))
  const listBefore = (await json(root, listPath)).pages

  const why = 'static/book/chapters/why.html'
  const refreshed = await refreshPublishedSiteReader(root, { decorateFiles: [why], bookEntries })
  // comparing.html and part2.html are declared nearer, but the site lists neither.
  assert.deepEqual(refreshed.listChanges, ['chapters/why.html is added after index.html'])
  const list = (await json(root, listPath)).pages
  const at = list.findIndex(entry => entry.file === 'chapters/why.html')
  assert.deepEqual(list[at], { file: 'chapters/why.html', title: 'Why Randomization Works', source: source('chapters/why.qmd') })
  assert.equal(list[at - 1].file, 'index.html')
  assert.equal(JSON.stringify(list.toSpliced(at, 1)), JSON.stringify(listBefore))

  const others = rows => JSON.stringify(rows.filter(row => row.file !== why))
  const pages = await json(root, 'page-info.json')
  assert.equal(pages.length, pagesBefore.length)
  for (const page of pagesBefore) if (page.file !== why) assert.equal(others([page]), others([pages.find(row => row.file === page.file)]))
  // Another page's headings change only in the page number they point at.
  const toc = await json(root, 'toc.json')
  const headings = (rows, order, file) => JSON.stringify(rows.filter(row => order[row.page - 1].file === file).map(row => ({ ...row, page: 0 })))
  for (const { file } of pagesBefore) if (file !== why) assert.equal(headings(toc, pages, file), headings(tocBefore, pagesBefore, file))
  assert.ok(toc.some(row => pages[row.page - 1].file === why && row.title === 'Why Randomization Works'))
})

test('posting a page the site already lists changes only its own entry, wherever the course now puts it', async t => {
  const root = await site(files)
  t.after(() => rm(root, { recursive: true, force: true }))
  const before = (await json(root, listPath)).pages
  await writeFile(join(root, 'static/book/chapters/precision.html'), page('Precision, Power, and Cost'))
  const refreshed = await refreshPublishedSiteReader(root, { decorateFiles: ['static/book/chapters/precision.html'], bookEntries })
  assert.deepEqual(refreshed.listChanges, ['chapters/precision.html is now titled "Precision, Power, and Cost", not "Precision and Power"'])
  const after = (await json(root, listPath)).pages
  assert.equal(after[0].title, 'Comparing Two Groups', 'a wrong title on another page waits for that page')
  before[2] = { ...before[2], title: 'Precision, Power, and Cost' }
  assert.equal(JSON.stringify(after), JSON.stringify(before))

  const again = await refreshPublishedSiteReader(root, { decorateFiles: ['static/book/chapters/precision.html'], bookEntries })
  assert.deepEqual(again.listChanges, [])
  assert.ok(!again.files.includes(listPath))
})

test('a page the course does not declare is posted without entering the contents list', async t => {
  const root = await site({ ...files, 'static/book/decks/extra.html': deck('An Extra Deck') })
  t.after(() => rm(root, { recursive: true, force: true }))
  const refreshed = await refreshPublishedSiteReader(root, { decorateFiles: ['static/book/decks/extra.html'], bookEntries })
  assert.deepEqual(refreshed.listChanges, [])
  assert.equal(await readFile(join(root, listPath), 'utf8'), files[listPath])
  assert.ok((await json(root, 'page-info.json')).some(entry => entry.file === 'static/book/decks/extra.html'))
})

test('the course\'s whole list is shown without changing the site', async t => {
  const root = await site(files)
  t.after(() => rm(root, { recursive: true, force: true }))
  const { previous, pages } = await courseContentsList(root, bookEntries)
  assert.equal(previous.length, 5)
  assert.deepEqual(pages.map(entry => entry.file), [
    'index.html', 'part2.html', 'chapters/comparing.html', 'chapters/why.html', 'chapters/precision.html',
    'homework/hw6.html', 'homework/hw6-solutions.html', 'decks/nov03.html',
  ])
  assert.equal(pages[0].title, 'The Course')
  assert.equal(pages.at(-1).variant, 'slides')
  assert.equal(await readFile(join(root, listPath), 'utf8'), files[listPath])
  await assert.rejects(courseContentsList(root, [{ path: 'chapters/unposted.qmd' }]),
    /None of the course's 1 declared entries has a posted page under static\/book/)
})

test('existing solution pages retain their handout association inside and outside book order', async t => {
  const path = 'static/book/tlda-manifest.json'
  for (const placement of ['listed', 'unlisted', 'orphan']) {
    const manifest = JSON.parse(files[path])
    const key = manifest.pages.pop()
    delete key.variant
    if (placement === 'listed') manifest.pages.push(key)
    if (placement === 'orphan') manifest.pages.pop()
    const root = await site({ ...files, [path]: JSON.stringify(manifest) })
    t.after(() => rm(root, { recursive: true, force: true }))
    await refreshPublishedSiteReader(root, { decorateFiles: [] })
    const pages = JSON.parse(await readFile(join(root, 'page-info.json'), 'utf8'))
    const solution = pages.find(page => page.file === 'static/book/homework/hw6-solutions.html')
    assert.equal(solution.variant, 'solutions')
    assert.deepEqual(solution.source, placement === 'orphan' ? undefined : key.source)
    assert.deepEqual(JSON.parse(await readFile(join(root, path), 'utf8')).pages.map(page => page.file),
      manifest.pages.map(page => page.file))
  }
})

test('without named pages every listed page is titled again from its own bytes', async t => {
  const root = await site(files)
  t.after(() => rm(root, { recursive: true, force: true }))
  await refreshPublishedSiteReader(root)
  const before = JSON.parse(files[listPath]).pages
  const after = (await json(root, listPath)).pages
  assert.deepEqual(after.map(entry => entry.file), before.map(entry => entry.file))
  assert.equal(after[0].title, 'The Course')
})

// A deck that opts into a reading view is published with that view as its
// chapter: the course publisher places the reader's rendered tree under
// static/book/readers/, mirroring the source tree.
test('a deck whose reading view is posted is listed by its reader, and its slides leave the order', async t => {
  const root = await site({
    ...files,
    'static/book/readers/decks/nov03.html': page('Why Randomization Works'),
  })
  try {
    await refreshPublishedSiteReader(root, { decorateFiles: ['static/book/decks/nov03.html'], bookEntries })
    const manifest = JSON.parse(await readFile(join(root, 'static/book/tlda-manifest.json'), 'utf8'))
    const order = manifest.pages.map(entry => entry.file)
    assert.equal(order.at(-1), 'readers/decks/nov03.html', 'the reader takes the deck root\'s place')
    assert.ok(!order.includes('decks/nov03.html'), 'the slides are not in the order')
    const reader = manifest.pages.find(entry => entry.file === 'readers/decks/nov03.html')
    assert.equal(reader.title, 'Why Randomization Works')
    assert.equal(reader.variant, undefined, 'a reading page is not a deck')
    assert.equal(reader.source.file, 'decks/nov03.qmd')
    // The slides stay openable: after the members, with the other pages outside the order.
    const pages = JSON.parse(await readFile(join(root, 'page-info.json'), 'utf8')).map(entry => entry.file)
    assert.ok(pages.indexOf('static/book/decks/nov03.html') > pages.indexOf('static/book/readers/decks/nov03.html'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
