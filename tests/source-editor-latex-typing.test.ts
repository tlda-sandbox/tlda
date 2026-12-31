import assert from 'node:assert/strict'
import test from 'node:test'
import { EditorState } from '@codemirror/state'
import { keymap, type EditorView } from '@codemirror/view'
import { latex } from 'codemirror-lang-latex'

/** Presses a key with the cursor at `|`, and returns the text after it, with the cursor marked. */
function press(key: string, marked: string) {
  const at = marked.indexOf('|')
  const view = {
    state: EditorState.create({ doc: marked.replace('|', ''), selection: { anchor: at }, extensions: latex() }),
    dispatch(spec: any) { view.state = view.state.update(spec).state },
  }
  const ran = view.state.facet(keymap).flat().some(binding => binding.key === key && binding.run?.(view as unknown as EditorView))
  const text = view.state.doc.toString(), head = view.state.selection.main.head
  return { ran, text: `${text.slice(0, head)}|${text.slice(head)}` }
}

test('the brace that finishes \\begin{…} replaces the one the editor had put there', () => {
  assert.equal(press('}', '\\begin{equation|}').text, '\\begin{equation}\n  |\n\\end{equation}')
  assert.equal(press('}', '\\begin{equation|').text, '\\begin{equation}\n  |\n\\end{equation}')
})

test('Enter closes an environment only at the end of its \\begin, and only when nothing closes it', () => {
  assert.equal(press('Enter', '\\begin{proof}|').text, '\\begin{proof}\n  |\n\\end{proof}')
  assert.equal(press('Enter', '\\begin{proof}|\nBecause.\n\\end{proof}').ran, false)
  assert.equal(press('Enter', 'Then |\\begin{proof}').ran, false)
  assert.ok(press('Enter', '\\begin{proof}|\n\\begin{proof}\nBecause.\n\\end{proof}').ran)
})

test('a typed prime or closing quote is not doubled', () => {
  const state = EditorState.create({ doc: '$f(x)$', extensions: latex() })
  const [{ brackets }] = state.languageDataAt<{ brackets: string[] }>('closeBrackets', 5)
  assert.ok(brackets.includes('{'))
  assert.ok(!brackets.includes("'"))
})
