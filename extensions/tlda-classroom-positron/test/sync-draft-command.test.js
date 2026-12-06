'use strict'
const assert = require('node:assert/strict')
const { mkdtemp, rm, writeFile } = require('node:fs/promises')
const Module = require('node:module')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const test = require('node:test')
const { mockVscode } = require('./vscode-mock')

test('a second draft sync can run while the first receipt remains open', { timeout: 3000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'classroom-sync-command-'))
  const file = join(directory, 'homework.qmd')
  await writeFile(file, '---\ntlda-classroom-server: https://classroom.example\ntlda-classroom-assignment: homework\n---\n')
  let syncs = 0
  let notices = 0
  const commands = new Map()
  const vscode = mockVscode({
    window: {
      activeTextEditor: { document: { fileName: file, isDirty: false } },
      withProgress: (_options, work) => work(),
      showInformationMessage() {
        notices++
        return new Promise(() => {})
      },
    },
    commands: { registerCommand(name, work) { commands.set(name, work); return { dispose() {} } } },
  })
  const original = Module._load
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return vscode
    if (request === './sync-draft') return {
      async syncDraft() { syncs++; return { revision: 'abcdef1234', conflict: false } },
    }
    return original.call(this, request, parent, isMain)
  }
  try {
    require('../src/extension').activate({ subscriptions: [], secrets: { get: async () => 'student-token' } })
    const command = commands.get('tldaClassroom.syncDraft')
    await command()
    await command()
    assert.equal(syncs, 2)
    assert.equal(notices, 2)
    assert.deepEqual(vscode.calls.error, [])
  } finally {
    Module._load = original
    await rm(directory, { recursive: true, force: true })
  }
})
