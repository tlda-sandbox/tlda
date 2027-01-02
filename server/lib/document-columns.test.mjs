import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const root = mkdtempSync(join(tmpdir(), 'tlda-doc-columns-'))
const projectsDir = join(root, 'projects')

const { initProjectStore, closeProjectStore } = await import('./project-store.mjs')
await initProjectStore(projectsDir)
const { listLazyMarkdownColumns, undeclaredMarkdownPage } = await import('./document-columns.mjs')

function seedSource(name, files) {
  const srcDir = join(projectsDir, name, 'source')
  mkdirSync(srcDir, { recursive: true })
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(srcDir, rel.slice(0, rel.lastIndexOf('/') + 1)), { recursive: true })
    writeFileSync(join(srcDir, rel), text)
  }
  return srcDir
}

test('a markdown project serves its main file lazily with no build artifact on disk', async () => {
  const srcDir = seedSource('md-probe', { 'README.md': '# Title\n\nBody.\n' })
  const columns = await listLazyMarkdownColumns('md-probe', {
    project: { documentRoots: [{ path: 'README.md', format: 'markdown' }] },
    srcDir,
  })
  assert.deepEqual(columns.map(c => c.file), ['index.html'])
})

test('a main file that does not exist is not lazily served', async () => {
  const srcDir = seedSource('md-missing', {})
  const columns = await listLazyMarkdownColumns('md-missing', {
    project: { documentRoots: [{ path: 'README.md', format: 'markdown' }] },
    srcDir,
  })
  assert.deepEqual(columns, [])
})

test('a tex project serves its markdown roots but not its main document or tex roots', async () => {
  const srcDir = seedSource('tex-probe', {
    'main.tex': '\\documentclass{article}\n',
    'notes.md': '# Notes\n',
    'chapter.tex': 'text\n',
  })
  const columns = await listLazyMarkdownColumns('tex-probe', {
    project: {
      documentRoots: [
        { path: 'main.tex', format: 'svg' },
        { path: 'notes.md', format: 'markdown' },
        { path: 'chapter.tex', format: 'svg' },
      ],
    },
    srcDir,
  })
  assert.deepEqual(columns.map(c => c.file), ['notes.html'])
})

test('a single paper Lean lookup reads only its section, including on a miss', async () => {
  const name = 'section-lookup'
  const srcDir = seedSource(name, { 'main.tex': '\\documentclass{article}\n' })
  const project = { name, documentRoots: [{ path: 'main.tex', format: 'svg' }] }
  writeFileSync(join(projectsDir, name, 'project.json'), JSON.stringify(project))
  const output = join(projectsDir, name, 'output')
  mkdirSync(join(output, 'main-paper-lean'), { recursive: true })
  const sections = [1, 2].map(page => ({ file: `main-paper-lean/p${page}.md`, target: 'main', page }))
  writeFileSync(join(output, 'main-paper-lean-sections.json'), JSON.stringify(sections))
  for (const { file, page } of sections) {
    writeFileSync(join(output, file), `<span id="lean-label-${page}" data-lean-label="item-${page}"></span>`)
  }
  const lookup = outputFile => listLazyMarkdownColumns(name, { project, srcDir, outputFile })
  const all = await lookup(null)
  assert.deepEqual(all.map(c => c.paperPage.page), [1, 2])
  assert.deepEqual(all[1].paperLeanEntries, [{ label: 'item-2', target: 'main' }])

  // Make a read of section one observable, even if its result would be filtered out.
  const first = join(output, sections[0].file)
  rmSync(first)
  mkdirSync(first)
  await assert.rejects(lookup(all[0].file), { code: 'EISDIR' })
  assert.deepEqual(await lookup(all[1].file), [all[1]])
  assert.deepEqual(await lookup('static/' + all[1].file), [])
})

test('a tex project serves a markdown part from its parts manifest', async () => {
  const srcDir = seedSource('tex-parts', { 'main.tex': '\\documentclass{article}\n' })
  mkdirSync(join(projectsDir, 'tex-parts', '.tlda'), { recursive: true })
  mkdirSync(join(projectsDir, 'tex-parts', 'parts'), { recursive: true })
  writeFileSync(join(projectsDir, 'tex-parts', 'parts', 'scratch.md'), '# Scratch\n')
  writeFileSync(
    join(projectsDir, 'tex-parts', '.tlda', 'parts.json'),
    JSON.stringify({ parts: [{ id: 'p1', path: 'parts/scratch.md' }] }),
  )
  const columns = await listLazyMarkdownColumns('tex-parts', {
    project: { format: 'tex', mainFile: 'main.tex' },
    srcDir,
  })
  assert.deepEqual(columns.map(c => c.file), ['parts/scratch.html'])
  const requested = await listLazyMarkdownColumns('tex-parts', {
    project: { format: 'tex', mainFile: 'main.tex' }, srcDir, outputFile: 'parts/scratch.html',
  })
  assert.deepEqual(requested.map(column => column.file), ['parts/scratch.html'])
})

test('an unknown project serves nothing lazily', async () => {
  assert.deepEqual(await listLazyMarkdownColumns('no-such-project', { project: null }), [])
})

test('a requested page excludes unrelated Markdown roots and included files', async () => {
  const srcDir = seedSource('deck-page', {
    'decks/slides.qmd': '# Deck\n',
    'notes.md': '# Notes\n\n{{< include included.md >}}\n',
    'included.md': 'Included content.\n',
    'upper.MD': '# Uppercase extension\n',
  })
  const project = {
    format: 'qmd', mainFile: 'decks/slides.qmd',
    documentRoots: ['decks/slides.qmd', 'notes.md', 'upper.MD'],
  }
  assert.deepEqual(await listLazyMarkdownColumns('deck-page', {
    project, srcDir, outputFile: 'decks/slides.html',
  }), [])
  const roots = await listLazyMarkdownColumns('deck-page', { project, srcDir, outputFile: 'notes.html' })
  assert.deepEqual(roots.map(column => column.file), ['notes.html'])
  assert.deepEqual(await listLazyMarkdownColumns('deck-page', {
    project, srcDir, outputFile: 'included.html',
  }), [])
  const uppercase = await listLazyMarkdownColumns('deck-page', {
    project, srcDir, outputFile: 'upper.html',
  })
  assert.deepEqual(uppercase.map(column => column.file), ['upper.html'])
})

test('an existing undeclared Markdown page gets an explicit refusal without reading its contents', async () => {
  const srcDir = seedSource('unlisted-notes', {
    'main.tex': '\\documentclass{article}\n',
    'notes/old.MD': 'Unlisted note.\n',
    'outline.md': '# Declared outline\n',
  })
  const project = { format: 'svg', mainFile: 'main.tex', documentRoots: ['main.tex', 'outline.md'] }
  assert.deepEqual(await undeclaredMarkdownPage('unlisted-notes', 'notes/old.html', { project, srcDir }), {
    error: 'notes/old.MD exists in project "unlisted-notes"\'s source tree, but is not reached as a document by its declared roots.',
    code: 'DOCUMENT_NOT_DECLARED', project: 'unlisted-notes', sourceFile: 'notes/old.MD',
  })
  for (const outputFile of ['absent.html', 'outline.html', '../notes/old.html', '/notes/old.html', 'main.pdf']) {
    assert.equal(await undeclaredMarkdownPage('unlisted-notes', outputFile, { project, srcDir }), null)
  }
  assert.equal(await undeclaredMarkdownPage('unlisted-notes', 'notes/old.html', {
    project: { ...project, documentRoots: ['outline.md'] }, srcDir,
  }), null)
})

test('same-basename multi-chapter Quarto roots attach distinct Paper ⇄ Lean columns alongside TeX roots', async () => {
  const { writePaperLean } = await import('./paper-lean.mjs')
  const name = 'multi-qmd-lean'
  const roots = ['ch1/index.qmd', 'ch2/index.qmd', 'ch1_index.qmd']
  const srcDir = seedSource(name, {
    'main.tex': '\\documentclass{article}\\begin{document}\\begin{theorem}\\label{thm:tex}TeX.\\end{theorem}\\end{document}\n',
    'ch1/index.qmd': '[One]{#clm-one}\n',
    'ch2/index.qmd': '[Two]{#clm-two}\n',
    'ch1_index.qmd': '[Under]{#clm-under}\n',
    'checks/All.lean': [
      '-- ---- \\ref{thm:tex} ----\n-- > TeX.\ntheorem t0 : True := trivial',
      '-- ---- \\ref{clm-one} ----\n-- > One\ntheorem t1 : True := trivial',
      '-- ---- \\ref{clm-two} ----\n-- > Two\ntheorem t2 : True := trivial',
      '-- ---- \\ref{clm-under} ----\n-- > Under\ntheorem t3 : True := trivial',
    ].join('\n\n'),
  })
  const project = {
    name,
    format: 'svg',
    mainFile: 'main.tex',
    documentRoots: [
      { path: 'main.tex', format: 'svg' },
      ...roots.map(path => ({ path, format: 'qmd' })),
    ],
  }
  writeFileSync(join(projectsDir, name, 'project.json'), JSON.stringify(project))
  const outDir = join(projectsDir, name, 'output')
  mkdirSync(outDir, { recursive: true })
  const rev = 'd'.repeat(40)
  await writePaperLean({
    name, srcDir, outDir, mainFiles: ['main.tex'], sourceRevision: rev, readingInput: rev,
    readAcceptedReadings: async paths => new Set(paths),
  })
  for (const root of roots) {
    await writePaperLean({
      name, srcDir, outDir, mainFiles: [root], roots, sourceRevision: rev, readingInput: rev,
      readAcceptedReadings: async paths => new Set(paths),
    })
  }
  const cols = (await listLazyMarkdownColumns(name, { project, srcDir })).filter(c => c.tldaRole === 'paper-lean')
  assert.equal(new Set(cols.map(c => c.file)).size, 4)
  assert.deepEqual(
    cols.map(c => [c.paperPage.file ?? 'tex', c.paperPage.anchor ?? null]),
    [
      ['tex', null],
      ['ch1/index.html', 'clm-one'],
      ['ch2/index.html', 'clm-two'],
      ['ch1_index.html', 'clm-under'],
    ],
  )
})

test.after(async () => {
  // The store opens a database client; without closing it `node --test` never
  // exits and the suite reads as a hang rather than a failure.
  await closeProjectStore()
  rmSync(root, { recursive: true, force: true })
})

