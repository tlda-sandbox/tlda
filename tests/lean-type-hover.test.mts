import test from 'node:test'
import assert from 'node:assert/strict'
import { leanHoverText, leanTermAt, type LeanTerms } from '../src/leanTypeHover.ts'

// `theorem t (row : ℕ → Row) (n : ℕ) :` / `    (row n).μ ≤ 1`, as a code block draws it.
const terms: LeanTerms = {
  texts: ['row : ℕ → Row', '⋯ : Row', 'n : ℕ', '⋯ : Prop', '⋯ : ℕ'],
  at: [
    [0, 11, 0, 14, 0],
    [1, 4, 1, 17, 3], // (row n).μ ≤ 1
    [1, 4, 1, 13, 4], // (row n).μ
    [1, 5, 1, 10, 1], // row n
    [1, 5, 1, 8, 0], // row
    [1, 9, 1, 10, 2], // n
    [0, 20, 1, 17, 3], // a term over both lines
  ],
}

test('the term under a character is the smallest one holding it', () => {
  const text = (line: number, column: number) => { const row = leanTermAt(terms, line, column); return row && terms.texts[row[4]] }
  assert.equal(text(1, 5), 'row : ℕ → Row') // on `row`
  assert.equal(text(1, 7), 'row : ℕ → Row')
  assert.equal(text(1, 8), '⋯ : Row') // the space in `row n`
  assert.equal(text(1, 9), 'n : ℕ')
  assert.equal(text(1, 4), '⋯ : ℕ') // the parenthesis opens `(row n).μ`
  assert.equal(text(1, 10), '⋯ : ℕ') // and closes it
  assert.equal(text(1, 14), '⋯ : Prop') // `≤`
  assert.equal(text(0, 12), 'row : ℕ → Row')
  // An end is exclusive, and a term over two lines holds what is between them.
  assert.equal(text(0, 14), null)
  assert.equal(text(0, 30), '⋯ : Prop')
  assert.equal(text(1, 2), '⋯ : Prop')
  assert.equal(text(1, 17), null)
  assert.equal(text(2, 0), null)
})

test('a term Lean does not print is shown as written when short; the type is always Lean\'s', () => {
  assert.equal(leanHoverText('⋯ : Row', 'row n'), 'row n : Row')
  assert.equal(leanHoverText('⋯ : Row', '  row\n    n '), 'row n : Row')
  assert.equal(leanHoverText('row : ℕ → Row', 'row'), 'row : ℕ → Row')
  assert.equal(leanHoverText('Real : Type', 'ℝ'), 'Real : Type')
  assert.equal(leanHoverText('⋯ : Prop', 'x'.repeat(61)), '⋯ : Prop')
  assert.equal(leanHoverText('⋯ : Prop', null), '⋯ : Prop')
})
