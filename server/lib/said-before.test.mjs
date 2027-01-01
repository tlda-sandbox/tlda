import assert from 'node:assert/strict'
import test from 'node:test'
import { formatAgainst } from '../../mcp-server/lib/said-before-text.mjs'
import { paperVersion } from './approved-text.mjs'
import { saidBefore } from './said-before.mjs'

const paper = files => { const texts = new Map(Object.entries({ 'main.tex': '\\input{one}\n\\input{two}\n', ...files })); return paperVersion({ commit: 'c', files: new Map([...texts.keys()].map(path => [path, path])), texts, roots: ['main.tex'] }) }
const A = 'Pears ripen in the dark drawer by the kitchen window.', B = 'Plums keep for a week in a cool cellar, which is longer than we once thought they would.', C = 'Figs do not keep at all.', D = 'Quinces are hard until they are cooked with sugar.'
const B2 = 'Plums keep for a week in a cool cellar. Nobody has asked the growers why.'
const NOTE = '% ask Ada whether the cellar was measured'
const look = (now, old, file, passage) => {
  const text = now.texts.get(file), start = passage ? text.indexOf(passage) : 0
  assert.ok(start >= 0)
  return saidBefore(now, old, file, start, passage ? start + passage.length : Infinity)
}
const says = ({ parts }) => parts.map(({ found, said }) => said ? [found, said] : [found])

const old = paper({ 'one.tex': [A, B, C, NOTE, D].join('\n'), 'two.tex': 'Nothing here is about fruit.' })
const first = paper({ 'one.tex': 'Bread is another matter altogether, and we leave it out.', 'two.tex': 'Nothing here is about fruit.' })

test('a changed sentence says what it was, and one beside it is not blended with it', () => {
  const now = paper({ 'one.tex': [A, B2, C, NOTE, D].join('\n'), 'two.tex': 'Nothing here is about fruit.' })
  assert.deepEqual(says(look(now, old, 'one.tex', 'Plums keep for a week in a cool cellar.')), [['changed', B]])
  // Nothing in it was there, but it stands where part of that sentence did.
  assert.deepEqual(says(look(now, old, 'one.tex', 'Nobody has asked the growers why.')), [['changed', B]])
  assert.deepEqual(says(look(now, old, 'one.tex', A)), [['yes']])
  assert.deepEqual(says(look(now, first, 'one.tex', B2)), [['no']])
})

test('words beside an equation were there if they were, whatever else of their sentence has changed', () => {
  const sentence = where => `The sugar in a jar of quinces is\n\\[ s = 2 q \\]\nwhere $q$ is ${where}.`
  const was = paper({ 'one.tex': sentence('the weight of the fruit'), 'two.tex': D }), now = paper({ 'one.tex': sentence('the weight of the cooked fruit'), 'two.tex': D })
  assert.deepEqual(says(look(now, was, 'one.tex')), [['yes'], ['changed', 'where $q$ is the weight of the fruit.']])
})

test('words that moved to another file were there, and it says where', () => {
  const now = paper({ 'one.tex': [A, C, D].join('\n'), 'two.tex': `Nothing here is about fruit.\n\n${B}` })
  assert.deepEqual(look(now, old, 'two.tex', B).parts.map(({ found, where }) => [found, where]), [['yes', 'one.tex']])
})

test('what was cut is told for a file and for the lines around it, comments too', () => {
  const now = paper({ 'one.tex': [A, C, D].join('\n'), 'two.tex': 'Nothing here is about fruit.' })
  assert.deepEqual(look(now, old, 'one.tex').gone.map(({ text, line }) => [text, line]), [[B, 2], [NOTE, 4]])
  assert.deepEqual(look(now, old, 'one.tex', C).gone.map(({ text }) => text), [B, NOTE])
  assert.deepEqual(look(old, old, 'one.tex').gone, [])
  assert.deepEqual(says(look(old, old, 'one.tex', NOTE)), [['yes']])
})

test('an agent reads the version’s name and day, and never that anybody approved it', () => {
  const now = paper({ 'one.tex': [A, B2, C, NOTE, D].join('\n'), 'two.tex': 'Nothing here is about fruit.' })
  const part = (from, was) => look(now, was, 'one.tex', from).parts.map(each => ({ ...each, startLine: 2, endLine: 2, text: from }))
  const at = Date.UTC(new Date().getFullYear(), 4, 18, 16)
  const text = formatAgainst({ version: 'abcdef123', file: 'one.tex', against: [
    { called: 'draft', at, gone: [], parts: part('Plums keep for a week in a cool cellar.', old) },
    { called: 'outline', at, gone: [], parts: part('Plums keep for a week in a cool cellar.', first) },
    { called: 'lost', error: 'no such version' },
  ] })
  assert.equal(text, `one.tex at abcdef1\ndraft (May 18): no, it's changed. It said: "${B}"\noutline (May 18): no, and nothing close.\nlost: could not be looked in: no such version`)
})
