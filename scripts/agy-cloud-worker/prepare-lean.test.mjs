import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { prepareAcceptedLean } from './prepare-lean.mjs'

const sourceRevision = 'a'.repeat(40)
const toolchain = 'leanprover/lean4:v4.36.0\n'
const file = 'Proof.lean'

function acceptedPackage(name, dependency) {
  const packages = dependency ? [{ name: dependency, type: 'path', dir: '../sibling' }] : []
  return new Map(Object.entries({
    'lakefile.toml': `name = "${name}"\n${dependency ? `\n[[require]]\nname = "${dependency}"\npath = "../sibling"\n` : ''}`,
    'lake-manifest.json': JSON.stringify({ name, packages }),
    'lean-toolchain': toolchain,
    [file]: 'def answer : Nat := 42\n',
    'main.tex': 'This is not an input to the Lean package.\n',
  }))
}

function sourceReader(files, batchRevision = sourceRevision) {
  return async (method, path) => {
    assert.equal(method, 'GET')
    const route = new URL(path, 'https://example.invalid')
    if (route.pathname === '/api/projects/paper/source-files') return { sourceRevision, files: [...files.keys()] }
    assert.equal(route.pathname, '/api/projects/paper/source-batch')
    const paths = JSON.parse(route.searchParams.get('paths'))
    assert.ok(!paths.includes('main.tex'))
    return { revision: batchRevision, files: Object.fromEntries(paths.map(path => [path, Buffer.from(files.get(path)).toString('base64')])) }
  }
}

test('prepare writes only the pinned compiler inputs to a new workspace', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'tlda-prepare-lean-'))
  try {
    writeFileSync(join(cwd, file), 'unsaved work\n')
    const files = acceptedPackage('paper')
    const request = { project: 'paper', file, sourceRevision }
    const prepared = await prepareAcceptedLean(request, { api: sourceReader(files), cwd, library: '' })
    assert.equal(prepared.sourceRevision, sourceRevision)
    assert.equal(prepared.toolchain, toolchain.trim())
    assert.deepEqual(prepared.pathDependencyRevisions, {})
    assert.equal(readFileSync(join(prepared.lakeDirectory, file), 'utf8'), files.get(file))
    assert.equal(readFileSync(join(cwd, file), 'utf8'), 'unsaved work\n')
    assert.equal(readdirSync(prepared.lakeDirectory).includes('main.tex'), false)

    const before = readdirSync(cwd)
    await assert.rejects(prepareAcceptedLean(request, { api: sourceReader(files, 'b'.repeat(40)), cwd, library: '' }), /expected .* received/)
    assert.deepEqual(readdirSync(cwd), before)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test('prepare pins a clean named sibling and rejects dirty or mismatched checkouts', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'tlda-prepare-sibling-'))
  const library = join(cwd, 'library')
  try {
    mkdirSync(library)
    const git = (...args) => execFileSync('git', ['-C', library, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim()
    git('init', '--quiet')
    const libraryFiles = acceptedPackage('Library')
    for (const [path, text] of libraryFiles) writeFileSync(join(library, path), text)
    git('add', '.')
    git('commit', '--quiet', '-m', 'Original library')
    const original = git('rev-parse', 'HEAD')
    writeFileSync(join(library, file), 'def answer : Nat := 43\n')
    git('add', file)
    git('commit', '--quiet', '-m', 'New library')
    const current = git('rev-parse', 'HEAD')

    const request = { project: 'paper', file, sourceRevision }
    const api = sourceReader(acceptedPackage('paper', 'Library'))
    const prepared = await prepareAcceptedLean(request, { api, cwd, library })
    assert.deepEqual(prepared.pathDependencyRevisions, { Library: current })
    assert.equal(readFileSync(join(prepared.workspace, 'sibling', file), 'utf8'), 'def answer : Nat := 43\n')
    const pinned = await prepareAcceptedLean({ ...request, libraries: [`Library=${library}@${original}`] }, { api, cwd, library: '' })
    assert.deepEqual(pinned.pathDependencyRevisions, { Library: original })
    assert.equal(readFileSync(join(pinned.workspace, 'sibling', file), 'utf8'), libraryFiles.get(file))
    assert.equal(git('rev-parse', 'HEAD'), current)

    const before = readdirSync(cwd)
    await assert.rejects(prepareAcceptedLean(request, { api, cwd, library: '' }), /needs TLDA_LEAN_LIBRARY/)
    await assert.rejects(prepareAcceptedLean(request, { api: sourceReader(acceptedPackage('paper', 'Other')), cwd, library }), /found Library/)
    writeFileSync(join(library, file), 'uncommitted edit\n')
    await assert.rejects(prepareAcceptedLean(request, { api, cwd, library }), /has uncommitted files/)
    assert.deepEqual(readdirSync(cwd), before)
    assert.equal(readFileSync(join(library, file), 'utf8'), 'uncommitted edit\n')
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
