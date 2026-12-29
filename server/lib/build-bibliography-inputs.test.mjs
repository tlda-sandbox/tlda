import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bibliographyInputs, bibliographyInputsChanged, bibliographyRunReason } from './build-bibliography-decision.mjs'
import { compileLaTeX, setBuildReporter } from './build-runner.mjs'
import { closeProjectStore, initProjectStore } from './project-store.mjs'

const sha = text => createHash('sha256').update(text).digest('hex')
const otherEntries = '@misc{beta, year = {2019}}\n@misc{removed, year = {2020}}\n'
const oldBib = '@article{alpha2018synthetic, year = {2018}}\n' + otherEntries
const newBib = '@article{alpha2018synthetic, year = {2021}}\n' + otherEntries

test('the inputs a pass names: BibTeX .aux data and style, biblatex .bcf sources', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-bib-inputs-'))
  try {
    writeFileSync(join(dir, 'refs.bib'), newBib)
    writeFileSync(join(dir, 'local.bst'), 'style')
    assert.deepEqual(bibliographyInputs({ auxText: '\\bibstyle{plain}\n\\bibdata{refs,missing}\n\\bibstyle{local}', searchDirs: ['/nowhere', dir] }),
      { files: { 'local.bst': sha('style'), 'missing.bib': null, 'plain.bst': null, 'refs.bib': sha(newBib) }, citations: [] })
    assert.deepEqual(bibliographyInputs({ bcfText: '<bcf:datasource type="file" datatype="bibtex" glob="false">refs.bib</bcf:datasource>', searchDirs: [dir] }),
      { files: { 'refs.bib': sha(newBib) }, citations: [] })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('BibTeX reads first mentions in place, including nested auxiliary files only inside the build directory', t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-bib-includes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const auxDir = join(root, 'build')
  mkdirSync(join(auxDir, 'parts'), { recursive: true })
  writeFileSync(join(auxDir, 'chapter.aux'), '\\citation{ two, one }\n\\@input{parts/section.aux}\n\\citation{four}')
  writeFileSync(join(auxDir, 'parts/section.aux'), '\\citation{three}\n\\@input{chapter.aux}')
  writeFileSync(join(root, 'outside.aux'), '\\citation{outside}')
  symlinkSync(join(root, 'outside.aux'), join(auxDir, 'link.aux'))
  const auxText = [
    '\\citation{one, one, }', '\\@input{chapter.aux}', '\\@input{missing.aux}',
    '\\@input{../outside.aux}', '\\@input{link.aux}', '\\citation{five, two, *}',
  ].join('\n')
  assert.deepEqual(bibliographyInputs({ auxText, auxDir }).citations, ['one', 'two', 'three', 'four', 'five', '*'])
  assert.deepEqual(bibliographyInputs({ auxText }).citations, ['one', 'five', 'two', '*'])
})

test('Biber tracks first mentions in control file order', () => {
  const input = keys => bibliographyInputs({
    bcfText: '<bcf:datasource type="file">refs.bib</bcf:datasource>' +
      keys.map(key => '<bcf:citekey order="1">' + key + '</bcf:citekey>').join('\n'),
  })
  const current = input(['two', 'one', 'two'])
  assert.deepEqual(current.citations, ['two', 'one'])
  assert.equal(bibliographyInputsChanged(current, input(['two', 'one'])), false)
  assert.equal(bibliographyInputsChanged(current, input(['one', 'two'])), true)
  assert.equal(bibliographyInputsChanged(current, input(['one'])), true)
})

test('an edit to an existing entry reruns the bibliography; unchanged inputs do not', () => {
  const recorded = { files: { 'refs.bib': sha(oldBib) }, citations: ['alpha2018synthetic'] }
  const current = { files: { 'refs.bib': sha(newBib) }, citations: ['alpha2018synthetic'] }
  assert.equal(bibliographyInputsChanged(recorded, current), true)
  assert.equal(bibliographyInputsChanged(current, current), false)
  assert.equal(bibliographyInputsChanged(null, current), true, 'a .bbl with no record has unknown inputs')
  assert.equal(bibliographyInputsChanged(null, { files: {}, citations: ['one'] }), false, 'no bibliography named, nothing to rerun')
  assert.equal(bibliographyRunReason({ hasBbl: true, logText: '', inputsChanged: true }), 'bibliography-inputs-changed')
  assert.equal(bibliographyRunReason({ hasBbl: true, logText: '', inputsChanged: false }), null)
})

// Controlled compiler outputs keep all citations defined on the first pass.
async function build(t, seedRecord) {
  const root = mkdtempSync(join(tmpdir(), 'tlda-bib-build-'))
  t.after(async () => {
    setBuildReporter(null)
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })
  await initProjectStore(root)
  setBuildReporter({ broadcastSignal() {} })
  const srcDir = join(root, 'source'), buildDir = join(root, 'build'), cache = join(root, 'build-cache')
  for (const dir of [srcDir, buildDir, cache]) mkdirSync(dir)
  writeFileSync(join(srcDir, 'main.tex'), 'body without a preamble')
  writeFileSync(join(srcDir, 'refs.bib'), newBib)
  writeFileSync(join(cache, 'main.bbl'), 'cached entries: ' + (seedRecord?.citations ?? citations).join(', '))
  if (seedRecord) writeFileSync(join(cache, 'main.bib-inputs.json'), JSON.stringify(seedRecord))
  const commands = []
  const logs = []
  await compileLaTeX({
    name: 'paper', srcDir, texDir: srcDir, buildDir, projDir: root, texBase: 'main', texPath: join(srcDir, 'main.tex'), addLog: line => logs.push(line),
    async run(argv) {
      const command = argv.join(' ')
      commands.push(command)
      if (command.startsWith('pdflatex ')) {
        writeFileSync(join(buildDir, 'main.aux'), '\\citation{alpha2018synthetic}\n\\@input{chapter.aux}\n\\bibstyle{plain}\n\\bibdata{refs}\n')
        writeFileSync(join(buildDir, 'chapter.aux'), '\\citation{beta}\n')
        writeFileSync(join(buildDir, 'main.log'), 'Output written on main.dvi\n')
        writeFileSync(join(buildDir, 'main.dvi'), '')
      } else if (command === 'bibtex main') writeFileSync(join(buildDir, 'main.bbl'), 'updated entries: alpha2018synthetic, beta')
    },
  })
  return { buildDir, commands, logs }
}

const files = { 'plain.bst': null, 'refs.bib': sha(newBib) }
const citations = ['alpha2018synthetic', 'beta']
for (const [name, seedRecord, reruns] of [
  ['an edited .bib reruns BibTeX over a cached .bbl', { files: { ...files, 'refs.bib': sha(oldBib) }, citations }, true],
  ['a cached .bbl with no input record reruns BibTeX once', null, true],
  ['a legacy record without citations reruns BibTeX once', { files }, true],
  ['removing a citation reruns BibTeX over a cached .bbl', { files, citations: [...citations, 'removed'] }, true],
  ['reordering citations reruns BibTeX', { files, citations: ['beta', 'alpha2018synthetic'] }, true],
  ['unchanged inputs keep the cached .bbl', { files, citations }, false],
]) {
  test(name, async t => {
    const { buildDir, commands, logs } = await build(t, seedRecord)
    assert.equal(commands.filter(command => command === 'bibtex main').length, reruns ? 1 : 0, JSON.stringify(commands))
    assert.equal(readFileSync(join(buildDir, 'main.bbl'), 'utf8'), (reruns ? 'updated' : 'cached') + ' entries: alpha2018synthetic, beta')
    if (reruns) assert.ok(logs.includes('Bibliography: bibliography-inputs-changed'), JSON.stringify(logs))
    assert.ok(existsSync(join(buildDir, 'main.bib-inputs.json')))
    assert.deepEqual(JSON.parse(readFileSync(join(buildDir, 'main.bib-inputs.json'), 'utf8')), { files, citations },
      'the record now names the inputs the .bbl reflects')
  })
}
