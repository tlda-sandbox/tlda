import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { detectAttachments } from '../shared/message-processing.mjs'
import { attachmentTokenHtml } from '../src/fleet/chat-render.mjs'
import { sendLeanSourcePage } from '../server/lib/lean-source-page.mjs'
import { markdownChipLines, sourcePlaceChipSource } from '../src/shapes/markdown-chip-hover.mjs'

// Skip, reading his paper beside its Lean: "those file links you're giving me
// are broken in the app. They don't actually include line numbers." An agent
// names `revision/sections/appendix_published.tex:160` or
// `checks/PerUnitReader.lean:432`; the line must survive to the chip.

const cwd = mkdtempSync(join(tmpdir(), 'source-line-'))
mkdirSync(join(cwd, 'revision/sections'), { recursive: true })
mkdirSync(join(cwd, 'checks'), { recursive: true })
mkdirSync(join(cwd, 'notes'), { recursive: true })
writeFileSync(join(cwd, 'revision/sections/appendix_published.tex'), 'x\n'.repeat(200))
writeFileSync(join(cwd, 'checks/PerUnitReader.lean'), 'x\n'.repeat(500))
writeFileSync(join(cwd, 'notes/plan.md'), 'x\n'.repeat(40))
test.after(() => rmSync(cwd, { recursive: true, force: true }))

test('a bare path:N keeps its line on the attachment for every file type, and no stray :N is left', () => {
  const tex = detectAttachments('see revision/sections/appendix_published.tex:160 there', cwd)
  assert.equal(tex.resolvedMessage, 'see {{att:0}} there')
  assert.equal(tex.inlineAttachments[0].path, join(cwd, 'revision/sections/appendix_published.tex'))
  assert.equal(tex.inlineAttachments[0].line, 160)
  const lean = detectAttachments('checks/PerUnitReader.lean:432-440.', cwd)
  assert.equal(lean.resolvedMessage, '{{att:0}}.')
  assert.deepEqual([lean.inlineAttachments[0].line, lean.inlineAttachments[0].endLine], [432, 440])
  const plain = detectAttachments('see notes/plan.md and checks/PerUnitReader.lean:4:5', cwd)
  assert.equal(plain.inlineAttachments[0].line, undefined)
  // A line:column is not a line reference; the path alone is attached.
  assert.equal(plain.resolvedMessage, 'see {{att:0}} and {{att:1}}:4:5')
  assert.equal(plain.inlineAttachments[1].line, undefined)
})

test('a Markdown link to path:N keeps its line for a TeX file, not only Lean', () => {
  const { resolvedMessage, inlineAttachments } = detectAttachments('[the bound](revision/sections/appendix_published.tex:160)', cwd)
  assert.equal(resolvedMessage, '{{att:0}}')
  assert.equal(inlineAttachments[0].path, join(cwd, 'revision/sections/appendix_published.tex'))
  assert.equal(inlineAttachments[0].line, 160)
  assert.equal(inlineAttachments[0].label, 'the bound')
})

function chip(att) {
  const dom = new JSDOM('', { url: 'https://tlda.local/' })
  const prior = globalThis.window
  globalThis.window = dom.window
  try {
    dom.window.document.body.innerHTML = attachmentTokenHtml({ _dbId: 7 }, [att], 0).html
    return dom.window.document.body.firstElementChild
  } finally { globalThis.window = prior }
}

test('every uploaded file with a line renders as a chip that names the line and links to it', () => {
  for (const [name, line, endLine] of [['appendix_published.tex', 160, null], ['PerUnitReader.lean', 432, null], ['reader.py', 12, 14]]) {
    const el = chip({ type: 'file', id: 0, path: `/work/${name}`, name, url: `/api/file?path=${encodeURIComponent(`/uploads/1-${name}`)}`, line, ...(endLine ? { endLine } : {}) })
    assert.ok(el.matches('a.ref-chip-doc'), el.outerHTML)
    assert.equal(el.dataset.path, `/work/${name}`)
    assert.equal(el.dataset.line, String(line))
    assert.equal(el.dataset.endLine, endLine ? String(endLine) : undefined)
    assert.match(el.textContent, new RegExp(`${name.replace('.', '\\.')}:${line}${endLine ? `-${endLine}` : ''}$`))
    const href = new URL(el.getAttribute('href'), 'https://tlda.local/')
    assert.equal(href.pathname, '/api/file')
    assert.equal(href.searchParams.get('render'), 'source')
    assert.equal(href.searchParams.get('line'), String(line))
    assert.equal(href.hash, `#L${line}`)
  }
  const whole = chip({ type: 'file', id: 0, path: '/work/a.tex', name: 'a.tex', url: '/api/file?path=%2Fuploads%2Fa.tex' })
  assert.equal(whole.dataset.line, undefined)
  assert.equal(whole.getAttribute('href'), '/api/file?path=%2Fuploads%2Fa.tex')
})

test('the TeX and Markdown openers read the line from an upload chip', () => {
  const tex = chip({ type: 'file', id: 0, path: '/work/appendix_published.tex', name: 'appendix_published.tex', url: '/api/file?path=%2Fuploads%2Fa.tex', line: 160 })
  assert.deepEqual(sourcePlaceChipSource(tex), { path: '/work/appendix_published.tex', url: '/api/file?path=%2Fuploads%2Fa.tex', line: 160 })
  const md = chip({ type: 'file', id: 0, path: '/work/plan.md', name: 'plan.md', url: '/api/file?path=%2Fuploads%2Fplan.md', line: 12, endLine: 20 })
  assert.deepEqual(markdownChipLines(md), { line: 12, endLine: 20 })
})

test('any uploaded text file opens scrolled to its cited line with that line marked', async () => {
  const res = { statusCode: 200, headers: {}, body: '' }
  res.status = code => { res.statusCode = code; return res }
  res.set = headers => { Object.assign(res.headers, headers); return res }
  res.type = () => res
  res.send = body => { res.body = body; return res }
  await sendLeanSourcePage(res, '/uploads/reader.py', { line: '2' }, async () => 'a = 1\nb = <2>\nc = 3\n')
  assert.equal(res.statusCode, 200)
  assert.match(res.body, /<mark id="L2">b = &lt;2&gt;<\/mark>/)
})
