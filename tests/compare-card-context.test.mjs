import assert from 'node:assert/strict'
import test from 'node:test'
import { comparePassages, contextPieces, parseCompareMessage, renderCompareCard } from '../src/fleet/compare-card.mjs'
import { sectionAround } from '../server/lib/passage-section.mjs'
import { compareBatchMessage } from '../shared/compare-batch.mjs'
import { findPassage, placeInVersions, printedNames } from '../shared/compare-text.mjs'

const file = 'beds.tex', names = printedNames([], [{ 'sec:soil': { number: '3' } }])
const paper = `\\section{Water}\nThe can leaks.

\\section{Soil}\\label{sec:soil}
The north bed is dry. The south bed is not, as Section~\\ref{sec:soil} says. % a note
We moved \\emph{the hose} there.

\\begin{figure}\\includegraphics{plot}\\caption{A plot.}\\end{figure}
It helped.\\footnote{Twice {or} so.} Nobody knows why.

\\section{Wind}\nThe gate bangs.\n`
const before = 'The south bed is not, as Section~\\ref{sec:soil} says.'
function sent(options, edited = false, text = paper, was = before) {
  const place = placeInVersions(text, findPassage(text, was, file), edited ? [{ name: 'Before this edit', text: paper }] : [], file)
  return compareBatchMessage('garden', [{ file, line: 5, title: 'x', edited, apply: edited, slot_id: 'slot_1', option_ids: options.map((_, i) => `opt_${i}`), options: options.map((after, i) => ({ after, why: 'Clearer.', title: `T${i}` })), place, before }], names)
}
const passagesOf = ({ message, compare }) => comparePassages(parseCompareMessage(message, compare))
const around = (texts, { shown }) => sectionAround(texts, shown, { file, line: 5, names })

test('soft wraps, abbreviations and punctuation inside formulas cannot cut a sentence', () => {
  const pieces = ['See Fig. 2 for $x. Y$\nand the result. ', 'Then $$x. Y +\n z$$ follows. ', 'Done.']
  assert.deepEqual(contextPieces(pieces.join('')), pieces)
})

test('two changes in one version bound the same gap in the readable section', () => {
  const locate = words => sectionAround([paper], [words], { file, names, revisions: ['one'] })
  const a = locate('The north bed is dry.'), b = locate('Nobody knows why.')
  assert.equal(a.heading, b.heading)
  assert.equal(a.revision, b.revision)
  const gap = b.before.slice(a.end)
  assert.ok(gap.includes('Section 3'))
  assert.ok(gap.includes('It helped.'))
  assert.equal(gap, a.after.slice(0, -'Nobody knows why.'.length))
})

test('the text around a proposed change is the rest of its section, and starts where the card stops', () => {
  for (const after of [`${before} We ought to look.`, 'The south bed is wet, as Section~\\ref{sec:soil} says.', 'Nothing of the kind has ever been seen near any other bed in this garden.']) {
    const passages = passagesOf(sent([after])).filter(Boolean)
    assert.ok(passages.length)
    for (const passage of passages) {
      assert.deepEqual([passage.file, passage.slot, passage.option], [file, 'slot_1', 'opt_0'])
      const found = around([paper], passage)
      assert.ok(found, JSON.stringify(passage.shown))
      assert.equal(found.before.trim(), '§ Soil. The north bed is dry.')
      assert.match(found.after, /^ We moved \*the hose\* there\.\n\n\s*It helped\. Nobody knows why\.$/)
    }
  }
})

test('several options and an edit already made are found too, and an older card without its data', () => {
  const several = passagesOf(sent([`${before} One.`, `${before} Two.`]))
  assert.deepEqual(several.map(passage => passage.option), ['opt_0', 'opt_1'])
  assert.ok(several.every(passage => around([paper], passage)))
  const now = `${before} It was looked at.`, made = passagesOf(sent([now], true, paper.replace(before, now), now)).at(-1)
  assert.ok(around([paper], made), 'as it was')
  assert.ok(around([paper.replace(before, now)], made), 'and as it is')
  const { message } = sent([`${before} One.`]), old = comparePassages(parseCompareMessage(message))
  assert.ok(around([paper], old.at(-1)))
})

test('a passage that is gone, or in two places alike, has nothing around it; the text it was made against is tried first', () => {
  const [passage] = passagesOf(sent([`${before} One.`])).slice(-1)
  assert.equal(around(['\\section{Soil}\nAll new.', null], passage), null)
  assert.equal(around([`${paper}`.replace(before, `${before} ${before}`)], passage), null)
  assert.match(around([paper, paper.replace('is dry', 'is wet')], passage).before, /is dry/)
})

test('a card carries what finds its section, and one that is not about a paper does not', () => {
  const { message, compare } = sent([`${before} One.`]), html = parsed => renderCompareCard(parsed, { esc: s => String(s).replaceAll('&', '&amp;').replaceAll('"', '&quot;'), renderSegment: s => s })
  assert.match(html(parseCompareMessage(message, compare)), /data-compare-project="garden" data-compare-passages="%5B/)
  assert.doesNotMatch(html({ ...parseCompareMessage(message, compare), project: null }), /data-compare-passages/)
})
