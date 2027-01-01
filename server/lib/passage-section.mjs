/**
 * The rest of the section a passage is in, for reading a proposed change where
 * it would go. The passage is given as it was shown to somebody, in readable
 * text (shared/compare-text.mjs), and is found by its characters, so what comes
 * back starts and ends exactly where the shown text does.
 */
import { readable } from '../../shared/compare-text.mjs'

const isTex = file => /\.(tex|ltx)$/i.test(file)
// Where a section starts, whichever kind it is.
const HEADING = { tex: /^[ \t]*\\(?:chapter|section|subsection)\*?\s*[[{]/gm, markdown: /^#{1,3}\s/gm }

function sections(text, file) {
  const at = [...text.matchAll(HEADING[isTex(file) ? 'tex' : 'markdown'])].map(match => match.index)
  const starts = [0, ...at.filter(Boolean), text.length]
  return starts.slice(0, -1).map((start, i) => ({ line: text.slice(0, start).split('\n').length, source: text.slice(start, starts[i + 1]) }))
}

/** The characters that are compared, with where each is: not spaces, nor the stars that mark type or a change. */
function letters(text) {
  const kept = [], at = []
  for (let i = 0; i < text.length; i++) if (!/[\s*]/.test(text[i])) { kept.push(text[i]); at.push(i) }
  return { text: kept.join(''), at }
}

// What a reader of words can't use, and TeX that would show as itself.
const tidy = text => text
  .replace(/\\begin\{(figure|table|wrapfigure|algorithm|tikzpicture|tabular)(\*?)\}[\s\S]*?\\end\{\1\2\}/g, ' ')
  .replace(/\\footnote\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/g, '')
  .replace(/\\(?:begin|end)\{(?:itemize|enumerate|description|center|quote|abstract|document)\}(?:\[[^\]]*\])?/g, '\n\n')
  .replace(/\\item\b\s*(?:\[([^\]]*)\])?\s*/g, (_, label) => `\n\n- ${label ? `${label} ` : ''}`)
  .replace(/\\(?:centering|appendix|maketitle|tableofcontents|input\{[^{}]*\}|include\{[^{}]*\})\s*/g, '')

/**
 * `{ before, after }`, the readable text on either side of the first of `shown`
 * found in one of `texts`, or null. When it is printed in several places, the
 * one nearest `line`.
 */
export function sectionAround(texts, shown, { file, line = 1, names, revisions }) {
  const wanted = shown.map(text => letters(text).text).filter(Boolean)
  for (const [index, text] of texts.entries()) {
    if (typeof text !== 'string') continue
    const read = sections(text, file).map(section => { const words = readable(section.source, file, names); return { ...section, words, ...letters(words) } })
      .sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line))
    for (const passage of wanted) for (const { words, text: all, at, line: heading } of read) {
      const from = all.indexOf(passage)
      if (from < 0 || all.indexOf(passage, from + 1) >= 0) continue
      const before = words.slice(0, at[from]), after = words.slice(at[from + passage.length - 1] + 1)
      // A star of its own is left behind where the passage starts or ends inside italics.
      const whole = side => ((side.match(/\*/g) ?? []).length % 2 ? side.replace(/^\*|\*$/, '') : side)
      const sides = { before: tidy(whole(before)).trimStart(), after: tidy(whole(after)).trimEnd() }
      if (!revisions) return sides
      // In a batch, the space between two changes belongs to both arrows.
      // Locate it in the readable section, including any leading heading.
      return { ...sides, revision: revisions[index], heading, end: tidy(words).trimStart().length - tidy(after).length }
    }
  }
  return null
}
