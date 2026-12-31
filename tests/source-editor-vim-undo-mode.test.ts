import assert from 'node:assert/strict'
import test from 'node:test'
import type { EditorView } from '@codemirror/view'
import { handleEscapeForVim, vimUndoRedo } from '../src/shapes/source-editor-history'

test('undo and redo in normal mode are Vim\'s own', () => {
  const keysFor = (redoRequested: boolean) => {
    const keys: string[] = []
    vimUndoRedo((key) => keys.push(key), redoRequested)
    return keys
  }
  assert.deepEqual(keysFor(false), ['<Esc>', 'u'])
  assert.deepEqual(keysFor(true), ['<Esc>', '<C-r>'])
})

test('undo while typing in Vim goes round Vim, so the cursor stays at the end of the line', async () => {
  const { readFileSync } = await import('node:fs')
  const shape = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
  const calls = shape.match(/if \(cm && !cm\.state\.vim\?\.insertMode\) \{\s*vimUndoRedo\(/g) || []
  assert.equal(calls.length, 2)
})

test('Escape in Vim insert or visual mode is run through Vim first and does not bubble to the canvas', () => {
  const view = {} as unknown as EditorView
  let stopped = 0
  const event = { key: 'Escape', stopPropagation: () => { stopped += 1 } }
  const left: string[] = []
  assert.equal(handleEscapeForVim(event, view, () => { left.push('vim'); return true }), false)
  assert.deepEqual(left, ['vim'])
  assert.equal(stopped, 1)
})

test('Escape in Vim normal mode stays in the editor too', () => {
  // tldraw's container keydown focuses the canvas on any Escape that reaches it,
  // so a normal-mode Escape that bubbled took the editor's focus away.
  const view = {} as unknown as EditorView
  let stopped = 0
  assert.equal(handleEscapeForVim({ key: 'Escape', stopPropagation: () => { stopped += 1 } }, view, () => false), false)
  assert.equal(stopped, 1)
})

test('keys other than Escape are left alone', () => {
  const view = {} as unknown as EditorView
  let stopped = 0
  let asked = 0
  assert.equal(handleEscapeForVim({ key: 'a', stopPropagation: () => { stopped += 1 } }, view, () => { asked += 1; return true }), false)
  assert.equal(stopped, 0)
  assert.equal(asked, 0)
})

test('in the fleet HUD, a click on the source editor cursor reaches the text', async () => {
  // The HUD gives every element in the source editor pointer-events: auto, which
  // made Vim's block cursor take the click and left focus off the text.
  const { readFileSync } = await import('node:fs')
  const css = readFileSync(new URL('../src/overlays/FleetHUD.css', import.meta.url), 'utf8')
  const blanket = css.indexOf('.tl-shape[data-shape-type="fleet-source-editor"] *,')
  const cursor = css.search(/\.tl-shape\[data-shape-type="fleet-source-editor"\] \.cm-cursorLayer \*\s*\{\s*pointer-events: none !important;/)
  assert.ok(blanket >= 0 && cursor > blanket)
})
