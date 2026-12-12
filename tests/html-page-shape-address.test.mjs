import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

// How a page's shape id is written into its frame's address. The bridge reads
// it back out of the address and reports under it; a report under any other id
// is dropped by the page's dispatcher.
const source = readFileSync(new URL('../src/document-pages/HtmlPageView.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('HtmlPageView.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'shapeIdForAddress')
assert.ok(declaration, 'production function shapeIdForAddress exists')
const shapeIdForAddress = new Function(ts.transpileModule(declaration.getText(ast).replace(/^export /, ''), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText + '\nreturn shapeIdForAddress')()
const readBack = id => new URL(`https://example.test/page.html?v=1&_tldaShape=${shapeIdForAddress(id)}`).searchParams.get('_tldaShape')

test('a writing-app shape id goes into the address as it is', () => {
  // Other readers of the address look for this exact text (iframeServesShapeId).
  for (const id of ['shape:idio-lean-test--parts-page-0', 'shape:quality-assurance-deck-deck-writing', 'shape:qmd-anchor-page-12', 'shape:scratch-doclib-2-page-0']) {
    assert.equal(shapeIdForAddress(id), id)
    assert.equal(readBack(id), id)
  }
})

test('an id that would not come back out of the address the same is encoded, and then does', () => {
  // The Classroom reader's id holds an encoded path.
  const classroom = 'shape:classroom-static%2Fbook%2Fchapters%2Fchapter-sampling-with-replacement.html'
  assert.notEqual(shapeIdForAddress(classroom), classroom)
  for (const id of [classroom, 'shape:a b', 'shape:a&b=c', 'shape:a#b', 'shape:a+b', 'shape:100%', 'shape:%E0%A4%A']) {
    assert.equal(readBack(id), id, id)
  }
})
