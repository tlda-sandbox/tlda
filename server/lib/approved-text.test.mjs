import assert from 'node:assert/strict'
import { test } from 'node:test'
import { paperVersion, runForward, stretches, together } from './approved-text.mjs'

const BODY = String.raw`\documentclass{article}
\newcommand{\rate}{n^{-1/2}}
\newcommand{\bound}{C \rate}
\begin{document}
\section{Beds}
The north bed is dry. The south bed is wet, and $x \le 0.4$ there.
The error is at most $\bound$ in every bed.

Water comes from the well. It is cold.
\input{more}
\begin{figure}
\includegraphics{plot}
\caption{Water by bed.}
\end{figure}
\end{document}
`
const MORE = String.raw`The gate sticks. Nobody has oiled it.
`
let commits = 0
const version = (changes = {}, plot = 'plot-1') => {
  const texts = new Map(Object.entries({ 'main.tex': BODY, 'more.tex': MORE, ...changes }).filter(([, text]) => text !== null))
  return paperVersion({ commit: `c${++commits}`, texts, roots: ['main.tex'], files: new Map([...[...texts.keys()].map(path => [path, path]), ['figs/plot.pdf', plot]]) })
}
const old = version()
const all = { status: 'approved', whole: true, approvedAtCommit: old.commit }
const span = (from, phrase, status = 'approved', file = 'main.tex') => {
  const at = from.texts.get(file).indexOf(phrase)
  assert.ok(at >= 0, phrase)
  return { status, approvedAtCommit: from.commit, spans: [[file, at, at + phrase.length]] }
}
const run = (current, marks = [all], ...more) => {
  const known = new Map([old, current, ...more].map(item => [item.commit, item]))
  const { state, breaks } = runForward(marks, commit => known.get(commit), current)
  const says = sentence => current.texts.get(sentence.file).slice(sentence.from, sentence.to)
  return {
    lost: current.sentences.filter(({ index }) => state[index]?.status !== 'approved').map(says),
    green: current.sentences.filter(({ index }) => state[index]?.status === 'approved').map(says),
    breaks: current.sentences.filter(({ index }) => breaks.has(index)).map(says),
    runs: stretches(current, { state, breaks }),
  }
}
const edit = (from, to, text = BODY) => { assert.ok(text.includes(from), from); return text.replace(from, () => to) }

test('1, 10. lines added above: every mark stays with its words', () => {
  const now = run(version({ 'main.tex': edit('\\section{Beds}', `${'% a comment\n'.repeat(10)}\\section{Beds}`) }))
  assert.deepEqual([now.lost, now.breaks], [[], []])
  const added = run(version({ 'main.tex': edit('The north', 'This is new. The north') }))
  assert.deepEqual(added.lost, ['This is new.'])
  assert.equal(added.runs.find(({ status }) => status === null).startLine, 6)
})

test('2. one word, number, sign or symbol: that sentence only', () => {
  for (const [from, to] of [['bed is dry', 'bed is not dry'], ['0.4', '0.6'], ['\\le', '<'], ['It is cold', 'It was cold'], ['x \\le', '-x \\le']]) {
    const now = run(version({ 'main.tex': edit(from, to) }))
    assert.equal(now.lost.length, 1, `${from} → ${to}`)
    assert.ok(now.lost[0].includes(to))
  }
})

test('3. a sentence cut: its neighbours stay, with a break between them', () => {
  const now = run(version({ 'main.tex': edit(' The south bed is wet, and $x \\le 0.4$ there.', '') }))
  assert.deepEqual(now.lost, [])
  assert.deepEqual(now.breaks.length, 1)
  assert.match(now.breaks[0], /^The error/)
  assert.match(run(version({ 'more.tex': 'Nobody has oiled it.\n' })).breaks[0], /^Nobody/, 'also at the start of a file')
})

test('4. moved word for word, also into another file', () => {
  const now = run(version({ 'main.tex': edit(' It is cold.', ''), 'more.tex': `${MORE}\nIt is cold.\n` }))
  assert.deepEqual(now.lost, [])
  assert.ok(now.breaks.some(text => /^It is cold/.test(text)))
})

test('5. the same sentence twice, approved once: only that one', () => {
  const twice = version({ 'more.tex': 'The gate sticks. It is cold. Nobody has oiled it.\n' })
  const now = run(version({ 'more.tex': 'The gate sticks. It is cold. Nobody has oiled it.\n', 'main.tex': edit('The north', 'New here. The north') }), [span(twice, 'It is cold.')], twice)
  assert.deepEqual(now.green, ['It is cold.'])
  assert.equal(now.runs.find(({ status }) => status === 'approved').file, 'main.tex')
  const copied = run(version({ 'more.tex': 'The gate sticks. It is cold. Nobody has oiled it.\n' }))
  assert.deepEqual(copied.lost, ['It is cold.'], 'a copy added since is not the approved one')
})

test('6. the same source that prints differently', () => {
  for (const [from, to] of [['{n^{-1/2}}', '{n^{-1/4}}'], ['{C \\rate}', '{\\rate}']]) {
    assert.deepEqual(run(version({ 'main.tex': edit(from, to) })).lost.filter(text => /^The/.test(text)), ['The error is at most $\\bound$ in every bed.'])
  }
})

test('7. only line breaks, spacing and comments', () => {
  const now = run(version({ 'main.tex': edit('bed is dry. The south', 'bed\n  is dry.% why?\n\tThe   south').replace('cold.', 'co%\n   ld.') }))
  assert.deepEqual([now.lost, now.breaks], [[], []])
  assert.equal(run(version({ 'main.tex': edit('is cold', 'iscold') })).lost.length, 1)
})

test('8. another picture behind the same caption', () => {
  const now = run(version({}, 'plot-2'))
  assert.deepEqual(now.lost, ['\\includegraphics{plot}'])
  assert.ok(now.green.includes('\\caption{Water by bed.}'))
})

test('9. changed and changed back', () => {
  const changed = version({ 'main.tex': edit('is dry', 'is damp') })
  assert.equal(run(changed).lost.length, 1)
  assert.deepEqual(run(version()).lost, [])
})

test('approvals add up, and an erasure outlasts an older approval', () => {
  const later = version({ 'main.tex': edit('is dry', 'is damp') })
  const third = version({ 'main.tex': edit('is dry', 'is damp').replace('The north', '% moved\nThe north') })
  assert.deepEqual(run(third, [all, span(later, 'The north bed is damp.')], later).lost, [])
  const erased = run(third, [all, span(later, 'comes from', 'unchecked')], later)
  assert.deepEqual(erased.lost, ['The north bed is damp.', 'Water comes from the well.'])
  assert.deepEqual(run(third, [all, span(later, 'comes from', 'unchecked'), span(later, 'Water comes from the well.')], later).lost, ['The north bed is damp.'])
})

test('part of a sentence is not the sentence', () => {
  assert.deepEqual(run(old, [span(old, 'The north bed is')]).green, [])
})

test('text the version does not print is not approved with it', () => {
  const hidden = version({ 'main.tex': edit('Water comes', '% Oil it.\n\\iffalse Paint it. \\fi Water comes'), 'notes.tex': 'Sell it.\n' })
  const now = run(version({ 'main.tex': edit('Water comes', 'Oil it. Paint it. Sell it. Water comes'), 'notes.tex': 'Sell it.\n' }), [{ ...all, approvedAtCommit: hidden.commit }], hidden)
  assert.deepEqual(now.lost, ['Oil it.', 'Paint it.', 'Sell it.'])
})

test('one file of a version', () => {
  assert.deepEqual(run(old, [{ ...all, files: ['more.tex'] }]).green, ['The gate sticks.', 'Nobody has oiled it.'])
})

test('a branch the paper does not take is not approved, and turning it on shows', () => {
  const both = String.raw`\newif\ifshort
\ifshort Oil the gate. \else Leave the gate. \fi
`
  const first = version({ 'more.tex': both })
  const marks = [{ ...all, approvedAtCommit: first.commit }]
  assert.ok(run(first, marks).green.includes('Leave the gate.'))
  const flipped = run(version({ 'more.tex': both.replace('\\ifshort\n', '\\ifshort\\shorttrue\n') }), marks, first)
  assert.deepEqual(flipped.lost.filter(text => /gate/.test(text)), ['Oil the gate.'])
})

test('two documents that share a file: each answers for how it prints it', () => {
  const texts = rate => new Map([['long.tex', '\\newcommand{\\rate}{fast}\n\\input{body}\n'], ['short.tex', `\\newcommand{\\rate}{${rate}}\n\\input{body}\n`], ['body.tex', 'It is \\rate. It is cold.\n']])
  const paper = (rate, commit) => ['long.tex', 'short.tex'].map(root => paperVersion({ commit, files: new Map(), texts: texts(rate), roots: [root] }))
  const before = paper('slow', 'a'), now = paper('steady', 'b')
  const answers = now.map(version => ({ version, answer: runForward([{ status: 'approved', whole: true, approvedAtCommit: 'a' }], () => before, version) }))
  const green = ({ version, answer }) => version.byFile.get('body.tex').map(({ index }) => answer.state[index]?.status === 'approved')
  assert.deepEqual(answers.map(green), [[true, true], [false, true]])
  assert.deepEqual(stretches(together(answers).version, together(answers).answer).filter(({ file }) => file === 'body.tex').map(({ status, only }) => [status, only]), [['approved', 'long.tex'], ['approved', undefined]])
})

const LEVEL = String.raw`\begin{equation}
\level_u = \frac{1}{n}\sum_{i=1}^n w_{iu}
\end{equation}`
const PUMPED = String.raw`\documentclass{article}
\newcommand{\level}{\hat L}
\begin{document}
\section{Pumps}
The pump runs at night. The level in bed $u$ is
${LEVEL}
where $n$ is the number of pipes. Nobody measures it by day.
\section{Pipes}
The pipes are old. They leak in spring.
\end{document}
`
const pumped = version({ 'main.tex': PUMPED })
const pump = (...edits) => run(version({ 'main.tex': edits.reduce((text, [from, to]) => edit(from, to, text), PUMPED) }), [{ ...all, approvedAtCommit: pumped.commit }], pumped)
const AROUND = ['The level in bed $u$ is', 'where $n$ is the number of pipes.']

test('a displayed equation keeps its green when the words around it change, and they lose theirs together', () => {
  assert.deepEqual([pump().lost, pump().breaks], [[], []])
  for (const [from, to] of [['The level in', 'The mean level in'], ['pipes.', 'old pipes.']]) {
    const now = pump([from, to])
    assert.deepEqual(now.lost, AROUND.map(words => words.replace(from, to)))
    assert.ok(now.green.includes(LEVEL))
  }
})

test('it keeps it on purpose when the words that say what a symbol means change: they are what is no longer green', () => {
  const now = pump(['the number of pipes', 'the number of days'])
  assert.ok(now.green.includes(LEVEL))
  assert.deepEqual(now.lost, [AROUND[0], 'where $n$ is the number of days.'])
})

test('an equation is all as approved or not at all, macros too, and its sentence goes with it', () => {
  for (const [from, to] of [['w_{iu}', 'v_{iu}'], ['\\level_u =', '\\level_u &= 0 \\\\\n&='], ['{\\hat L}', '{\\bar L}']]) {
    const lost = pump([from, to]).lost.filter(says => !says.includes('\\documentclass'))
    assert.deepEqual([lost.length, lost[0], lost[2]], [3, ...AROUND], `${from} → ${to}`)
  }
})

test('only a display stands apart: a formula in a line, an argument or a condition goes with its sentence', () => {
  assert.deepEqual(pump(['The level in bed $u$', 'The depth in bed $u$']).lost[0], 'The depth in bed $u$ is')
  for (const [open, close] of [['\\footnote{', '}'], ['{\\small\\ifdry ', '\\fi}']]) {
    const text = edit(LEVEL, `this${open}the level\n${LEVEL}${close}\n`, PUMPED), was = version({ 'main.tex': text })
    const now = run(version({ 'main.tex': edit('number of pipes', 'number of days', text) }), [{ ...all, approvedAtCommit: was.commit }], was)
    assert.ok(!now.green.some(says => says.startsWith('\\begin{equation}')), open)
  }
})

test('an approved equation pasted somewhere else too: only the one among its own words, or neither', () => {
  const pasted = ['They leak in spring.', `They leak in spring, by\n${LEVEL}\nin a wet year.`]
  const at = ({ runs }) => runs.filter(({ from, to, status }) => status === 'approved' && to > from).map(({ startLine, endLine }) => [startLine, endLine])
  const copy = pump(pasted), line = 6
  assert.equal(copy.green.filter(says => says === LEVEL).length, 1)
  assert.ok(at(copy).some(([first, last]) => first <= line && last >= line + 2), 'the one that was approved')
  assert.equal(copy.lost.filter(says => says === LEVEL).length, 1)
  // Its sentence has changed as well, and the words on one side of it are still the same.
  const beside = pump(pasted, ['number of pipes', 'number of days'])
  assert.ok(at(beside).some(([first, last]) => first <= line && last >= line + 2), 'still the one that was approved')
  assert.equal(beside.lost.filter(says => says === LEVEL).length, 1)
  // Neither side is the same, or the copy took them along.
  for (const more of [[['number of pipes', 'number of days'], ['The level in', 'The depth in']], [['number of pipes', 'number of days'], ['spring, by', 'spring. The level in bed $u$ is']]]) {
    assert.equal(pump(pasted, ...more).lost.filter(says => says === LEVEL).length, 2)
  }
})

test('an equation that is there once is itself wherever it goes', () => {
  const now = pump([`\n${LEVEL}\nwhere`, ' low, where'], ['They leak in spring.', `They leak in spring, by\n${LEVEL}\nin a wet year.`])
  assert.ok(now.green.includes(LEVEL))
})

const after = (display, next) => {
  const text = `\\begin{document}\nThe level is\n\\[ L = 2 ${display}\\]${next}\n\\end{document}\n`, was = version({ 'main.tex': text })
  return run(version({ 'main.tex': edit('holds', 'fails', text) }), [{ ...all, approvedAtCommit: was.commit }], was).green.includes('The level is')
}

test('after an equation with no full stop, a blank line ends the sentence, and so does a capital if there is no punctuation at all', () => {
  assert.equal(after('', '\n\nThe rule holds.'), true)
  assert.equal(after(',', '\n\nThe rule holds.'), true)
  assert.equal(after('', '\nThe rule holds.'), true)
  assert.equal(after('\\label{eq:l}', '\nThe rule holds.'), true)
  assert.equal(after('', '\nwhere the rule holds.'), false)
  assert.equal(after(',', '\nTheorem 2 holds.'), false)
  assert.equal(after(',\\label{eq:l}', '\nTheorem 2 holds.'), false)
})

test('a name after an equation is taken for a new sentence, and still nothing that changed is green', () => {
  const text = String.raw`\begin{document}
The beds with
\[ L = 2 \]
Lipschitz walls are dry.
\end{document}
`
  const was = version({ 'main.tex': text })
  for (const [from, to] of [['dry', 'wet'], ['beds', 'rows'], ['= 2', '= 3']]) {
    const now = run(version({ 'main.tex': edit(from, to, text) }), [{ ...all, approvedAtCommit: was.commit }], was)
    assert.ok(now.lost.some(says => says.includes(to)), `${from} → ${to}`)
    assert.ok(!now.green.some(says => says.includes(to)), `${from} → ${to}`)
  }
})

test('the end of a group around an equation is not one of the words beside it', () => {
  const text = PUMPED.replace(LEVEL, () => `{\\small\n${LEVEL}}`), was = version({ 'main.tex': text })
  const now = run(version({ 'main.tex': edit('number of pipes', 'number of days', text) }), [{ ...all, approvedAtCommit: was.commit }], was)
  assert.ok(now.green.includes(LEVEL))
  assert.ok(!now.lost.some(says => says.startsWith('}')))
})
