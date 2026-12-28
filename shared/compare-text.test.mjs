import test from 'node:test'
import assert from 'node:assert/strict'
import { findPassage, markNew, placeInVersions, comparisonMessage, readable, replacePassage } from './compare-text.mjs'

const before = 'Beans need water every day in July. Small errors in the timing\nlead to large losses in the harvest.\n\n'
const after = ' Our beds are small, and they drain well.\nWe planted twelve of them in the spring.\n'
const submitted = `${before}In contrast, we water by the soil \\citep{moss2001}.${after}`
const current = `${before}In contrast, we choose the water to fit the soil, % coauthor's
which avoids a schedule \\citep{moss2001,fern2010}. A longer account is in Appendix B.${after}`

const compare = (passage, proposed, versions, file = current) => {
  const range = findPassage(file, passage, 'beds.tex')
  const place = placeInVersions(file, range, versions, 'beds.tex')
  return comparisonMessage({ file: 'beds.tex', line: range.line, why: 'It says why.', now: place.now, versions: place.versions,
    option: [place.lead, proposed, place.tail].filter(Boolean).join(' ') })
}

test('a proposal shows what each open version says there, by name', () => {
  const text = compare('In contrast, we choose the water to fit the soil, which avoids a schedule \\citep{moss2001,fern2010}.',
    'In contrast, we water by the soil and not by the clock \\citep{moss2001}.', [{ name: 'May 18 version', text: submitted }])
  assert.match(text, /^\*\*`beds\.tex`, line 4\.\*\* It says why\./)
  const [, old, now, proposed] = text.split(/\n\n(?=\*\*)/)
  assert.match(old, /^\*\*May 18 version\*\*\n\n> In contrast, we water by the soil \[moss2001\]\./)
  assert.match(now, /^\*\*Now\*\*\n\n> In contrast, we choose the water to fit the soil, which avoids a schedule \[moss2001; fern2010\]\./)
  assert.match(proposed, /^\*\*Option, not in the paper \(new words in bold\)\*\*/)
  assert.match(proposed, /we water by the soil \*\*and not by the clock\*\* \[moss2001\]/)
})

test('two open versions are both shown, and the place grows until it is the same in each', () => {
  const april = submitted.replace('Our beds are small,', 'Our beds are few,')
  const text = compare('A longer account is in Appendix B.', '', [{ name: 'April version', text: april }, { name: 'May 18 version', text: submitted }])
  for (const name of ['April version', 'May 18 version', 'Now', 'Option']) assert.match(text, new RegExp(`\\*\\*${name}`))
  assert.match(text, /Our beds are few,/)
  assert.ok(text.indexOf('April version') < text.indexOf('May 18 version'))
})

test('text that a version did not have says so, with what was around it', () => {
  const added = `${before}A paragraph the referee asked for.\n\nIn contrast, we water by the soil \\citep{moss2001}.${after}`
  const text = compare('A paragraph the referee asked for.', 'A shorter paragraph.', [{ name: 'May 18 version', text: submitted }], added)
  assert.match(text, /\*\*May 18 version\*\*\n\n> \*Nothing here\. It went straight from "…large losses in the harvest\." to "In contrast, we water by…"\*/)
})

test('a version that says the same as now is named with it, not repeated', () => {
  const text = compare('We planted twelve of them in the spring.', 'We planted twelve.', [{ name: 'May 18 version', text: submitted }])
  assert.match(text, /\*\*May 18 version, and the same in Now\*\*/)
  assert.equal(text.match(/^> /gm).length, 2)
})

test('a passage is found across line breaks, and refused when it is not there or not unique', () => {
  assert.equal(findPassage(current, 'Small errors in the timing lead to large', 'beds.tex').line, 1)
  assert.equal(findPassage(current, 'not in the paper', 'beds.tex').error, 'missing')
  assert.equal(findPassage('a b a b', 'a b', 'beds.tex').error, 'repeated')
})

test('formulas stay whole, and citations and references read as words', () => {
  assert.equal(readable('Take~$x_1 + y$ from \\eqref{eq:one}, as in \\citet[p.~3]{moss2001}.', 'beds.tex'), 'Take $x_1 + y$ from (eq:one), as in [p. 3 moss2001].')
  assert.equal(markNew('Take $x + z$ now', ['Take $x + y$ now']), 'Take **$x + z$** now')
})

test('displayed equations stay equations', () => {
  assert.equal(readable('We solve\n\\begin{align}\n\\label{eq:a}\nx &= 1 \\\\\ny &= 2\n\\end{align}\nby hand.', 'beds.tex').replace(/\s+/g, ' '),
    'We solve $$\\begin{aligned} x &= 1 \\\\ y &= 2 \\end{aligned}$$ by hand.')
})

test('a percent sign is a comment in TeX and not in Markdown', () => {
  assert.equal(findPassage('Only 5 % of them grew.', '5 % of them grew.', 'notes.md').line, 1)
  assert.equal(findPassage('Only five % of them grew.', 'of them', 'notes.tex').error, 'missing')
})

test('a version rewritten all around the place says so instead of showing the whole file', () => {
  const long = Array.from({ length: 600 }, (_, i) => `word${i}`).join(' ')
  const other = Array.from({ length: 600 }, (_, i) => `other${i}`).join(' ')
  const range = findPassage(long, 'word300 word301', 'beds.tex')
  const place = placeInVersions(long, range, [{ name: 'April version', text: other }, { name: 'May 18 version', text: long }], 'beds.tex')
  assert.match(place.versions[0].missing, /Too much around this place/)
  assert.equal(place.versions[1].passage, 'word300 word301')
  assert.match(comparisonMessage({ file: 'beds.tex', line: 1, why: 'x', now: place.now, versions: place.versions, option: 'new' }), /\*\*April version\*\*\n\n> \*Too much/)
})

test('an edit already made ends with what the paper says now', () => {
  const range = findPassage(current, 'we choose the water to fit the soil,', 'beds.tex')
  const { versions, now } = placeInVersions(current, range, [{ name: 'May 18 version', text: submitted }, { name: 'Before this edit', text: current.replace('to fit the soil', 'by the soil') }], 'beds.tex')
  const text = comparisonMessage({ file: 'beds.tex', line: 4, why: 'x', versions, now })
  assert.deepEqual(text.match(/^\*\*[^`*]+\*\*$/gm), ['**May 18 version**', '**Before this edit**', '**Now (new words in bold)**'])
})

test('paragraphs stay apart and lines within one run together', () => {
  assert.equal(readable('One\nline.\n\n  Another\n  paragraph.\n', 'beds.tex'), 'One line.\n\nAnother paragraph.')
})

test('replacing a passage leaves every other byte and every comment', () => {
  const next = 'In contrast, we water by the soil \\citep{moss2001}.'
  const { text, line } = replacePassage(current, 'In contrast, we choose the water to fit the soil, which avoids a schedule \\citep{moss2001,fern2010}.', next, 'beds.tex')
  assert.equal(line, 4)
  assert.equal(text, `${before}% coauthor's\n${next} A longer account is in Appendix B.${after}`)
  assert.equal(replacePassage(current, 'gone', next, 'beds.tex').error, 'missing')
})

test('putting the old passage back restores the file', () => {
  const file = 'One two three.\n\nFour five\nsix.\n'
  const edited = replacePassage(file, 'Four five six.', 'Seven.', 'a.tex').text
  assert.equal(replacePassage(edited, 'Seven.', 'Four five\nsix.', 'a.tex').text, file)
})
