'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')
const { mergeHomework } = require('../src/merge-answers.cjs')

const homework = (first, second, prose = 'Read this first.') => `---
title: Homework
---

${prose}

::: {#exr-one .callout-exercise}
Work it out.
:::

::: {#ans-exr-one .callout-answer}
${first}
:::

::: {#exr-two .callout-exercise}
Explain.
:::

::: {#ans-exr-two .callout-answer}
${second}
:::
`
const code = body => `\`\`\`{r}\n#| label: cell-abc\n${body}\n\`\`\``
const once = (text, part) => assert.equal(text.split(part).length, 2, `${part} appears ${text.split(part).length - 1} times in:\n${text}`)

test('different answers changed in two places are both kept, with nothing added', () => {
  const merged = mergeHomework({ base: homework('', ''), ours: homework('mine', ''), theirs: homework('', 'theirs') })
  assert.deepEqual(merged, { document: homework('mine', 'theirs'), keptBoth: [] })
})

test('the same answer with math and code changed in two places keeps both versions, whole', () => {
  const start = `The mean is $\\mu$.\n\n${code('mean(x)')}`
  const mine = `So $$\n\\hat\\mu = \\frac{1}{n}\\sum_i x_i\n$$\n\n${code('mean(x) # ::: not a box\nsd(x)')}`
  const other = `Thus $$\n\\mu = \\int x\\,dP\n$$\n\n${code('median(x)')}`
  const { document, keptBoth } = mergeHomework({ base: homework(start, ''), ours: homework(mine, ''), theirs: homework(other, '') })
  assert.deepEqual(keptBoth, ['ans-exr-one'])
  assert.doesNotMatch(document, /^(<{7}|={7}|>{7})/m)
  once(document, mine)
  once(document, other.replace('cell-abc', 'cell-abc-2'))
  assert.equal(new Set(document.match(/label: \S+/g)).size, 2, 'Quarto refuses two cells with one name')
  assert.equal(document.match(/^:::$/gm).length, 4)
})

test('typing on in one version after both were kept changes that version only', () => {
  const base = homework('first words', '')
  const both = mergeHomework({ base: homework('', ''), ours: base, theirs: homework(`other words\n\n${code('1')}`, '') }).document
  const { document, keptBoth } = mergeHomework({ base, ours: homework('first words and more', ''), theirs: both })
  assert.deepEqual(keptBoth, [])
  once(document, 'first words and more')
  once(document, 'other words')
  once(document, 'Version saved first')
})

test('a pause after a space, while both versions are kept, does not add a third', () => {
  const other = homework('other words', '')
  let base = homework('', ''), saved = other
  for (const typing of ['mine', 'mine ', 'mine goes', 'mine goes ', 'mine goes on']) {
    const ours = homework(typing, '')
    saved = mergeHomework({ base, ours, theirs: saved }).document
    base = ours
  }
  once(saved, 'mine goes on')
  once(saved, 'mine')
  once(saved, 'other words')
})

test('names the website gives cells, and blank lines, are not a change', () => {
  const handedOut = homework('```{r}\nx\n```', '')
  const merged = mergeHomework({ base: homework('```{r}\n#| label: cell-1\nx\n```\n', ''), ours: handedOut, theirs: homework(code('y'), '') })
  assert.deepEqual(merged, { document: homework(code('y'), ''), keptBoth: [] })
})

test('an answer whose box was deleted elsewhere is still there', () => {
  const without = homework('', '').replace(/::: \{#ans-exr-two[^]*?\n:::\n/, '')
  const { document } = mergeHomework({ base: homework('', ''), ours: without, theirs: homework('', 'still wanted') })
  once(document, '::: {#ans-exr-two .callout-answer}\nstill wanted\n:::')
})

test('text around the answers changed in two places keeps both', () => {
  const { document } = mergeHomework({ base: homework('', ''), ours: homework('', '', 'My note.'), theirs: homework('', 'a', 'Their note.') })
  once(document, 'My note.')
  once(document, 'Their note.')
})
