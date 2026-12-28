// An old version's page shows the figures that version had.
//
// Old versions used to be typeset without the figure step a current build has,
// so an SVG figure left a blank space. The page now carries the drawing from
// its own commit: not a blank, and not what the figure became later.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeProjectStore, createProject, initProjectStore, projectDir, sourceDir, sourceLifecycleStore, updateProject } from './project-store.mjs'
import { buildShadowPage } from './shadow-repo.mjs'
import history from '../routes/history.mjs'

const skip = ['latexmk', 'dvisvgm'].some(tool => spawnSync(tool, ['--version']).status !== 0) && 'no latexmk or dvisvgm'
const drawing = ink => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 288 144"><text x="10" y="50">${ink}</text></svg>\n`
const paper = figure => `\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\nBefore the figure.\n\n\\includegraphics[width=3in]{${figure}}\n\nAfter the figure.\n\\end{document}\n`
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

async function project(t, name, mainFile, versions) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-historical-figures-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await initProjectStore(dir)
  t.after(closeProjectStore)
  createProject({ name, title: name, documentRoots: [mainFile] })
  await updateProject(name, { targets: [{ mainFile, texBase: 'main' }] })
  const repo = join(projectDir(name), 'shadow-repo')
  mkdirSync(repo, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-qb', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'test@example.invalid')
  const hashes = versions.map((files, i) => {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) { unlinkSync(join(repo, path)); continue }
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), content)
    }
    git('add', '-A'); git('commit', '-qm', `version ${i + 1}`)
    return git('rev-parse', 'HEAD').slice(0, 7)
  })
  const cache = hash => join(projectDir(name), 'history', `shadow-${hash}`)
  const page = async hash => readFileSync(await buildShadowPage(name, hash, 1, 'main'), 'utf8')
  return { hashes, cache, page, git }
}

test('each old version shows its own drawing, with or without a stub PDF beside it', { skip }, async t => {
  const stub = `%PDF-1.0\n1 0 obj<</Type/Page/MediaBox[0 0 288 144]>>endobj\n${' '.repeat(230)}\n%%EOF`
  const name = 'figure-versions'
  const { hashes, page } = await project(t, name, 'main.tex', [
    { 'main.tex': paper('figures/plot'), 'figures/plot.svg': drawing('FirstInk'), 'figures/plot.pdf': stub },
    { 'figures/plot.svg': drawing('SecondInk'), 'figures/plot.pdf': null },
    { 'main.tex': paper('figures/photo.png'), 'figures/photo.png': PNG },
  ])
  const live = sourceDir(name)
  mkdirSync(join(live, 'figures'), { recursive: true })
  writeFileSync(join(live, 'figures', 'plot.svg'), drawing('LiveInk'))

  const [first, second, third] = [await page(hashes[0]), await page(hashes[1]), await page(hashes[2])]
  assert.match(first, /FirstInk/)
  assert.doesNotMatch(first, /SecondInk|LiveInk/)
  assert.match(second, /SecondInk/)
  assert.doesNotMatch(second, /FirstInk|LiveInk/)
  assert.match(third, /<image [^>]*href='data:image\/png;base64,/)
})

test('a document in its own folder finds the figure it names, not another with that name', { skip }, async t => {
  const { hashes, page } = await project(t, 'figure-folders', 'revision/main.tex', [
    { 'revision/main.tex': paper('../figures/plot.pdf'), 'archive/plot.svg': drawing('WrongInk'), 'figures/plot.svg': drawing('RightInk') },
  ])
  const svg = await page(hashes[0])
  assert.match(svg, /RightInk/)
  assert.doesNotMatch(svg, /WrongInk/)
})

test('a version from before the document was renamed shows its figure', { skip }, async t => {
  const { hashes, page, git } = await project(t, 'figure-renamed', 'main.tex', [
    { 'draft.tex': paper('figures/plot'), 'figures/plot.svg': drawing('DraftInk') },
    { 'draft.tex': null, 'main.tex': paper('figures/plot') },
  ])
  // A document's earlier names are read from the accepted source, not from the builds.
  const accepted = await (await sourceLifecycleStore('figure-renamed')).gitRepository()
  git('push', '-q', accepted.gitDir, 'HEAD:refs/heads/work')
  execFileSync('git', ['--git-dir', accepted.gitDir, 'update-ref', 'refs/tlda/source/figure-renamed', git('rev-parse', 'HEAD')])
  assert.match(await page(hashes[0]), /DraftInk/)
})

test('a page saved blank before this is drawn again, and so is one linked to a newer version', { skip }, async t => {
  const name = 'figure-upgrade'
  const { hashes: [old, newer], cache, page } = await project(t, name, 'main.tex', [
    { 'main.tex': paper('figures/plot'), 'figures/plot.svg': drawing('OldInk') },
    { 'figures/plot.svg': drawing('NewerInk') },
  ])
  await page(old); await page(newer)
  // As an earlier release left them: no record of how they were typeset, the
  // figure blank, and the old version's page a link to the newer one's.
  const [oldPage, newerPage] = [old, newer].map(hash => join(cache(hash), 'main-page-1.svg'))
  for (const hash of [old, newer]) rmSync(join(cache(hash), 'main.dvi.recipe.json'))
  writeFileSync(newerPage, '<svg><!-- blank --></svg>')
  unlinkSync(oldPage)
  symlinkSync(newerPage, oldPage)

  assert.match(await page(newer), /NewerInk/)
  const redrawn = await page(old)
  assert.match(redrawn, /OldInk/)
  assert.doesNotMatch(redrawn, /NewerInk/)
  assert.equal(lstatSync(oldPage).isSymbolicLink(), false)
  assert.match(readFileSync(newerPage, 'utf8'), /NewerInk/, 'the page it was linked to is untouched')
})

test('the page count is taken again when an earlier release counted it', { skip }, async t => {
  const name = 'figure-count'
  const { hashes: [hash], cache } = await project(t, name, 'main.tex', [
    { 'main.tex': paper('figures/plot'), 'figures/plot.svg': drawing('Ink') },
  ])
  mkdirSync(cache(hash), { recursive: true })
  writeFileSync(join(cache(hash), 'main.meta.json'), JSON.stringify({ texBase: 'main', pages: 7, version: hash, compiledAt: 1 }))
  const handler = history.stack.find(layer => layer.route?.path === '/shadow/:hash7/meta').route.stack.at(-1).handle
  const response = await new Promise((done, failed) => handler({ params: { name, hash7: hash }, query: {} },
    { status(code) { this.code = code; return this }, json: done }).catch(failed))
  assert.deepEqual(response.targets?.map(target => target.pages), [1])
  assert.ok(existsSync(join(cache(hash), 'main.dvi.recipe.json')))
})
