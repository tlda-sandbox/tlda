import '../lib/test-support/wire-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { startServer, stopServer, unusedPort } from '../lib/unified-server-test-harness.mjs'

const note = `# Estimate

The geometric mean of the ratios. It weights sites, not MPAs.

- A point. With a reason.
`
const included = 'An included paragraph. Its second sentence.\n'

// The outline of a Markdown or Quarto file comes from the same route, CLI verb
// and row format as a TeX outline, and is refused as a draft.
test('a Markdown file opens as a read-only outline; a misplaced path names where the file is', { timeout: 600000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'md-outline-'))
  const port = await unusedPort()
  const url = 'http://127.0.0.1:' + port
  const env = { ...process.env, TLDA_CONFIG_DIR: dir, TLDA_ENV: 'outline', FLEET_HARNESS: 'codex', TLDA_TLS_CERT: join(dir, 'unused.pem'),
    GIT_AUTHOR_NAME: 'Outline test', GIT_AUTHOR_EMAIL: 'outline@example.invalid', GIT_COMMITTER_NAME: 'Outline test', GIT_COMMITTER_EMAIL: 'outline@example.invalid' }
  await writeFile(join(dir, 'daemon.yaml'), 'environments:\n  default: outline\n  values:\n    outline:\n      database: ' + url + '\n      store: ' + url + '\n      licenseKey: ""\n')
  await writeFile(join(dir, 'server.yaml'), 'tokenGating: false\n')
  let server
  t.after(async () => { await stopServer(server); await rm(dir, { recursive: true, force: true }) })
  server = await startServer({ port, projectsDir: join(dir, 'projects'), fleetDb: join(dir, 'fleet.db'), env })
  const api = url + '/api/projects/notes'
  const post = async (endpoint, data) => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })
  const created = await post(url + '/api/projects', { name: 'notes', documentRoots: [{ path: 'note.md', format: 'markdown' }] })
  assert.ok(created.ok, await created.text())
  const first = await (await post(api + '/source-room/files', { files: [
    { path: 'note.md', content: note }, { path: 'note.qmd', content: note }, { path: 'paper/sections/intro.tex', content: included },
    { path: 'paper/twice.tex', content: included }, { path: 'other/twice.tex', content: included },
  ], expectedRevision: null })).json()
  assert.ok(first.revision, JSON.stringify(first))
  const deadline = Date.now() + 180000
  let head
  while ((head = (await (await fetch(api + '/source-head')).json()).revision) !== first.revision && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(head, first.revision, server.output().slice(-4500))

  const rows = ['# Estimate {#h1}', '- The geometric mean of the ratios. {#p1 .lead}', '  - It weights sites, not MPAs. {#s1}',
    '- A point. {#p2 .lead}', '  - With a reason. {#s2}']
  for (const file of ['note.md', 'note.qmd']) {
    const editor = await (await fetch(api + '/tex-outline?editor=1&depth=4&file=' + file)).json()
    assert.equal(editor.readOnly, true)
    assert.equal(editor.meta.lock, 'none')
    assert.deepEqual(editor.body.trimEnd().split('\n'), rows)
    assert.equal(editor.source.slice(...editor.spans.s2), 'With a reason.')
    assert.deepEqual(editor.sections, [{ value: '@h1', title: 'Estimate', rank: 1 }])
  }
  const tex = await (await fetch(api + '/tex-outline?editor=1&depth=4&file=paper/sections/intro.tex')).json()
  assert.equal(tex.readOnly, false)
  assert.equal(tex.meta.lock, 'moves')

  // Explicit Markdown {#custom-id} slugs survive intact in body, sections, and ?section=@custom-id.
  const taggedMd = '# Overview {#sec-overview}\n\nFirst claim. Supporting fact.\n\n## Plain Details\n\nSecond claim.\n'
  const second = await (await post(api + '/source-room/files', {
    files: [{ path: 'tagged.md', content: taggedMd }],
    expectedRevision: first.revision,
  })).json()
  assert.ok(second.revision, JSON.stringify(second))
  while ((head = (await (await fetch(api + '/source-head')).json()).revision) !== second.revision && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const taggedEditor = await (await fetch(api + '/tex-outline?editor=1&file=tagged.md')).json()
  assert.equal(taggedEditor.body.split('\n')[0], '# Overview {#sec-overview}')
  assert.ok(taggedEditor.body.includes('## Plain Details {#h2}'), taggedEditor.body)
  assert.deepEqual(taggedEditor.sections, [
    { value: '@sec-overview', title: 'Overview', rank: 1 },
    { value: '@h2', title: 'Plain Details', rank: 2 },
  ])
  const selectedTagged = await (await fetch(api + '/tex-outline?editor=1&file=tagged.md&section=%40sec-overview')).json()
  assert.equal(selectedTagged.body.split('\n')[0], '# Overview {#sec-overview}')

  // Default depth without ?depth=: .md opens at full outline depth (4), while whole .qmd/.tex stay at 3.
  const defaultMd = await (await fetch(api + '/tex-outline?editor=1&file=note.md')).json()
  assert.equal(defaultMd.meta.depth, 4)
  assert.deepEqual(defaultMd.body.trimEnd().split('\n'), rows)
  const defaultQmd = await (await fetch(api + '/tex-outline?editor=1&file=note.qmd')).json()
  assert.equal(defaultQmd.meta.depth, 3)
  const defaultTex = await (await fetch(api + '/tex-outline?editor=1&file=paper/sections/intro.tex')).json()
  assert.equal(defaultTex.meta.depth, 3)

  const { stdout: draft } = await promisify(execFile)(process.execPath, ['cli/tlda.mjs', 'outline', 'open', 'notes', '--file', 'note.md', '--depth', '4'], { env })
  assert.ok(draft.startsWith('---\nformat: tlda-tex-outline-v1\nproject: notes\nfile: note.md\n'), draft)
  assert.ok(draft.endsWith(rows.join('\n') + '\n'), draft)
  for (const action of ['preview', 'commit']) {
    const refused = await post(api + '/tex-outline/' + action, { markdown: draft.replace('A point.', 'Another point.') })
    const body = await refused.json()
    assert.equal(refused.status, 400)
    assert.equal(body.written, false)
    assert.match(body.error, /The outline of note\.md is read-only.*edit note\.md itself/)
  }
  assert.equal(await (await fetch(api + '/source/note.md')).text(), note)

  // The viewer shows an included file by its bare name; the source holds it deeper.
  for (const named of ['intro.tex', 'sections/intro.tex']) {
    const found = await (await fetch(api + '/tex-outline?editor=1&depth=4&file=' + named)).json()
    assert.equal(found.meta.file, 'paper/sections/intro.tex', JSON.stringify(found))
    assert.equal(found.body, tex.body)
  }
  const draftByName = await (await fetch(api + '/tex-outline?file=intro.tex')).json()
  assert.ok(draftByName.markdown.includes('\nfile: paper/sections/intro.tex\n'), draftByName.markdown)
  // Two files with one name: neither is chosen, and both are named.
  const ambiguous = await fetch(api + '/tex-outline?file=twice.tex')
  assert.equal(ambiguous.status, 404)
  const refusal = (await ambiguous.json()).error
  assert.match(refusal, /twice\.tex is not in the accepted source at [a-f0-9]{40}; it holds /)
  assert.ok(refusal.includes('"paper/twice.tex"') && refusal.includes('"other/twice.tex"'), refusal)
  const absent = await fetch(api + '/tex-outline?file=missing.md')
  assert.equal(absent.status, 404)
  assert.match((await absent.json()).error, /it holds no file named "missing\.md"/)
  const unsupported = await fetch(api + '/tex-outline?file=notes.txt')
  assert.equal(unsupported.status, 400)
  assert.match((await unsupported.json()).error, /Expected a project-relative \.tex, \.md or \.qmd file/)
})
