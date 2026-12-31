// One small change at a time to something approved: that sentence has to stop
// being green, and nothing green may say what the approved version doesn't.
// What is approved is looked up here without any of the code under test.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { paperVersion, runForward } from './approved-text.mjs'

const BODY = String.raw`\section{Beds}
The hose reaches $\hat\lambda_u \le 0.4$ of the north bed. The gate does not stick when $\sigma^2 > 1$.
% a remark nobody prints
Water is cold, and the pump (the old one) can run for 12 hours: it uses $x_1 + x_2 - 3$ litres.
We write
\begin{equation}
\hat\psi = \frac{1}{n}\sum_{i=1}^{n} \gamma_i \{ y_i - \mu(x_i) \} + \rate.
\end{equation}
The seeds are dry; they were not watered in June, July or August.
\begin{lemma}
Suppose $\phi \ge 0$ and $\tau < 5$. Then the bed is level.
\end{lemma}
\begin{itemize}
\item The first row has 14 plants.
\item The second row has none.
\end{itemize}
Nobody has measured the slope, which is $2 \times 10^{-3}$ at most.
`
const root = rate => `\\documentclass{article}\n\\newcommand{\\rate}{${rate}}\n\\begin{document}\n\\input{body}\n\\end{document}\n`
const paper = (body, { long = 'n^{-1/2}', short = 'n^{-1/4}' } = {}) => {
  const texts = new Map([['long.tex', root(long)], ['short.tex', root(short)], ['body.tex', body]])
  return ['long.tex', 'short.tex'].map(name => paperVersion({ commit: `${name} ${body.length}`, files: new Map(), texts, roots: [name] }))
}
const approved = paper(BODY)
const green = document => {
  const { state, breaks } = runForward([{ status: 'approved', whole: true, approvedAtCommit: 'then' }], () => approved, document)
  const text = document.texts.get('body.tex')
  return document.byFile.get('body.tex').map(({ index, from, to }) => ({ from, to, says: text.slice(from, to), green: !!state[index], broken: breaks.has(index) }))
}
const plain = text => text.replace(/(?<!\\)%[^\n]*/g, '').replace(/\s+/g, '')

const KINDS = [
  [/\d/g, digit => String((Number(digit) + 1) % 10)], [/[+]/g, () => '-'], [/-/g, () => '+'], [/\\le(?![a-z])/g, () => '<'], [/\\hat/g, () => '\\bar'],
  [/[<>=]/g, () => '\\ne '], [/_/g, () => '^'], [/\\(?:lambda|gamma|tau|sigma|psi|phi|mu)(?![a-z])/g, name => name === '\\lambda' ? '\\gamma' : '\\lambda'],
  [/\b(?:is|are|can|does)\b/g, word => `${word} not`], [/\bnot /g, () => ''], [/[a-z](?=[a-z]{3})/g, letter => letter === 'q' ? 'x' : 'q'], [/[()]/g, () => ''], [/\$/g, () => ''],
]

test('everything is green in the version that was approved', () => {
  for (const document of approved) assert.deepEqual(green(document).filter(sentence => !sentence.green), [])
})

test('every small change to an approved sentence takes its green, and no other green says anything new', () => {
  let tried = 0
  for (const [pattern, to] of KINDS) for (const found of BODY.matchAll(pattern)) {
    const line = BODY.slice(BODY.lastIndexOf('\n', found.index) + 1, found.index)
    if (/(^|[^\\])%/.test(line) || /\\(?:begin|end|item|section|rate|frac|sum|times|input)?\{?[a-z]*$/.test(line) && /\\[a-z]*\{?[a-z]*$/.test(line)) continue
    const put = to(found[0]), body = BODY.slice(0, found.index) + put + BODY.slice(found.index + found[0].length)
    for (const document of paper(body)) {
      const sentences = green(document), at = found.index
      const changed = sentences.filter(({ from, to: end }) => from <= at && end >= at)
      const why = `${found[0]} → ${put || 'nothing'} in “${body.slice(Math.max(0, at - 30), at + 30)}”`
      assert.ok(changed.length && changed.some(sentence => !sentence.green), `still green after ${why}`)
      for (const { says } of sentences.filter(sentence => sentence.green)) assert.ok(plain(BODY).includes(plain(says)), `not in what was approved: ${says}, after ${why}`)
    }
    tried++
  }
  assert.ok(tried > 100, `only ${tried} changes were tried`)
})

test('every sentence cut out leaves a break or a gap', () => {
  const all = green(approved[0])
  for (const { from, to } of all.slice(1, -1)) {
    const left = green(paper(BODY.slice(0, from) + BODY.slice(to))[0])
    assert.ok(left.some(({ green: is, broken }) => broken || !is), `nothing shows that this went: ${BODY.slice(from, to)}`)
  }
})

test('a macro changed in one of two documents takes the green only there', () => {
  const [long, short] = paper(BODY, { short: 'n^{-1/8}' }).map(green)
  assert.deepEqual(long.filter(sentence => !sentence.green), [])
  // The equation with the macro in it, and the words of the sentence it is in.
  assert.deepEqual(short.filter(sentence => !sentence.green).map(({ says }) => /\\rate/.test(says) || says), ['We write', true])
})
