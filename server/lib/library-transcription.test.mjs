import test from 'node:test'
import assert from 'node:assert/strict'
import { attachProjectLibraryTranscription, listProjectLibraryCaptures } from './project-library-capture.mjs'
import { appendLibraryCaptureSection, formatLibraryCaptureSection } from '../../shared/library-capture.mjs'

function makeDeps() {
  const section = formatLibraryCaptureSection({
    itemId: 'lib-20270101-120000-ab12',
    title: 'Ink sketch',
    version: 1,
    captureKind: 'canvas-native',
    editable: true,
    assetPath: 'library-assets/lib-20270101-120000-ab12-v1.svg',
    libraryFile: 'library.md',
  })
  const files = new Map([
    ['library.md', appendLibraryCaptureSection('', section)],
    ['library-assets/lib-20270101-120000-ab12-v1.svg', '<svg/>'],
  ])
  const deps = {
    readProject: async name => ({ name }),
    listSourceFiles: async () => [...files.keys()],
    getHeadRevision: async () => 'rev-1',
    readAcceptedFile: async (_project, relPath) => files.has(relPath) ? { content: files.get(relPath), sourceRevision: 'rev-1' } : null,
    readDiskFile: async (_project, relPath) => files.get(relPath) ?? null,
    getSourceDir: () => null,
    submitFiles: async (_project, payload) => {
      for (const file of payload.files) files.set(file.path, file.content)
      return { status: 200, body: { ok: true } }
    },
  }
  return { files, deps }
}

test('a background reading is kept with its item, marked not checked, without touching the section', async () => {
  const { files, deps } = makeDeps()
  const libraryBefore = files.get('library.md')
  const result = await attachProjectLibraryTranscription({
    project: 'p', itemId: 'lib-20270101-120000-ab12', latex: 'x^2 + y^2', ...deps,
  })
  assert.equal(result.ok, true)
  assert.equal(result.transcriptionVerified, false)
  assert.equal(files.get('library.md'), libraryBefore, 'the immutable section is untouched')
  const { items } = await listProjectLibraryCaptures({ project: 'p', ...deps })
  assert.equal(items.length, 1)
  assert.equal(items[0].transcription, 'x^2 + y^2')
  assert.equal(items[0].transcriptionVerified, false)
})

test('attach refuses unknown items, bad ids and empty readings', async () => {
  const { deps } = makeDeps()
  await assert.rejects(
    attachProjectLibraryTranscription({ project: 'p', itemId: 'lib-nope', latex: 'x', ...deps }),
    /not found/i,
  )
  await assert.rejects(
    attachProjectLibraryTranscription({ project: 'p', itemId: '../etc', latex: 'x', ...deps }),
    /Invalid/i,
  )
  await assert.rejects(
    attachProjectLibraryTranscription({ project: 'p', itemId: 'lib-20270101-120000-ab12', latex: '  ', ...deps }),
    /non-empty/i,
  )
})
