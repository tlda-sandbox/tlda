import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

// These scripts are sent to everyone who opens a page, comments and all.
const PRIVATE = /chat ?#?\d{6,}|fleet:[0-9a-f]{8}|\bSkip(?:['’]s\b|:|,)/

function privateLines(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const found = []
  const visit = node => {
    if (ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const first = source.getLineAndCharacterOfPosition(node.getStart()).line + 1
      node.getText().split('\n').forEach((line, i) => { if (PRIVATE.test(line)) found.push(`${file}:${first + i}: ${line.trim()}`) })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

test('scripts and styles sent inside pages quote no message and name no one', () => {
  assert.equal(privateLines('control.mjs', 'const a = `// Skip: "a note"\n${1} /* chat#9215600 */`').length, 2)
  for (const file of ['server/lib/html-injector.mjs', 'server/lib/deck-step-cue.mjs', 'server/lib/deck-workflow-output.mjs',
    'server/lib/publish-copy.mjs', 'src/DeckNavControls.tsx']) {
    assert.deepEqual(privateLines(file, readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')), [])
  }
})
