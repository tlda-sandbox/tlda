import assert from 'node:assert/strict'
import test from 'node:test'
import { projectLinkHref, projectVersionMarkdownLink, readProjectLink, readProjectVersion } from '../shared/project-link.mjs'

const read = href => readProjectLink(new URLSearchParams(href.slice(href.indexOf('?'))))

test('a link to a place in a project reads back as it was written', () => {
  for (const place of [{ history: '1a2b3c4' }, { history: 'overleaf/2026-12-15', page: 2 }, { item: 'thm:main', target: 'supplement' }, { history: '1a2b3c4', page: 3, item: 'eq:a b' }, {}]) {
    const whole = { project: 'paper', history: null, historyTime: null, page: null, item: null, target: null, ...place }
    assert.deepEqual(read(projectLinkHref(whole)), whole)
  }
  assert.equal(projectLinkHref({ project: 'paper', history: '1a2b3c4', page: 2 }), '/?project=paper&history=1a2b3c4&page=2')
  assert.equal(projectVersionMarkdownLink({ project: 'paper', history: '1a2b3c4' }), '[paper at 1a2b3c4](/?project=paper&history=1a2b3c4)')
})

test('older links keep their time, and nonsense is left out', () => {
  assert.equal(read('/?project=paper&history=abc&historyTime=1779095833000').historyTime, 1779095833000)
  assert.deepEqual(read('/?project=paper&page=0&historyTime=soon'), { project: 'paper', history: null, historyTime: null, page: null, item: null, target: null })
  assert.equal(read('/?project=../etc'), null)
  assert.equal(read('/?page=2'), null)
})

test('a version written in a message is read, and a commit or a range is not taken for one', () => {
  assert.deepEqual(readProjectVersion('garden-notes@1A2B3C4'), { project: 'garden-notes', history: '1a2b3c4' })
  assert.deepEqual(readProjectVersion('@1a2b3c4'), { project: null, history: '1a2b3c4' })
  for (const text of ['1a2b3c4', 'aaaaaaa..bbbbbbb', 'someone@example', '', undefined]) assert.equal(readProjectVersion(text), null)
})
