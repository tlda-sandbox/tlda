import test from 'node:test'
import assert from 'node:assert/strict'
import { CUT_HERE, findPassage, highlightNew, inlineDiff, plainType, TYPE, markNew, placeInVersions, comparisonMessage, printedNames, readable, replacePassage, reversibleSpan, surroundingSentences } from './compare-text.mjs'

test('a cut or repeated replacement stays uniquely selectable for undo', () => {
  const text = 'Here. We water. There. Here.'
  for (const next of ['', 'Here.']) {
    const replaced = reversibleSpan(text, 'We water.', next, 'beds.tex')
    assert.equal(replaced.text, text.replace('We water.', next))
    assert.equal(replacePassage(replaced.text, replaced.after, replaced.before, 'beds.tex').text, text)
  }
})

test('splice context follows sentences and stops at paragraph and structural boundaries', () => {
  const around = (text, n, file = 'beds.tex') => surroundingSentences(text, findPassage(text, 'Here.', file), file, n)
  const text = 'First. Dr. Green\nplants. Here. Why? Last!'
  assert.deepEqual(around(text), { before: 'Dr. Green\nplants.', after: 'Why?' })
  assert.deepEqual(around(text, 2), { before: 'First. Dr. Green\nplants.', after: 'Why? Last!' })
  assert.deepEqual(around('Earlier.\r\n\r\nHere.\n\nLater.'), { before: '', after: '' })
  assert.deepEqual(around('\\section{New bed} Here. \\begin{proof} Test.'), { before: '', after: '' })
  assert.deepEqual(around('\\end{proof} Here. \\subsection*{Water}'), { before: '', after: '' })
  assert.deepEqual(around('## A heading\nHere.\n# More', 1, 'beds.md'), { before: '', after: '' })
})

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

test('a proposal shows what each open version says there, by name, and one merged inline diff for the edit', () => {
  const text = compare('In contrast, we choose the water to fit the soil, which avoids a schedule \\citep{moss2001,fern2010}.',
    'In contrast, we water by the soil and not by the clock \\citep{moss2001}.', [{ name: 'May 18 version', text: submitted }])
  assert.match(text, /^\*\*`beds\.tex`, line 4\.\*\* It says why\./)
  const [, old, proposed] = text.split(/\n\n(?=\*\*)/)
  assert.match(old, /^\*\*May 18 version\*\*\n\n> In contrast, we water by the soil \(moss2001\)\./)
  assert.match(proposed, /^\*\*Option, not in the paper\*\* \(~~cut~~ \/ \*\*added\*\*\)/)
  assert.match(proposed, /we ~~choose the~~ water ~~to fit~~ \*\*by\*\* the soil ~~, which avoids a schedule \(moss2001; fern2010\)~~ \*\*and not by the clock \(moss2001\)\*\*\./)
})

test('two open versions are both shown, and the place grows until it is the same in each', () => {
  const april = submitted.replace('Our beds are small,', 'Our beds are few,')
  const text = compare('A longer account is in Appendix B.', '', [{ name: 'April version', text: april }, { name: 'May 18 version', text: submitted }])
  for (const name of ['April version', 'May 18 version', 'Option, not in the paper']) assert.match(text, new RegExp(`\\*\\*${name}`))
  assert.match(text, /~~A longer account is in Appendix B\.~~/)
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
  assert.match(text, /\*\*Option, not in the paper\*\* \(vs\. May 18 version and Now; ~~cut~~\)/)
  assert.match(text, /^> We planted twelve ~~of them in the spring~~\.$/m)
  assert.equal(text.match(/^> /gm).length, 1)
})

test('a passage is found across line breaks, and refused when it is not there or not unique', () => {
  assert.equal(findPassage(current, 'Small errors in the timing lead to large', 'beds.tex').line, 1)
  assert.equal(findPassage(current, 'not in the paper', 'beds.tex').error, 'missing')
  assert.equal(findPassage('a b a b', 'a b', 'beds.tex').error, 'repeated')
})

test('formulas stay whole, and citations and references read as words', () => {
  assert.equal(readable('Take~$x_1 + y$ from \\eqref{eq:one}, as in \\citet[p.~3]{moss2001}.', 'beds.tex'), 'Take $x_1 + y$ from (eq:one), as in moss2001, p. 3.')
  assert.equal(markNew('Take $x + z$ now', ['Take $x + y$ now']), 'Take **$x + z$** now')
})

test("a paper's bold is plain, and its inline math is math", () => {
  assert.equal(readable('\\textbf{Bal} uses \\( x + y \\) here', 'beds.tex'), 'Bal uses $x + y$ here')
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
  assert.deepEqual(text.match(/^\*\*[^`\n]+$/gm), ['**May 18 version**', '**Now** (~~cut~~ / **added**)'])
  assert.match(text, /water ~~by~~ \*\*to fit\*\* the soil/)
})

test('readable strips TeX layout directives, double paragraph periods, and theorem environments', () => {
  const names = printedNames([], [{ 'prop:bal': { number: '1', envName: 'Proposition' } }])
  const tex = '\\sloppy\n\\noindent\n\\paragraph{Data structure.}\nFirst.\n\\begin{proposition}[Balance]\\label{prop:bal}\nWeights sum to one.\n\\end{proposition}'
  assert.equal(readable(tex, 'beds.tex', names), '§ Data structure. First.\n\nProposition 1 (Balance). Weights sum to one.')
})

test('inlineDiff keeps math spans indivisible and falls back to null on full rewrites', () => {
  assert.equal(inlineDiff('Take $x_1 + y$ now.', 'Take $x_1 + z$ now.'), 'Take ~~$x_1 + y$~~ **$x_1 + z$** now.')
  assert.equal(inlineDiff('The cat sat on the mat.', 'Dogs run fast in winter.'), null)
  const fullRewrite = comparisonMessage({
    file: 'beds.tex', line: 1, why: 'Rewrite completely.', versions: [],
    now: 'The cat sat on the mat.', option: 'Dogs run fast in winter.',
  })
  assert.match(fullRewrite, /\*\*Now\*\*\n\n> The cat sat on the mat\.\n\n\*\*Option, not in the paper\*\*\n\n> Dogs run fast in winter\./)
})

test('paragraphs stay apart and lines within one run together', () => {
  assert.equal(readable('One\nline.\n\n  Another\n  paragraph.\n', 'beds.tex'), 'One line.\n\nAnother paragraph.')
})

test('citations and references read the way the paper prints them', () => {
  const names = printedNames([`\\bibitem[{Moss et~al.(2001)Moss, Fern \\&\n  Reed}]{moss2001}\nMoss.\n\\bibitem[{Fern \\& Reed(2010{\\natexlab{a}})}]{fern2010}\nFern.`],
    [{ 'eq:rain': { number: '{17}' }, 'sec:more': { number: '{B}' }, 'thm:grow': { number: '{1}', envName: 'Theorem' }, 'sec:in': { number: '{2}.{1}' } }])
  const read = tex => readable(tex, 'beds.tex', names)
  assert.equal(read('Water \\citep{moss2001,fern2010}.'), 'Water (Moss et al., 2001; Fern & Reed, 2010a).')
  assert.equal(read('See \\citep[e.g.][p.~3]{moss2001} and \\citep[p.~4]{fern2010}.'), 'See (e.g. Moss et al., 2001, p. 3) and (Fern & Reed, 2010a, p. 4).')
  assert.equal(read('As \\citet{fern2010} and \\citet[Section~2]{moss2001} say'), 'As Fern & Reed (2010a) and Moss et al. (2001, Section 2) say')
  assert.equal(read('beds (\\citealp{moss2001, fern2010}; see \\Appref{sec:more})'), 'beds (Moss et al., 2001; Fern & Reed, 2010a; see Appendix B)')
  assert.equal(read('by~\\eqref{eq:rain}, \\Cref{thm:grow} and Section~\\ref{sec:in}'), 'by (17), Theorem 1 and Section 2.1')
  assert.equal(read('\\citep{gone1999} and \\eqref{eq:gone}'), '(gone1999) and (eq:gone)')
})

test('a sentence that was rewritten is not covered in bold, and one that was added is', () => {
  const old = 'We generalize balancing methods, which choose weights to satisfy conditions rather than plugging estimates into a formula. A fuller discussion is in the appendix, with more references to earlier work.'
  assert.equal(markNew('We generalize augmented methods to make this adjustment, using weights chosen to balance a model for the error of the fit instead of inverting probabilities.', [old]), null)
  const added = `${old} The beds were planted in the spring, the rain came early that year, and nobody had to water them until the middle of July, when the soil was already dry to the depth of a hand and the first beans had failed.`
  assert.match(markNew(added, [old]), /earlier work\. \*\*The beds were planted.*had failed\.\*\*$/)
})

test('a word or two kept between changes is part of one change', () => {
  assert.equal(markNew('Our beds are few and they were watered by hand each day of that summer', ['Our beds are small, and drain well each day of that summer']),
    'Our beds are **few and they were watered by hand** each day of that summer')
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

test('readable strips TeX control-space in prose without breaking linebreaks, commands, or math', () => {
  assert.equal(
    readable('Use a norm, e.g.\\ one with i.e.\\\nweak interactions, and $a \\ b$.', 'beds.tex'),
    'Use a norm, e.g. one with i.e. weak interactions, and $a \\ b$.',
  )
  assert.equal(
    readable('Line one \\\\ line two and \\emph{italic} stays clean.', 'beds.tex'),
    'Line one \\\\ line two and *italic* stays clean.',
  )
  assert.equal(
    readable('End of para e.g.\\\n\nNext paragraph.', 'beds.tex'),
    'End of para e.g.\\\n\nNext paragraph.',
  )
})

test('the new text alone, with what is new marked and a sign where words only went', () => {
  assert.equal(highlightNew('The north bed gets sun.', 'The south bed gets sun.'), 'The **south** bed gets sun.')
  assert.equal(highlightNew('Water it.', 'Water it.'), null)
  assert.equal(highlightNew('Water it well.', 'Water it.'), `Water it. ${CUT_HERE}`, 'one word gone is said when nothing else is')
  assert.equal(highlightNew('We dug the bed, which took all day, by hand.', 'We dug the bed by hand.'), `We dug the bed ${CUT_HERE} by hand.`)
  assert.equal(highlightNew('Beds take two days to dig in spring.', 'Beds take days to dig in autumn.'), 'Beds take days to dig in **autumn.**', 'a word or two gone beside a change is not')
  assert.equal(highlightNew('Nothing here is kept.', 'All of it was written again.'), '**All of it was written again.**', 'a rewrite is marked too')
  assert.equal(highlightNew('Take $x + y$ now', 'Take $x + z$ now'), 'Take **$x + z$** now')
})

test("an equation's number has its parentheses whatever the paper calls the command, and accents are letters", () => {
  const names = printedNames([], [{ 'eq:sun': { number: '10' } }])
  assert.match(readable('See~\\peqref{eq:sun} and \\eqref{eq:sun}.', 'main.tex', names), /^See \((?:10|eq:sun)\) and \((?:10|eq:sun)\)\.$/)
  assert.equal(readable("The Mat\\'ern and Erd\\\"{o}s beds, $x\\'y$", 'main.tex'), "The Matérn and Erdös beds, $x\\'y$")
})

test('the type the paper prints a word in is kept when asked for, apart from the marks of a change', () => {
  const tex = '\\paragraph{Beds.} \\textbf{North} gets \\emph{some} sun.'
  assert.equal(readable(tex, 'main.tex'), '§ Beds. North gets *some* sun.')
  const typed = readable(tex, 'main.tex', undefined, { type: true })
  assert.equal(typed, `${TYPE.italicOn}Beds.${TYPE.italicOff} ${TYPE.boldOn}North${TYPE.boldOff} gets ${TYPE.italicOn}some${TYPE.italicOff} sun.`)
  assert.equal(plainType(typed), 'Beds. North gets some sun.')
  assert.equal(highlightNew(typed, typed.replace('some', 'full')), typed.replace(`${TYPE.italicOn}some${TYPE.italicOff}`, `**${TYPE.italicOn}full${TYPE.italicOff}**`))
})
