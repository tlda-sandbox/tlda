'use strict'
const assert = require('node:assert/strict')
const Module = require('node:module')
const test = require('node:test')
const { mockVscode } = require('./vscode-mock')
const { contributes } = require('../package.json')

test('every command and button the plugin shows does something', () => {
  const registered = []
  const vscode = mockVscode({ commands: { registerCommand(name) { registered.push(name); return { dispose() {} } } } })
  const original = Module._load
  Module._load = function (request, ...rest) { return request === 'vscode' ? vscode : original.call(this, request, ...rest) }
  try {
    require('../src/extension').activate({ subscriptions: [], secrets: {}, globalStorageUri: { fsPath: '/nonexistent' }, globalState: { get: () => true, update() {} } })
  } finally { Module._load = original }
  const shown = [...contributes.commands, ...contributes.menus['editor/title']].map(({ command }) => command)
  assert.ok(shown.includes('tldaClassroom.sync'))
  assert.deepEqual(shown.filter(command => !registered.includes(command)), [])
})
