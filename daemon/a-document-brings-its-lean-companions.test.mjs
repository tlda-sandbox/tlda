// A declared document keeps its Lean companions when other documents include it.
// A letter and a supplement that both reached main.tex took it out of the roots, and
// the tracked files under checks/main left the revision.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile as execFileCb } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const git = (cwd, args) => execFile('git', args, { cwd, encoding: 'utf8', timeout: 30000 })
const quiet = { info() {}, warn() {}, error() {} }
const wrapper = body => `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}\n`

const paper = {
  'main.tex': wrapper('\\begin{theorem}\\label{thm:body}x\\end{theorem}\n\\input{sections/proof}'),
  'sections/proof.tex': 'A proof.\n',
  'letter.tex': wrapper('Dear editor.\n\\input{main}'),
  'supplement.tex': wrapper('More.\n\\input{main}'),
  'checks/main/Reading.lean': '-- ---- \\ref{main/thm:body} ----\ntheorem body : True := trivial\n',
  'checks/main/Reading.lean.lean-check.json': '{}\n',
  'checks/main/Nested/Bound.lean': '-- ---- \\ref{main/thm:body} ----\ntheorem bound : True := trivial\n',
  'notes/unrelated.txt': 'not part of the paper\n',
}
const checks = Object.keys(paper).filter(file => file.startsWith('checks/')).sort()

async function submit(t, documentRoots, changed = {}, files = paper) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-companions-'))); t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'server.git'), checkout = join(root, 'checkout')
  await git(root, ['init', '--bare', remote]); await git(root, ['init', '-b', 'main', checkout])
  await git(checkout, ['config', 'user.name', 'fixture']); await git(checkout, ['config', 'user.email', 'fixture@example.test'])
  for (const [file, text] of Object.entries({ ...files, ...changed })) { mkdirSync(dirname(join(checkout, file)), { recursive: true }); writeFileSync(join(checkout, file), text) }
  await git(checkout, ['add', '.']); await git(checkout, ['commit', '-m', 'base'])
  const sync = createGitProjectSync({ sourceDir: checkout, project: 'paper', daemonId: 'd', bindingId: 'b', remote, log: quiet, mainFile: 'main.tex', documentRoots,
    resolveActor: async () => null, onSubmitted: async () => {} })
  const result = await sync.submitCurrent({ explicitOperation: 'edit' })
  assert.equal(result.ok, true, JSON.stringify(result))
  const listed = async commit => (await git(checkout, ['ls-tree', '-r', '--name-only', commit])).stdout.trim().split('\n').sort()
  return { revision: await listed(result.revision), buildTree: await listed(result.buildTree) }
}

test('the Lean files of a main document are in the revision and its build tree, alone or included by a letter and a supplement', async t => {
  for (const roots of [['main.tex'], ['letter.tex', 'main.tex', 'supplement.tex'], ['main.tex', 'supplement.tex']]) {
    const { revision, buildTree } = await submit(t, roots)
    for (const [name, listed] of Object.entries({ revision, buildTree })) {
      assert.deepEqual(listed.filter(file => file.startsWith('checks/')), checks, `${name} of ${roots}`)
      for (const file of [...roots, 'sections/proof.tex']) assert.ok(listed.includes(file), `${file} in the ${name} of ${roots}`)
      assert.ok(!listed.includes('notes/unrelated.txt'))
    }
  }
})

// Declared documents are all documents of the project, so this is no reason to refuse
// every save. It used to be: "document dependency graph contains a cycle".
test('two declared documents that reach each other still sync, each with its own files', async t => {
  const own = 'checks/supplement/More.lean'
  const { revision, buildTree } = await submit(t, ['main.tex', 'supplement.tex'], {
    'main.tex': paper['main.tex'].replace('\\end{document}', '\\input{supplement}\n\\end{document}'),
    'supplement.tex': wrapper('\\begin{lemma}\\label{lem:more}y\\end{lemma}\n\\input{main}'),
    [own]: '-- ---- \\ref{supplement/lem:more} ----\ntheorem more : True := trivial\n',
  })
  for (const [name, listed] of Object.entries({ revision, buildTree })) assert.deepEqual(listed.filter(file => file.startsWith('checks/')), [...checks, own].sort(), name)
})

// A Quarto page is read from a tree that holds only what was asked for.
test('a Quarto page brings the Lean of its own ids into the revision and the build tree', async t => {
  const block = (label, name) => `-- ---- \\ref{${label}} ----\ntheorem ${name} : True := trivial\n`
  const lean = {
    'checks/lakefile.toml': '[[lean_lib]]\nname = "Statements"\n', 'checks/lean-toolchain': 'leanprover/lean4:v4.36.0\n',
    'checks/Statements.lean': `import Statements.Helper\n${block('thm-bound', 'bound')}`, 'checks/Statements.lean.lean-check.json': '{}\n',
    'checks/Statements/Helper.lean': 'def helper := 1\n',
  }
  const files = { 'one.qmd': '---\ntitle: One\n---\n\n{{< include _body.qmd >}}\n', '_body.qmd': '::: {#thm-bound}\nThe statement.\n:::\n', ...lean,
    'checks/Other.lean': block('thm-other', 'other'), 'elsewhere/Loose.lean': 'def loose := 1\n' }
  const { revision, buildTree } = await submit(t, ['one.qmd'], {}, files)
  for (const [name, listed] of Object.entries({ revision, buildTree })) assert.deepEqual(listed.filter(file => /^(?:checks|elsewhere)\//.test(file)), Object.keys(lean).sort(), name)
})
