// The reader render runs the same filtered pre-render as the primary render,
// so an input a pre-render step generates (a course's gitignored class
// library) exists for the reading page too.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { parse as parseYaml } from 'yaml'
import { stageReaderCompanion } from './build-quarto-project.mjs'

const CONFIG = [
  'project:',
  '  type: tlda',
  '  pre-render:',
  '    - python3 bin/generate-shared-code.py',
  '    - python3 bin/build-class-library.py',
  '    - bin/build-handouts.py',
  '',
].join('\n')

function readerCopy(t) {
  const base = mkdtempSync(join(tmpdir(), 'tlda-reader-pre-render-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const readerSource = join(base, 'reader'), staged = join(base, 'staged')
  mkdirSync(join(readerSource, 'decks'), { recursive: true })
  mkdirSync(staged)
  writeFileSync(join(readerSource, '_quarto.yml'), CONFIG)
  writeFileSync(join(readerSource, 'decks/deck.qmd'), '---\ntitle: Deck\ntlda:\n  reader: true\n---\n\n# One\n')
  return { readerSource, staged }
}

// Stands in for Quarto: records the pre-render in effect for this render, and
// fails as the course deck does when the class-library step is not in it.
function compileRecording(seen) {
  return async ({ projectDir, root }) => {
    const preRender = parseYaml(readFileSync(join(projectDir, '_quarto.yml'), 'utf8'))?.project?.['pre-render'] ?? []
    seen.push(preRender)
    if (!preRender.some(entry => /build-class-library/.test(entry))) {
      throw new Error('class library missing at shared/qtm285base/R')
    }
    const outputPath = join(projectDir, '_reader', root.replace(/\.qmd$/, '.html'))
    mkdirSync(dirname(outputPath), { recursive: true })
    writeFileSync(outputPath, '<html><head><title>Deck</title></head><body><main><h1>One</h1></main></body></html>')
    return { outputPath }
  }
}

test('the reader render keeps the class-library pre-render and drops handouts and shared code, as the primary does', async t => {
  const { readerSource, staged } = readerCopy(t)
  const seen = []
  await stageReaderCompanion({ readerSource, root: 'decks/deck.qmd', name: 'deck-project', staged, buildId: 'build-1',
    sourceRevision: 'a'.repeat(40), log: () => {}, compile: compileRecording(seen) })
  assert.deepEqual(seen, [['python3 bin/build-class-library.py']])
  assert.ok(existsSync(join(staged, 'reader-companion.json')), 'the deck/reader pair is staged')
  assert.equal(readFileSync(join(readerSource, '_quarto.yml'), 'utf8'), CONFIG, 'the authored config is restored after the render')
})
