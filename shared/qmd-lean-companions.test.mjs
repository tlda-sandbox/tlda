// A Quarto page brings the Lean of its own statements: they share an id.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { scanMarkdownDependencyClosure } from './markdown-deps.mjs'

const block = (label, name) => `-- ---- \\ref{${label}} ----\n-- > In words.\ntheorem ${name} : True := trivial\n`
const files = {
  'chapters/one.qmd': '# One {#sec-one}\n\n::: {#thm-bound}\nThe statement.\n:::\n\nSo [the rate is slow]{.claim #clm-rate}, see @thm-bound and [two](two.qmd).\n\n{{< include _more.qmd >}}\n\n```{r}\n# {#thm-code}\n```\n`{#thm-inline}` <!-- {#thm-comment} -->\n',
  'chapters/_more.qmd': '::: {#lem-more}\nMore.\n:::\n',
  'chapters/two.qmd': '::: {#thm-two}\nTwo.\n:::\n\n::: {#thm-same}\nSame.\n:::\n',
  'checks/lakefile.toml': 'name = "statements"\n[[lean_lib]]\nname = "One"\n',
  'checks/lean-toolchain': 'leanprover/lean4:v4.36.0\n', 'checks/lake-manifest.json': '{}\n',
  'checks/One.lean': `import One.Helper\n${block('thm-bound', 'bound')}`, 'checks/One.lean.lean-check.json': '{}\n',
  'checks/One/Helper.lean': 'def helper := 1\n', 'checks/One/Unused.lean': 'def unused := 1\n',
  'checks/Rate.lean': block('clm-rate', 'rate'), 'checks/More.lean': block('lem-more', 'more'),
  'checks/Two.lean': block('thm-two', 'two'), 'checks/Named.lean': block('two/thm-same', 'same'),
  'checks/Nobody.lean': block('thm-code', 'a') + block('thm-inline', 'b') + block('thm-comment', 'c') + block('thm-gone', 'd'),
  'notes.md': '::: {#thm-bound}\n:::\n',
}
function project(t, more = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-qmd-lean-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [file, text] of Object.entries({ ...files, ...more })) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text) }
  return dir
}
const shared = ['checks/lake-manifest.json', 'checks/lakefile.toml', 'checks/lean-toolchain']
const one = [...shared, 'checks/More.lean', 'checks/One.lean', 'checks/One.lean.lean-check.json', 'checks/One/Helper.lean', 'checks/Rate.lean'].sort()
const lean = closure => closure.files.filter(file => file.startsWith('checks/')).sort()

test('a page brings the Lean of the ids in it and in what it includes, with the record and the package', t => {
  const dir = project(t), closure = scanMarkdownDependencyClosure('chapters/one.qmd', dir)
  assert.deepEqual(lean(closure), one)
  assert.deepEqual(closure.leanInputs, one, 'none of it is a file that the page itself offers')
  assert.deepEqual(closure.missing, [])
  assert.ok(closure.files.includes('chapters/two.qmd'), 'the linked page is followed, but brings no Lean here')
  assert.deepEqual(lean(scanMarkdownDependencyClosure('chapters/one.qmd', dir, { diskCapture: true })), one)
})
test('another page brings its own, also when the Lean names the page', t => {
  const dir = project(t)
  // The package builds the library One, so its root and what that imports come along.
  assert.deepEqual(lean(scanMarkdownDependencyClosure('chapters/two.qmd', dir)).filter(file => /^checks\/[A-Z]\w+\.lean$/.test(file)), ['checks/Named.lean', 'checks/One.lean', 'checks/Two.lean'])
})
test('a walk for what the page renders leaves Lean out; Markdown and a page without ids are as before', t => {
  const dir = project(t, { 'plain.qmd': 'Nothing here.\n' })
  assert.deepEqual(lean(scanMarkdownDependencyClosure('chapters/one.qmd', dir, { includeNavigationLinks: false })), [])
  for (const root of ['notes.md', 'plain.qmd']) assert.deepEqual(lean(scanMarkdownDependencyClosure(root, dir)), [])
  assert.deepEqual(lean(scanMarkdownDependencyClosure('chapters/one.qmd', dir, { exclude: ['checks'] })), [])
})
test('an id is read as Pandoc reads it, and a # in a value is none', t => {
  const bring = attributes => {
    const page = `::: {${attributes}}\nx\n:::\n\nSee [the\nclaim]{${attributes.replaceAll('thm-', 'clm-')}}.\n`
    const dir = project(t, { 'page.qmd': page, ...Object.fromEntries(['thm-own', 'thm-other', 'clm-own', 'clm-other'].map(id => [`checks/${id}.lean`, block(id, 'x')])) })
    return lean(scanMarkdownDependencyClosure('page.qmd', dir)).filter(file => /(own|other)\.lean$/.test(file))
  }
  const own = ['checks/clm-own.lean', 'checks/thm-own.lean']
  for (const attributes of ['.callout-note title="See #thm-other" #thm-own', "title='{#thm-other}' #thm-own", 'title="say \\"#thm-other\\" x" #thm-own', 'data-x=#thm-other #thm-own', '#thm-own title="it\'s #thm-other"', '.x\n#thm-own', '.a.b#thm-own', '#thm-other #thm-own']) assert.deepEqual(bring(attributes), own, attributes)
  for (const attributes of ['.callout-note data-target="#thm-other"', 'data-target=#thm-other', 'data-target=a#thm-other', 'see #thm-other', '\\#thm-other', 'title="#thm-other']) assert.deepEqual(bring(attributes), [], attributes)
})
