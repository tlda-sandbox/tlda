import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'

import { stageRootOutput, stageReaderCompanion } from './build-quarto-project.mjs'
import { retainArtifact } from './build-artifacts.mjs'
import { linkBook } from './book-link.mjs'
import { readReaderCompanion } from './reader-companion.mjs'
import { inventoryRenderedDocuments } from './publication-inventory.mjs'
import { resolvePublishedAssetPath } from './site-lib-asset.mjs'
import { computeDocClosure } from './qmd-doc-closure.mjs'
import { scanQuartoConfigInputs } from '../../shared/qmd-doc-closure.mjs'
import { deriveCourseBookSpec } from '../../shared/course-book-spec.mjs'
import { qmdChunkSourcedFiles, qmdDeckRenderRoots } from '../../shared/qmd-deck-roots.mjs'
import { collectHtmlArtifactPaths } from '../../cli/lib/html-artifact-files.mjs'

const CLOSURE_DEPS = { deriveCourseBookSpec, qmdDeckRenderRoots, qmdChunkSourcedFiles }

const CSV_BODY = 'income,education\n72000,16\n54000,12\n'
const UNRELATED_CSV = 'unrelated\n999\n'

function b64Json(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64')
}

function write(root, rel, content) {
  const target = join(root, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
  return target
}

function buildDeckHtml({ title, slug, vfsFiles, isReader = false }) {
  const body = isReader
    ? `<main><h1>${title}</h1></main>`
    : `<div class="reveal"><div class="slides"><section class="slide"><h1>${title}</h1></section></div></div>`
  const vfs = vfsFiles ? `<script type="vfs-file">\n${b64Json(vfsFiles)}\n</script>` : ''
  return `<!doctype html><html><head><title>${title}</title><script src="../site_libs/runtime.js"></script></head>`
    + `<body>${body}<img src="${slug}_files/plot.svg">${vfs}</body></html>`
}

async function serveDir(t, outputRoot) {
  const server = http.createServer(async (req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname).replace(/^\/+/, '')
    const resolved = await resolvePublishedAssetPath(outputRoot, urlPath).catch(() => null)
    if (!resolved) { res.writeHead(404); res.end('Not found'); return }
    res.writeHead(200)
    res.end(readFileSync(resolved))
  })
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise(resolveClose => server.close(resolveClose)))
  const { port } = server.address()
  return `http://127.0.0.1:${port}`
}

test('declared WebR resources are staged, retained, linked, inventoried, and served (200) for both slides and pinned readers without duplicating unrelated files', async t => {
  const base = mkdtempSync(join(tmpdir(), 'webr-resource-retention-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const projectDir = join(base, 'project')
  const readerSource = join(base, 'reader-source')
  const storeRoot = join(base, 'store')
  const directOut = join(base, 'direct-out')
  const bookOut = join(base, 'book-out')
  const slug = 'feb23-webr'
  const root = `decks/${slug}.qmd`

  // Mirror real course layout: data/ at project root, decks/data -> ../data symlink,
  // resources: [data] + narrower webr.resources: [data/ca-income.csv].
  write(projectDir, '_quarto.yml', 'project:\n  type: default\n')
  write(projectDir, '_quarto-reader.yml', 'project:\n  type: default\n  output-dir: _reader\nformat: live-html\n')
  write(projectDir, 'data/ca-income.csv', CSV_BODY)
  write(projectDir, 'data/unrelated-huge.csv', UNRELATED_CSV)
  mkdirSync(join(projectDir, 'decks'), { recursive: true })
  symlinkSync('../data', join(projectDir, 'decks/data'))
  write(projectDir, root, [
    '---',
    'title: "Feb 23 WebR Lesson"',
    'format: live-revealjs',
    'tlda:',
    '  reader: true',
    'resources:',
    '  - data',
    'webr:',
    '  resources:',
    '    - data/ca-income.csv',
    '---',
    '',
    '```{webr}',
    'ca = read.csv("data/ca-income.csv")',
    '```',
    '',
  ].join('\n'))

  // Slide render output (Quarto wrote HTML + _files + site_libs; CSV exists via symlink in build tree).
  write(projectDir, 'site_libs/runtime.js', '// slide runtime')
  write(projectDir, `decks/${slug}_files/plot.svg`, '<svg/>')
  const slideHtmlPath = write(projectDir, `decks/${slug}.html`, buildDeckHtml({
    title: 'Feb 23 Slides',
    slug,
    vfsFiles: ['data/ca-income.csv', 'https://example.test/remote.csv'],
  }))

  // Reader snapshot tree (simulates copyReaderInputs before reader render).
  write(readerSource, '_quarto.yml', 'project:\n  type: default\n')
  write(readerSource, '_quarto-reader.yml', 'project:\n  type: default\n  output-dir: _reader\nformat: live-html\n')
  write(readerSource, 'data/ca-income.csv', CSV_BODY)
  write(readerSource, 'data/unrelated-huge.csv', UNRELATED_CSV)
  write(readerSource, 'decks/data/ca-income.csv', CSV_BODY)
  write(readerSource, 'decks/data/unrelated-huge.csv', UNRELATED_CSV)
  write(readerSource, root, readFileSync(join(projectDir, root), 'utf8'))

  const buildId = 'build-webr-1'
  const sourceRevision = 'a'.repeat(40)
  const staged = stageRootOutput(projectDir, root, slideHtmlPath, () => {}, buildId)
  t.after(() => rmSync(staged, { recursive: true, force: true }))

  // Stage reader companion where Quarto outputs under _reader/ WITHOUT copying data/ca-income.csv into _reader/.
  await stageReaderCompanion({
    readerSource,
    root,
    name: 'feb23-lesson',
    staged,
    buildId,
    sourceRevision,
    log: () => {},
    compile: async ({ projectDir: dir }) => {
      write(dir, '_reader/site_libs/runtime.js', '// reader runtime')
      write(dir, `_reader/decks/${slug}_files/plot.svg`, '<svg/>')
      const readerHtmlPath = write(dir, `_reader/decks/${slug}.html`, buildDeckHtml({
        title: 'Feb 23 Reader',
        slug,
        vfsFiles: ['data/ca-income.csv'],
        isReader: true,
      }))
      return { root, ms: 5, outputPath: readerHtmlPath }
    },
  })

  // Materialized CSV is staged for BOTH slides and reader; unrelated sibling is NOT duplicated.
  const stagedSlideCsv = join(staged, 'decks/data/ca-income.csv')
  const stagedReaderCsv = join(staged, `_assets/${buildId}/reader/decks/data/ca-income.csv`)
  assert.equal(existsSync(stagedSlideCsv), true, 'slide edition retains declared CSV')
  assert.equal(lstatSync(stagedSlideCsv).isSymbolicLink(), false, 'retained CSV is materialized bytes, not a symlink')
  assert.equal(readFileSync(stagedSlideCsv, 'utf8'), CSV_BODY)
  assert.equal(existsSync(stagedReaderCsv), true, 'reader companion retains declared CSV')
  assert.equal(readFileSync(stagedReaderCsv, 'utf8'), CSV_BODY)
  assert.equal(existsSync(join(staged, 'decks/data/unrelated-huge.csv')), false, 'unrelated file in broad resources dir is not duplicated')
  assert.equal(existsSync(join(staged, `_assets/${buildId}/reader/decks/data/unrelated-huge.csv`)), false)

  await retainArtifact({ project: 'feb23-lesson', root, branch: 'main', storeRoot, sourceRevision, buildId, fromDir: staged })

  // 1. Direct deck project link: both slides and pinned reader serve relative CSV as HTTP 200.
  linkBook({ project: 'feb23-lesson', into: directOut, storeRoot, declaredRoots: [root], log: () => {} })
  const companion = readReaderCompanion(directOut)
  assert.ok(companion)
  const directBase = await serveDir(t, directOut)
  const slideCsvUrl = new URL('data/ca-income.csv', `${directBase}/decks/${slug}.html`)
  const readerCsvUrl = new URL('data/ca-income.csv', `${directBase}/${companion.file}`)
  const [slideRes, readerRes] = await Promise.all([fetch(slideCsvUrl), fetch(readerCsvUrl)])
  assert.equal(slideRes.status, 200)
  assert.equal(await slideRes.text(), CSV_BODY)
  assert.equal(readerRes.status, 200)
  assert.equal(await readerRes.text(), CSV_BODY)

  // Published-tree inventory includes the WebR VFS CSV alongside the rendered slide page.
  const inventory = inventoryRenderedDocuments(directOut)
  assert.ok(inventory.files.some(f => f.path === 'decks/data/ca-income.csv'), JSON.stringify(inventory.files.map(f => f.path)))
  assert.equal(inventory.files.some(f => f.path.includes('unrelated-huge')), false)

  // 2. Book assembly with `outputs` + `placeReaderViews` (and a second deck sharing the same CSV!).
  const slug2 = 'mar02-webr'
  const root2 = `decks/${slug2}.qmd`
  write(projectDir, root2, readFileSync(join(projectDir, root), 'utf8'))
  write(projectDir, `decks/${slug2}_files/plot.svg`, '<svg/>')
  const slide2HtmlPath = write(projectDir, `decks/${slug2}.html`, buildDeckHtml({
    title: 'Mar 2 Slides',
    slug: slug2,
    vfsFiles: ['data/ca-income.csv'],
  }))
  write(readerSource, root2, readFileSync(join(projectDir, root2), 'utf8'))
  const buildId2 = 'build-webr-2'
  const staged2 = stageRootOutput(projectDir, root2, slide2HtmlPath, () => {}, buildId2)
  t.after(() => rmSync(staged2, { recursive: true, force: true }))
  await stageReaderCompanion({
    readerSource,
    root: root2,
    name: 'mar02-lesson',
    staged: staged2,
    buildId: buildId2,
    sourceRevision,
    log: () => {},
    compile: async ({ projectDir: dir }) => {
      write(dir, `_reader/decks/${slug2}_files/plot.svg`, '<svg/>')
      const p = write(dir, `_reader/decks/${slug2}.html`, buildDeckHtml({
        title: 'Mar 2 Reader',
        slug: slug2,
        vfsFiles: ['data/ca-income.csv'],
        isReader: true,
      }))
      return { root: root2, ms: 5, outputPath: p }
    },
  })
  await retainArtifact({ project: 'mar02-lesson', root: root2, branch: 'main', storeRoot, sourceRevision, buildId: buildId2, fromDir: staged2 })

  linkBook({
    project: 'course-book',
    into: bookOut,
    storeRoot,
    placeReaderViews: true,
    log: () => {},
    items: [
      { project: 'feb23-lesson', root, branch: 'main', buildId },
      { project: 'mar02-lesson', root: root2, branch: 'main', buildId: buildId2 },
    ],
    declaredRoots: [root, root2],
    outputs: [
      { source: root, file: `decks/${slug}.html` },
      { source: root2, file: `decks/${slug2}.html` },
    ],
  })
  const bookBase = await serveDir(t, bookOut)
  for (const page of [`decks/${slug}.html`, `readers/decks/${slug}.html`, `readers/decks/${slug2}.html`]) {
    const res = await fetch(new URL('data/ca-income.csv', `${bookBase}/${page}`))
    assert.equal(res.status, 200, `${page} -> data/ca-income.csv`)
    assert.equal(await res.text(), CSV_BODY)
  }
})

test('top-level resources: (without webr.resources) and in-tree parent-relative resources stage cleanly', t => {
  const base = mkdtempSync(join(tmpdir(), 'webr-resource-plain-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const projectDir = join(base, 'project')
  const root = 'decks/plain.qmd'
  write(projectDir, 'shared/extra.csv', CSV_BODY)
  write(projectDir, 'decks/local/mini.csv', 'k\n1\n')
  write(projectDir, root, [
    '---',
    'title: "Plain Resources"',
    'resources:',
    '  - local/mini.csv',
    '  - ../shared/extra.csv',
    '---',
    '',
  ].join('\n'))
  const htmlPath = write(projectDir, 'decks/plain.html', buildDeckHtml({
    title: 'Plain',
    slug: 'plain',
    vfsFiles: ['local/mini.csv', '../shared/extra.csv'],
  }))
  write(projectDir, 'decks/plain_files/plot.svg', '<svg/>')
  write(projectDir, 'site_libs/runtime.js', '// rt')

  const staged = stageRootOutput(projectDir, root, htmlPath, () => {}, 'build-plain-1')
  t.after(() => rmSync(staged, { recursive: true, force: true }))
  assert.equal(readFileSync(join(staged, 'decks/local/mini.csv'), 'utf8'), 'k\n1\n')
  assert.equal(readFileSync(join(staged, 'shared/extra.csv'), 'utf8'), CSV_BODY)
  const closure = collectHtmlArtifactPaths(staged, { mainFiles: ['decks/plain.html'], renderDependenciesOnly: true })
  assert.ok(closure.paths.includes('decks/local/mini.csv'))
  assert.ok(closure.paths.includes('shared/extra.csv'))
})

test('out-of-tree declared resources, absolute paths, escaping vfs-file entries, and escaping symlinks are refused', t => {
  const base = mkdtempSync(join(tmpdir(), 'webr-resource-refusal-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const outsideFile = write(base, 'secret.csv', 'secret\n1\n')

  const makeCase = (name, { yamlResources, vfsFiles = null, setup = null }) => {
    const projectDir = join(base, name)
    const root = 'decks/bad.qmd'
    write(projectDir, root, `---\ntitle: Bad\n${yamlResources}\n---\n`)
    write(projectDir, 'decks/bad_files/plot.svg', '<svg/>')
    write(projectDir, 'site_libs/runtime.js', '// rt')
    if (setup) setup(projectDir)
    const htmlPath = write(projectDir, 'decks/bad.html', buildDeckHtml({ title: 'Bad', slug: 'bad', vfsFiles }))
    return { projectDir, root, htmlPath }
  }

  const traversal = makeCase('traversal', { yamlResources: 'resources:\n  - ../../secret.csv' })
  assert.throws(() => stageRootOutput(traversal.projectDir, traversal.root, traversal.htmlPath, () => {}, 'b1'), /escapes/)

  const absolute = makeCase('absolute', { yamlResources: 'webr:\n  resources:\n    - /etc/passwd' })
  assert.throws(() => stageRootOutput(absolute.projectDir, absolute.root, absolute.htmlPath, () => {}, 'b2'), /escapes/)

  const vfsEscape = makeCase('vfs-escape', { yamlResources: 'title: Bad', vfsFiles: ['../../secret.csv'] })
  assert.throws(() => stageRootOutput(vfsEscape.projectDir, vfsEscape.root, vfsEscape.htmlPath, () => {}, 'b3'), /escapes/)

  const symlinkEscape = makeCase('symlink-escape', {
    yamlResources: 'webr:\n  resources:\n    - data/escape.csv',
    setup: dir => {
      mkdirSync(join(dir, 'decks/data'), { recursive: true })
      symlinkSync(outsideFile, join(dir, 'decks/data/escape.csv'))
    },
  })
  assert.throws(() => stageRootOutput(symlinkEscape.projectDir, symlinkEscape.root, symlinkEscape.htmlPath, () => {}, 'b4'), /outside the project root/)
})

test('qmd-doc-closure captures declared webr.resources without pulling unrelated files from broad resources directories and refuses escapes', async t => {
  const base = mkdtempSync(join(tmpdir(), 'webr-closure-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const courseDir = join(base, 'course')
  write(base, 'outside.csv', 'nope\n')
  write(courseDir, '_quarto.yml', 'project:\n  type: tlda\nbook:\n  chapters:\n    - decks/feb23.qmd\n')
  write(courseDir, 'data/ca-income.csv', CSV_BODY)
  write(courseDir, 'data/unrelated-huge.csv', UNRELATED_CSV)
  mkdirSync(join(courseDir, 'decks'), { recursive: true })
  symlinkSync('../data', join(courseDir, 'decks/data'))
  write(courseDir, 'decks/feb23.qmd', [
    '---',
    'title: "Feb 23"',
    'format: revealjs',
    'resources:',
    '  - data',
    'webr:',
    '  resources:',
    '    - data/ca-income.csv',
    '---',
    '',
    'No literal read.csv call here — loaded via helper.',
    '',
  ].join('\n'))

  const inputs = scanQuartoConfigInputs(courseDir, 'decks/feb23.qmd', CLOSURE_DEPS)
  assert.ok(inputs.files.includes('decks/data/ca-income.csv'), JSON.stringify(inputs.files))
  assert.equal(inputs.files.includes('decks/data/unrelated-huge.csv'), false)

  const closure = await computeDocClosure(courseDir, 'decks/feb23.qmd')
  assert.ok(closure.files.includes('decks/data/ca-income.csv'), JSON.stringify(closure.files))
  assert.equal(closure.files.includes('decks/data/unrelated-huge.csv'), false)

  write(courseDir, 'decks/escape.qmd', '---\ntitle: Escape\nformat: revealjs\nwebr:\n  resources:\n    - ../../outside.csv\n---\n')
  assert.throws(() => scanQuartoConfigInputs(courseDir, 'decks/escape.qmd', CLOSURE_DEPS), /escapes the project/)
})
