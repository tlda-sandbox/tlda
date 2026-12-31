import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { staticDocumentLinks } from '../shared/publication-redirects.mjs'
import { chapterLinks, checkFreshOutputs, omittedBookFiles, renderArgs } from './class-check-book.mjs'

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'book-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a new allocation resumes only the same book, plan, schedule and runtime', t => {
  const dir = scratch(t)
  mkdirSync(join(dir, 'course'))
  const plan = join(dir, 'plan.json'), index = join(dir, 'course/index.qmd')
  writeFileSync(plan, JSON.stringify({ pages: ['index.html'] }))
  writeFileSync(index, '# Schedule')
  const settings = { nodeDir: '/node', rRoot: '/R', appDir: '/app' }
  const commit = 'a'.repeat(40)
  const step = (job, sha = commit, paths = settings) => renderArgs(dir, sha, paths, job)
  const args = step('123'), key = args.at(-1)
  assert.deepEqual(args.slice(0, 8), ['--direct', '--', 'srun', '--jobid=123', '--overlap',
    '--ntasks=1', '--cpus-per-task=2', '--mem=12G'])
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.equal(key, step('124').at(-1))
  assert.notEqual(key, step('124', 'b'.repeat(40)).at(-1))
  assert.notEqual(key, step('124', commit, { ...settings, rRoot: '/other' }).at(-1))
  writeFileSync(index, '# Revised schedule')
  assert.notEqual(key, step('124').at(-1))
  writeFileSync(index, '# Schedule')
  writeFileSync(plan, JSON.stringify({ pages: ['index.html', 'part1.html'] }))
  assert.notEqual(key, step('124').at(-1))
  const separate = step(null)
  assert.equal(separate[0], '--cpus')
  assert.equal(separate.at(-1), '')
  for (const command of [args, separate]) execFileSync('bash', ['-n', '-c', command[command.indexOf('-c') + 1]])
})

test('no assembly until every required page and handout has arrived', t => {
  const dir = scratch(t)
  const plan = { pages: ['index.html', 'decks/a.html', 'readers/decks/a.html', 'homework/b.html', 'part3.html'],
    outputs: [{ file: 'part3.html', searchOptional: true }],
    handouts: ['assignment.zip'], assets: ['exam.pdf'] }
  const files = ['index.html', 'book/search.json', ...plan.pages.map(name => 'book/' + name), 'book/assignment.zip', 'book/exam.pdf']
  for (const path of ['decks', 'readers/decks', 'homework']) mkdirSync(join(dir, 'book', path), { recursive: true })
  const rows = [{ href: 'index.html#schedule' }, { href: 'homework/b.html' }]
  const fill = file => writeFileSync(join(dir, file), file.endsWith('.json') ? JSON.stringify(rows) : 'complete')
  for (const file of files) fill(file)
  for (const file of files) {
    rmSync(join(dir, file))
    assert.throws(() => checkFreshOutputs(dir, plan), { message: 'Missing fresh render ' + file })
    writeFileSync(join(dir, file), '')
    assert.throws(() => checkFreshOutputs(dir, plan), { message: 'Missing fresh render ' + file })
    fill(file)
  }
  checkFreshOutputs(dir, plan)
  assert.throws(() => checkFreshOutputs(dir, { ...plan, outputs: [] }), /search index/)
  const part = { href: 'part3.html' }
  writeFileSync(join(dir, 'book/search.json'), JSON.stringify([...rows, part]))
  checkFreshOutputs(dir, plan)
  for (const bad of [rows.slice(1), rows.slice(0, 1), [...rows, rows[0]], [...rows, part, part],
    [...rows, { href: 'homework/b-solutions.html' }]]) {
    writeFileSync(join(dir, 'book/search.json'), JSON.stringify(bad))
    assert.throws(() => checkFreshOutputs(dir, plan), /search index/)
  }
})

test('a whole book keeps planned and linked pages, with no old chapters, unused downloads or answer plots', () => {
  const plan = { pages: ['decks/a.html', 'chapters/b.html'], handouts: ['homework/handouts/b.zip'], assets: [] }
  const current = ['static/book/decks/a.html', 'static/book/chapters/b.html', 'static/book/homework/handouts/b.zip']
  const linked = ['static/book/homework/other.html', 'static/book/homework/handouts/other.zip']
  const retired = 'static/book/chapters/a.html'
  const key = 'static/book/homework/handouts/old-solutions.zip'
  const unused = [retired, key, 'static/book/decks/old.html', 'static/book/exams/handouts/old.pdf',
    'static/book/homework/old.solutions_files/libs/bootstrap/style.css',
    'static/book/homework/old-solutions_files/libs/quarto/runtime.js',
    'static/book/homework/old_files/figure-html/unused.svg']
  const issued = [...current, ...linked, ...unused, 'static/book/tlda-manifest.json']
  assert.deepEqual(omittedBookFiles(plan, issued, linked), unused)
  assert.deepEqual(omittedBookFiles(plan, issued, linked.map(x => x.replace('static/', 'app/'))), unused)
  for (const file of [retired, key]) {
    assert.throws(() => omittedBookFiles(plan, issued, [file]), error => error.message.includes(file))
  }
})

test('unresolved chapter sources link only to current chapters and their replacement readings', () => {
  const pages = ['chapters/chapter-a.html', 'readers/decks/chapter-a-slides.html', 'readers/decks/chapter-b-slides.html']
  const link = href => '<a href="' + href + '">Read</a>'
  assert.equal(chapterLinks(link('chapter-a.qmd#section'), 'homework/q.html', pages),
    link('../chapters/chapter-a.html#section'))
  assert.equal(chapterLinks(link('chapters/chapter-b.qmd'), 'part.html', pages),
    link('readers/decks/chapter-b-slides.html'))
  for (const other of ['other.qmd', 'chapters/chapter-c.qmd', 'https://example.org/chapter-b.qmd']) {
    assert.equal(chapterLinks(link(other), 'part.html', pages), link(other))
  }
})

test('absolute book links stay on the project site and participate in its local link check', () => {
  const destination = new URL('https://example.org/test/')
  const link = href => `<a href="${href}">view</a>`
  const resolve = (page, href) => staticDocumentLinks(link(href), page, '.', destination)
  const page = 'book/readers/decks/a.html'
  const deck = 'decks/b.html?show=1#/detail'
  for (const base of ['https://example.org/', '/test/', '/', destination.href]) {
    assert.equal(resolve(page, base + 'static/book/' + deck), link('../../' + deck))
  }
  const pdf = 'supplemental/topics.pdf'
  assert.equal(resolve('index.html', '/static/book/' + pdf), link('book/' + pdf))
  assert.equal(resolve('book/index.html', '/static/book/' + pdf), link(pdf))
  assert.equal(resolve('book/index.html', '/static/book/talk:1.html'), link('./talk:1.html'))
  const unchanged = ['https://other.example.org/static/book/' + deck, '/another/static/book/' + deck,
    '../../' + deck, '#/detail', 'https://example.org/static/archive.html']
  for (const href of unchanged) assert.equal(resolve(page, href), link(href))
  const original = link('https://example.org/static/book/' + deck)
  assert.equal(staticDocumentLinks(original, page, '.'), original)
})

test('the course checker sees the assembled book and a nonzero exit stops the publisher', t => {
  const course = scratch(t), site = scratch(t)
  mkdirSync(join(course, 'bin'))
  mkdirSync(join(site, 'static/book'), { recursive: true })
  const run = () => execFileSync('python3', ['-IB', '-c', [
    'import runpy, sys',
    'from pathlib import Path',
    'check = runpy.run_path("class-publish-check.py")["check_deck_pages"]',
    'check(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve())',
  ].join('\n'), course, site], { cwd: import.meta.dirname, stdio: 'pipe' })
  assert.throws(run, /Missing, linked or redirected file bin\/check-deck-pages.py/)
  // Probe only the command boundary. The course owns the comparison itself.
  const checker = join(course, 'bin/check-deck-pages.py')
  const probe = [
    'import sys',
    'from pathlib import Path',
    'assert Path.cwd() == Path(__file__).parent.parent',
    'assert Path(sys.argv[1]) == Path(' + JSON.stringify(site) + ').resolve() / "static/book"',
    'print("checked")',
  ].join('\n')
  writeFileSync(checker, probe + '\nsys.exit(7)\n')
  assert.throws(run, /exited 7 checking/)
  writeFileSync(checker, probe)
  assert.equal(run().toString(), '') // stdout is reserved for the Git tree ID
})
