import assert from 'node:assert/strict'
import test from 'node:test'
import { paperItemHref, paperItemMarkdownLink, paperItemName } from '../shared/paper-item-link.mjs'
import { projectLinkTarget } from '../src/fleet/reference-preview.mjs'

test('a paper item link names the item as printed and round-trips through the click parser', () => {
  assert.equal(paperItemName({ label: 'prop:permutation', type: 'prop', number: 'S7.1' }), 'Proposition S7.1')
  assert.equal(paperItemName({ label: 'def:unit', type: 'def', number: 'S5.1' }), 'Definition S5.1')
  assert.equal(paperItemName({ label: 'eq:setup', type: 'eq', number: '3.11' }), '(3.11)')
  assert.equal(paperItemName({ label: 'sec:intro', type: 'sec', number: '2' }), 'Section 2')
  assert.equal(paperItemName({ label: 'fig:x', type: 'fig', number: '' }), 'fig:x')
  const href = paperItemHref({ project: 'idiosyncratic-randomization', label: 'prop:permutation', target: 'supplement' })
  assert.equal(href, '/?project=idiosyncratic-randomization&item=prop:permutation&target=supplement')
  assert.deepEqual(projectLinkTarget(href, 'https://app.example.test/?project=idiosyncratic-randomization'),
    { project: 'idiosyncratic-randomization', history: null, historyTime: null, page: null, item: 'prop:permutation', target: 'supplement' })
  assert.equal(paperItemMarkdownLink({ project: 'p', label: 'thm:exact', type: 'thm', number: '1' }), '[Theorem 1](/?project=p&item=thm:exact)')
})
