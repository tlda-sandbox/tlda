import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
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
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'hasFramePolicy') declarations.push(node.getText(ast))
  if ((ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) && node.tagName.getText(ast) === 'iframe') frames.push(node)
  ts.forEachChild(node, visit)
}
visit(ast)
const { frameDocument, framePolicy, hasFramePolicy } = runInNewContext(
  `(() => { ${ts.transpile(declarations.join('\n'))}; return { frameDocument, framePolicy, hasFramePolicy } })()`)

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

// What a page lost is reported to the log; keep the reports here.
globalThis.reports = []
registerHooks({ load: (url, context, next) => url.endsWith('/src/logger.ts')
  ? { format: 'module', shortCircuit: true, source: 'export const log = { warn: (...args) => reports.push(args), metric() {} }' }
  : next(url, context) })
const dom = new JSDOM('')
Object.assign(globalThis, { window: dom.window, document: dom.window.document })
const { addLinkHitAreas, paperPageLink, sealPaperPage } = await import('../src/overlays/paperFramePage.ts')
const xhtml = 'http://www.w3.org/1999/xhtml'
const xlink = 'http://www.w3.org/1999/xlink'
const seal = body => {
  const page = new dom.window.DOMParser().parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="${xlink}" xmlns:h="${xhtml}">${body}</svg>`, 'image/svg+xml')
  assert.equal(page.querySelector('parsererror'), null)
  sealPaperPage(page, new Set(['main']), 'main page 1')
  return page
}
const names = page => [...page.querySelectorAll('*')].map(el => el.localName).join(' ')

test('nothing in a page can take the frame to another address', () => {
  const page = seal(`
    <a id="plain" href="/docs/p/page.html"><text>x</text></a>
    <a id="xlink" xlink:href="/docs/p/page.html" target="_top"><text>x</text></a>
    <a id="prefix" xmlns:y="${xlink}" y:href="/docs/p/page.html"><text>x</text></a>
    <a id="animated"><set attributeName="href" to="/docs/p/page.html"/><animate attributeName="href" values="/docs/p/page.html"/><text>x</text></a>
    <a id="scheme" href="javascript:top.hit=1"><text>x</text></a>
    <a id="outer" href="/docs/p/a.html"><a id="inner" href="/docs/p/b.html"><text>x</text></a></a>
    <h:a href="/docs/p/page.html">x</h:a>
    <foreignObject><h:meta http-equiv="refresh" content="0;url=/docs/p/page.html"/></foreignObject>
    <g><h:div><h:META http-equiv="refresh" content="0;url=/docs/p/page.html"/><rect/></h:div></g>
    <script>top.hit = 1</script>
    <use xlink:href="/docs/p/other.svg#a"/><image href="https://example.test/a.png"/>`)
  const elements = [...page.querySelectorAll('*')]
  assert.deepEqual(elements.filter(el => el.localName.toLowerCase() === 'a').map(el => el.id), [], 'no link of any namespace')
  assert.deepEqual(elements.flatMap(el => [...el.attributes]).filter(a => /docs|example|javascript/.test(a.value)).map(a => a.value), [])
  assert.equal(names(page), 'svg g text g text g text g text g text g g text g use image')
  assert.deepEqual(reports.pop(), ['paper-frame', 'main page 1 is shown without: set, animate, a, foreignObject, div, script, use address, image address'])
})

test('no handler written in a page reaches the frame', () => {
  const page = new dom.window.DOMParser().parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg" onload="top.hit=1"><rect onclick="top.hit=1" ONFOCUS="top.hit=1" width="1"/>
      <a href="#x" onclick="top.hit=1"><text>x</text></a></svg>`, 'image/svg+xml')
  sealPaperPage(page, new Set(), 'main page 2')
  assert.deepEqual([...page.querySelectorAll('*')].flatMap(el => el.getAttributeNames()).sort(), ['role', 'style', 'tabindex', 'width', 'xmlns'])
  assert.deepEqual(reports.pop(), ['paper-frame', 'main page 2 is shown without: svg onload, rect onclick, rect ONFOCUS, a onclick'])
})

test('a page keeps everything it draws with, and a link keeps its look', () => {
  const drawn = `<defs><style>.r{fill:red}</style><symbol id="s"><path d="M0 0"/></symbol><pattern id="p"/><mask id="m"/>
    <linearGradient id="l"><stop/></linearGradient><filter id="f"><feGaussianBlur/></filter></defs>
    <use xlink:href="#s"/><image xlink:href="data:image/png;base64,AA=="/><g mask="url(#m)"><circle/></g><metadata><h:p/></metadata>`
  const page = seal(`${drawn}<a class="r" transform="scale(2)" xlink:href="#loc1"><text>Lemma <tspan>1</tspan></text></a>`)
  assert.deepEqual(reports, [], 'nothing lost, nothing reported')
  assert.equal(names(page), 'svg defs style symbol path pattern mask linearGradient stop filter feGaussianBlur use image g circle g text tspan')
  assert.equal(page.querySelector('use').getAttribute('xlink:href'), '#s')
  assert.equal(page.querySelector('image').getAttribute('xlink:href'), 'data:image/png;base64,AA==')
  const group = page.querySelector('[role=link]')
  assert.equal(group.getAttribute('class'), 'r')
  assert.equal(group.getAttribute('transform'), 'scale(2)')
  assert.equal(group.getAttribute('tabindex'), '0')
})

test('the app still knows where each link goes, from anything drawn in it', () => {
  const page = seal(`<a xlink:href="#loc1" xlink:title="theorem.2.1"><text>2.1</text></a>
    <a href="https://example.test/paper"><text>paper</text></a><a href="data:text/html,x"><text>no</text></a><text>plain</text>`)
  const target = [...page.querySelectorAll('text')].map(text => paperPageLink(text))
  assert.equal(target[0].getAttribute('data-anchor'), 'loc1')
  assert.equal(target[0].getAttribute('data-title'), 'theorem.2.1')
  assert.equal(target[1].getAttribute('data-href'), 'https://example.test/paper')
  assert.equal(target[2], null)
  assert.equal(target[3], null)
  // Adopting the page into the frame keeps the same groups, so it keeps the links.
  const svg = dom.window.document.adoptNode(page.documentElement)
  assert.equal(paperPageLink(svg.querySelector('text')), target[0])
  const [measured, unmeasured] = svg.querySelectorAll('[role=link]')
  measured.getBBox = () => ({ x: 1, y: 1, width: 10, height: 10 })
  unmeasured.getBBox = () => { throw new Error('not rendered') }
  addLinkHitAreas(svg)
  assert.equal(svg.querySelectorAll('rect').length, 1, 'a link that cannot be measured does not cost the page')
  assert.equal(paperPageLink(svg.querySelector('rect')), target[0])
})

test('every page is sealed before it enters the frame', () => {
  assert.equal(source.match(/parseFromString/g).length, 1)
  assert.match(source, /sealPaperPage\(parsed, [^\n]+\n\s+const svg = el\.ownerDocument\.adoptNode\(parsed\.documentElement\)/)
})
