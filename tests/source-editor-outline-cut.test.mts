import assert from 'node:assert/strict'
import test from 'node:test'
import { codeFolding, foldEffect } from '@codemirror/language'
import { EditorState } from '@codemirror/state'

test('a row ends where what is folded under it ends', async () => {
  ;(globalThis as any).document ??= { documentElement: { style: {} }, createElement: () => ({ style: {} }) }
  ;(globalThis as any).window ??= globalThis
  const { rowEnd } = await import('../src/shapes/source-editor-outline-cut')
  const doc = '\\section{Beds}\nOne.\n\nTwo.\n\\section{Shed}\nThree.'
  let state = EditorState.create({ doc, extensions: codeFolding() })
  assert.equal(rowEnd(state, 1).number, 1)
  state = state.update({ effects: foldEffect.of({ from: 14, to: doc.indexOf('\n\\section{Shed}') }) }).state
  assert.equal(rowEnd(state, 1).number, 4)
  assert.equal(rowEnd(state, 5).number, 5)
})
