import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

// The live paper frame shows pages built by another project. Its sandbox allows
// scripts so that WebKit runs the app's own listeners there, which leaves the
// frame's content policy as the only thing stopping a script in a page.

const source = readFileSync(new URL('../src/overlays/PaperItemFrame.tsx', import.meta.url), 'utf8')
const ast = ts.createSourceFile('PaperItemFrame.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const declarations = []
const frames = []
const visit = node => {
  if (ts.isVariableStatement(node) && /^const frame(Policy|Document) /.test(node.getText(ast))) declarations.push(node.getText(ast))
  if (ts.isFunctionDeclaration(node) && ['hasFramePolicy', 'keepOnlySvg'].includes(node.name?.text)) declarations.push(node.getText(ast))
  if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && node.tagName.getText(ast) === 'iframe') frames.push(node)
  ts.forEachChild(node, visit)
}
visit(ast)
const { frameDocument, framePolicy, hasFramePolicy, keepOnlySvg } = runInNewContext(
  `(() => { ${ts.transpile(declarations.join('\n'))}; return { frameDocument, framePolicy, hasFramePolicy, keepOnlySvg } })()`)

const attribute = (frame, name) => frame.attributes.properties
  .find(p => ts.isJsxAttribute(p) && p.name.getText(ast) === name)?.initializer

test('the live paper frame is the policed document, with the app listeners allowed', () => {
  assert.equal(frames.length, 1)
  const [frame] = frames
  assert.ok(frame.attributes.properties.every(ts.isJsxAttribute), 'no spread can replace the document or the sandbox')
  assert.equal(attribute(frame, 'srcDoc')?.expression?.getText(ast), 'frameDocument')
  assert.equal(attribute(frame, 'src'), undefined)
  assert.deepEqual(attribute(frame, 'sandbox')?.text.split(/\s+/).sort(), ['allow-same-origin', 'allow-scripts'])
})

test('no script in a page can run: the policy comes first and allows only inline styles and data images and fonts', () => {
  // A policy in a <meta> covers only what follows it.
  const policy = /^<!doctype html><meta http-equiv="Content-Security-Policy"\s+content="([^"]*)">/.exec(frameDocument)?.[1]
  assert.ok(policy, 'the policy is the first element of the frame document')
  const directives = Object.fromEntries(policy.split(';').map(part => part.trim()).filter(Boolean)
    .map(part => { const [name, ...values] = part.split(/\s+/); return [name, values.join(' ')] }))
  assert.deepEqual(directives, {
    'default-src': "'none'",
    'style-src': "'unsafe-inline'",
    'img-src': 'data:',
    'font-src': 'data:',
  })
})

test('a frame that loads without exactly that policy first is refused', () => {
  const loaded = attributes => ({ head: { firstElementChild: attributes && { getAttribute: name => attributes[name] ?? null } } })
  const policy = { 'http-equiv': 'Content-Security-Policy', content: framePolicy }
  assert.equal(hasFramePolicy(loaded(policy)), true)
  assert.equal(hasFramePolicy(loaded({ ...policy, content: `${framePolicy}; script-src 'unsafe-inline'` })), false)
  assert.equal(hasFramePolicy(loaded({ charset: 'utf-8' })), false)
  assert.equal(hasFramePolicy(loaded(null)), false)
  assert.equal(hasFramePolicy(null), false)
  const onLoad = attribute(frames[0], 'onLoad').getText(ast)
  assert.match(onLoad, /const safe = hasFramePolicy\(loaded\)/)
  assert.match(onLoad, /setDoc\(safe \? loaded : null\)/)
})

test('a page keeps its SVG and loses any HTML that could send the frame elsewhere', () => {
  const { DOMParser } = new JSDOM('').window
  const xhtml = 'http://www.w3.org/1999/xhtml'
  const page = new DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="${xhtml}">
    <defs><style>text{fill:red}</style></defs><a href="#lem.1"><text>Lemma <tspan>1</tspan></text></a>
    <foreignObject><meta xmlns="${xhtml}" http-equiv="refresh" content="0;url=/docs/p/page.html"/></foreignObject>
    <g><h:div><h:META http-equiv="refresh" content="0;url=/docs/p/page.html"/><rect/></h:div></g></svg>`, 'image/svg+xml')
  keepOnlySvg(page)
  assert.deepEqual([...page.querySelectorAll('*')].map(el => el.localName),
    ['svg', 'defs', 'style', 'a', 'text', 'tspan', 'foreignObject', 'g'])
  assert.match(source, /keepOnlySvg\(parsed\)\s+const svg = el\.ownerDocument\.importNode\(parsed\.documentElement, true\)/)
})
