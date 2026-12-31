import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import test from 'node:test'
import express from 'express'
import { zipSync } from 'fflate'

import {
  BOOK_PROJECT_TYPES,
  findQuartoProjectConfigSync,
  isAnyProjectConfig,
  isBookConfig,
  isBookProjectType,
} from '../../shared/quarto-project-config.mjs'
import {
  filterAuthoringPreRenderEntries,
  isEligibleQuartoConfig,
} from './build-quarto-project.mjs'
import { compileQuartoRoot, deckProfileInvocation } from './build-quarto-root.mjs'
import {
  findTldaManifest,
  findTldaManifests,
  pageInfoFromTldaManifest,
  readTldaManifest,
} from './tlda-manifest.mjs'
import { refreshPublishedSiteReader } from './publish-copy.mjs'
import { assertCleanHandoutArchive } from './student-companions.mjs'
import { createClassroomDraftPageRouter } from './classroom-notebook-route.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

test('Quarto rejects a declared notebook when its successful render omits the runtime', async t => {
  const projectDir = mkdtempSync(join(tmpdir(), 'homework-notebook-output-'))
  t.after(() => rmSync(projectDir, { recursive: true, force: true }))
  const root = 'homework.qmd'
  writeFileSync(join(projectDir, root), '---\nformat: hw-notebook-html\n---\n')

  const compile = body => compileQuartoRoot({ projectDir, root, log: () => {}, execQuarto: async (_bin, args) => {
    assert.deepEqual(args, ['render', root, '--to', 'hw-notebook-html'])
    writeFileSync(join(projectDir, 'homework.html'), `<html><body>${body}</body></html>`)
    return { stdout: '', stderr: 'Output created: homework.html\n' }
  } })

  await assert.rejects(compile('<script type="application/x-quarto-qmd" data-hw-notebook-source></script>'),
    /homework\.qmd: declared hw-notebook-html, but .*homework\.html contains no homework notebook runtime script/)
  await compile('<script src="site_libs/hw-notebook-runtime/classroom-notebook.js" data-hw-notebook></script>')
})

test('shared book project-type helpers recognize book, tlda, and halfass-book uniformly', () => {
  assert.deepEqual(BOOK_PROJECT_TYPES, ['book', 'tlda', 'halfass-book'])
  assert.equal(isBookProjectType('book'), true)
  assert.equal(isBookProjectType('tlda'), true)
  assert.equal(isBookProjectType('halfass-book'), true)
  assert.equal(isBookProjectType('default'), false)
  assert.equal(isBookProjectType('website'), false)
  assert.equal(isBookProjectType(undefined), false)

  assert.equal(isBookConfig({ project: { type: 'tlda' } }), true)
  assert.equal(isBookConfig({ project: { type: 'halfass-book' } }), true)
  assert.equal(isBookConfig({ book: { chapters: ['index.qmd'] } }), true)
  assert.equal(isBookConfig({ project: { type: 'default' } }), false)

  assert.equal(isAnyProjectConfig({ project: { type: 'halfass-book' } }), true)
  assert.equal(isEligibleQuartoConfig({ project: { type: 'halfass-book' } }), true)
  assert.equal(isEligibleQuartoConfig({ project: { type: 'default' } }), true)

  const dir = mkdtempSync(join(tmpdir(), 'halfass-config-'))
  try {
    writeFileSync(join(dir, '_quarto.yml'), 'project:\n  type: halfass-book\nbook:\n  chapters:\n    - index.qmd\n')
    const found = findQuartoProjectConfigSync(dir)
    assert.equal(found?.rel, '_quarto.yml')
    assert.equal(found?.parsed?.project?.type, 'halfass-book')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deckProfileInvocation treats halfass-book as a book project for RevealJS deck profiles', () => {
  const dir = mkdtempSync(join(tmpdir(), 'halfass-deck-'))
  try {
    mkdirSync(join(dir, 'slides'), { recursive: true })
    writeFileSync(join(dir, '_quarto.yml'), [
      'project:',
      '  type: halfass-book',
      'book:',
      '  chapters:',
      '    - index.qmd',
      '    - slides/lecture1.qmd',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'slides/lecture1.qmd'), [
      '---',
      'title: "Lecture 1"',
      'format: revealjs',
      '---',
      '',
      '## Slide 1',
      '',
    ].join('\n'))

    const invocation = deckProfileInvocation(dir, 'slides/lecture1.qmd')
    assert.equal(invocation.isDeck, true)
    assert.equal(invocation.needsEphemeralProfile, true)
    assert.ok(invocation.args.includes('--profile'))
    assert.ok(invocation.args.includes('--to'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tlda-manifest supports both tlda-manifest.json and halfass-manifest.json and rejects duplicates or kind mismatches', () => {
  const halfassPages = pageInfoFromTldaManifest({
    version: 1,
    kind: 'halfass-book',
    pages: [
      {
        file: 'chapters/ch1.html',
        title: 'Estimation',
        chapterNumber: '1',
        kind: 'chapter',
        source: { type: 'project-source', format: 'qmd', file: 'chapters/ch1.qmd' },
      },
      {
        file: 'slides/deck1.html',
        title: 'Lecture 1',
        chapterNumber: null,
        kind: 'deck',
        source: { type: 'project-source', format: 'qmd', file: 'slides/deck1.qmd' },
      },
    ],
  }, { prefix: '_book', manifestLabel: 'halfass-manifest.json' })
  assert.deepEqual(halfassPages.map(p => p.file), ['_book/chapters/ch1.html', '_book/slides/deck1.html'])
  assert.equal(halfassPages[0].title, 'Estimation')

  const root = mkdtempSync(join(tmpdir(), 'halfass-manifest-read-'))
  try {
    const bookDir = join(root, '_book')
    mkdirSync(join(bookDir, 'chapters'), { recursive: true })
    writeFileSync(join(bookDir, 'chapters/ch1.html'), '<html><body><h1>Estimation</h1></body></html>')
    writeFileSync(join(bookDir, 'halfass-manifest.json'), JSON.stringify({
      version: 1,
      kind: 'halfass-book',
      pages: [{
        file: 'chapters/ch1.html',
        title: 'Estimation',
        chapterNumber: '1',
        kind: 'chapter',
        source: { type: 'project-source', format: 'qmd', file: 'chapters/ch1.qmd' },
      }],
    }))

    assert.deepEqual(findTldaManifests(root).map(p => relative(root, p)), ['_book/halfass-manifest.json'])
    assert.equal(relative(root, findTldaManifest(root)), '_book/halfass-manifest.json')
    const read = readTldaManifest(root)
    assert.equal(read?.kind, 'halfass-book')
    assert.equal(read?.pageInfo.length, 1)
    assert.equal(read?.pageInfo[0].file, '_book/chapters/ch1.html')

    // Filename/kind mismatch fails clearly
    writeFileSync(join(bookDir, 'halfass-manifest.json'), JSON.stringify({
      version: 1,
      kind: 'tlda',
      pages: [],
    }))
    assert.throws(() => readTldaManifest(root), /expected version 1, kind "halfass-book"/)

    // Coexisting tlda-manifest.json and halfass-manifest.json fails clearly
    writeFileSync(join(bookDir, 'tlda-manifest.json'), JSON.stringify({ version: 1, kind: 'tlda', pages: [] }))
    assert.throws(() => findTldaManifest(root), /Multiple book manifest.*tlda-manifest\.json.*halfass-manifest\.json/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('refreshPublishedSiteReader updates halfass-manifest.json sites, enriches decks, and rejects duplicate manifests', async () => {
  const siteDir = mkdtempSync(join(tmpdir(), 'halfass-publish-copy-'))
  const git = (...args) => execFileSync('git', ['-C', siteDir, ...args], { stdio: 'pipe' })
  try {
    git('init', '-q')
    git('config', 'user.email', 'test@example.org')
    git('config', 'user.name', 'Test')

    mkdirSync(join(siteDir, 'static/book/chapters'), { recursive: true })
    mkdirSync(join(siteDir, 'static/book/slides'), { recursive: true })
    writeFileSync(join(siteDir, 'app.html'), '<!doctype html><html><head></head><body></body></html>')
    writeFileSync(join(siteDir, 'manifest.json'), JSON.stringify({
      documents: {
        course: { title: 'Course', format: 'qmd', classroomCourseId: 'course-1' },
      },
    }, null, 2))
    writeFileSync(join(siteDir, 'static/index.html'), '<!doctype html><html><head><title>Course Home</title></head><body><h1>Home</h1></body></html>')
    writeFileSync(
      join(siteDir, 'static/book/chapters/ch1.html'),
      '<!doctype html><html><head><meta name="generator" content="quarto-1.6"><title>1 Estimation – Course</title></head><body><h1 class="title"><span class="chapter-number">1</span> <span class="chapter-title">Updated Estimation</span></h1></body></html>',
    )
    writeFileSync(
      join(siteDir, 'static/book/slides/deck1.html'),
      '<!doctype html><html><head><meta name="generator" content="quarto-1.6"><title>Lecture 1</title></head><body><div class="reveal"><div class="slides"><section id="title-slide" class="quarto-title-block"><h1 class="title">Lecture 1</h1></section><section id="s1"><h2>Slide One</h2></section></div></div></body></html>',
    )
    writeFileSync(join(siteDir, 'static/book/halfass-manifest.json'), JSON.stringify({
      version: 1,
      kind: 'halfass-book',
      pages: [
        {
          file: 'chapters/ch1.html',
          title: 'Stale Title',
          chapterNumber: '1',
          kind: 'chapter',
          source: { type: 'project-source', format: 'qmd', file: 'chapters/ch1.qmd' },
        },
        {
          file: 'slides/deck1.html',
          title: 'Lecture 1',
          chapterNumber: null,
          kind: 'deck',
          source: { type: 'project-source', format: 'qmd', file: 'slides/deck1.qmd' },
        },
      ],
    }, null, 2))

    git('add', '.')
    git('commit', '-q', '-m', 'seed')

    const refreshed = await refreshPublishedSiteReader(siteDir)
    assert.ok(refreshed.files.includes('static/book/halfass-manifest.json'))
    assert.equal(refreshed.pages, 3)

    const updatedManifest = JSON.parse(readFileSync(join(siteDir, 'static/book/halfass-manifest.json'), 'utf8'))
    assert.equal(updatedManifest.kind, 'halfass-book')
    assert.equal(updatedManifest.pages[0].title, 'Updated Estimation')
    assert.equal(updatedManifest.pages[0].chapterNumber, '1')

    const pageInfo = JSON.parse(readFileSync(join(siteDir, 'page-info.json'), 'utf8'))
    const deckEntry = pageInfo.find(p => p.file === 'static/book/slides/deck1.html')
    assert.equal(deckEntry?.variant, 'slides')
    assert.equal(deckEntry?.map, 'static/book/slides/deck1.html')
    assert.ok(Array.isArray(deckEntry?.slides) && deckEntry.slides.length >= 1)

    // Duplicate manifest in static/book fails closed
    writeFileSync(join(siteDir, 'static/book/tlda-manifest.json'), JSON.stringify({ version: 1, kind: 'tlda', pages: [] }))
    await assert.rejects(
      () => refreshPublishedSiteReader(siteDir),
      /Multiple book manifests found in published site/,
    )
  } finally {
    rmSync(siteDir, { recursive: true, force: true })
  }
})

test('hw-notebook authoring filter, CLI stripper, and Classroom draft route single-script injection work cleanly', async () => {
  // 1. Authoring pre-render filter skips hw-notebook handout scripts while keeping user hooks
  const kept = filterAuthoringPreRenderEntries([
    'bin/build-handouts.py',
    'node _extensions/hw-notebook/render-handout.mjs homework/hw1.qmd',
    'node _extensions/tlda-labs/hw-notebook/strip-solutions.mjs homework/hw1.qmd out.qmd',
    'python3 scripts/user-hook.py',
  ], 'homework/hw1.qmd')
  assert.deepEqual(kept, ['python3 scripts/user-hook.py'])

  // 2. strip-solutions.mjs CLI works directly for both portable and --web modes and passes assertCleanHandoutArchive
  const dir = mkdtempSync(join(tmpdir(), 'hw-notebook-cli-'))
  try {
    const masterPath = join(dir, 'hw1.qmd')
    const portableOut = join(dir, 'portable/hw1.qmd')
    const webOut = join(dir, 'web/hw1.qmd')
    writeFileSync(masterPath, [
      '---',
      'title: "HW 1"',
      'format: live-html',
      'tlda-classroom-server: "https://classroom.example.edu"',
      'tlda-classroom-assignment: "week1-homework"',
      '---',
      '',
      '::: {#exr-q1 .callout-exercise}',
      'Compute 1 + 1.',
      ':::',
      '',
      '::: {.callout-solution}',
      'The answer is 2.',
      ':::',
      '',
    ].join('\n'))

    const stripper = join(REPO_ROOT, 'extensions/hw-notebook/_extensions/hw-notebook/strip-solutions.mjs')
    execFileSync(process.execPath, [stripper, masterPath, portableOut], { stdio: 'pipe' })
    execFileSync(process.execPath, [stripper, '--web', masterPath, webOut], { stdio: 'pipe' })

    const portableText = readFileSync(portableOut, 'utf8')
    const webText = readFileSync(webOut, 'utf8')
    assert.match(portableText, /^format: html$/m)
    assert.match(webText, /^format: live-html$/m)
    assert.doesNotMatch(portableText, /The answer is 2/)
    assert.doesNotMatch(webText, /The answer is 2/)
    assert.match(portableText, /#ans-exr-q1/)

    const archive = zipSync({ 'hw1/hw1.qmd': new TextEncoder().encode(portableText) })
    assert.doesNotThrow(() => assertCleanHandoutArchive(archive, 'hw1-handout.zip'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // 3. Classroom draft page router strips pre-injected standalone hw-notebook script before injecting data-api-base
  const handoutDir = mkdtempSync(join(tmpdir(), 'hw-notebook-route-'))
  let server = null
  try {
    const pageHtml = [
      '<!doctype html><html><head><title>HW 1</title></head><body>',
      '<div id="ans-exr-q1" class="callout-answer"></div>',
      '<script src="hw1_files/libs/hw-notebook-runtime-0.1.0/classroom-notebook.js" data-hw-notebook="true"></script>',
      '<script type="application/x-quarto-qmd" data-hw-notebook-source>---\ntitle: HW 1\n---\n</script>',
      '</body></html>',
    ].join('\n')
    const pageFile = join(handoutDir, 'hw1.html')
    writeFileSync(pageFile, pageHtml)

    const app = express()
    app.use('/classroom', createClassroomDraftPageRouter({
      store: {
        getAssignment: id => id === 'hw1' ? { id: 'hw1', courseId: 'c1', title: 'HW 1' } : null,
        isEnrolledIn: () => true,
        isInstructorOf: () => false,
      },
      draftManager: {
        resolvePage: async () => ({
          rootDir: handoutDir,
          relPage: 'hw1.html',
          html: pageHtml,
        }),
      },
      resolvePrincipal: () => ({ role: 'student', courseId: 'c1', studentId: 's1', email: 's1@example.edu' }),
    }))

    server = await new Promise(resolveServer => {
      const s = app.listen(0, '127.0.0.1', () => resolveServer(s))
    })
    const { port } = server.address()
    const res = await fetch(`http://127.0.0.1:${port}/classroom/assignments/hw1/draft/page/hw1.html`)
    assert.equal(res.status, 200)
    const served = await res.text()
    assert.doesNotMatch(served, /data-hw-notebook\b/)
    assert.doesNotMatch(served, /hw-notebook-runtime-0\.1\.0\/classroom-notebook\.js/)
    const notebookScripts = served.match(/<script\b[^>]*classroom-notebook\.js[^>]*>/gi) || []
    assert.equal(notebookScripts.length, 1, `expected exactly one notebook script tag, got ${notebookScripts.length}`)
    assert.match(notebookScripts[0], /data-api-base="\/api\/classroom\/assignments\/hw1\/draft"/)
  } finally {
    if (server) await new Promise(r => server.close(r))
    rmSync(handoutDir, { recursive: true, force: true })
  }
})
