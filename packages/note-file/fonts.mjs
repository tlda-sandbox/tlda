// Math in most notes needs these. The rest go along where the note has such letters.
const ALWAYS = /^KaTeX_(?:Main-(?:Regular|Bold|Italic)|Math-Italic|Size[1-4]-Regular|AMS-Regular)$/
const SOMETIMES = [
  [/\bmathcal\b/, /^KaTeX_Caligraphic/], [/\b(?:mathfrak|textfrak)\b/, /^KaTeX_Fraktur/], [/\b(?:mathscr|textscr)\b/, /^KaTeX_Script/],
  [/\b(?:mathsf|textsf|mathsfit|textboldsf|textitsf)\b/, /^KaTeX_SansSerif/], [/\b(?:mathtt|texttt)\b/, /^KaTeX_Typewriter/],
  [/\bboldsymbol\b/, /^KaTeX_Math-BoldItalic/], [/\btextbf textit\b|\btextit textbf\b/, /^KaTeX_Main-BoldItalic/],
]

/** Which of `names`, KaTeX's fonts, a page needs. */
export const fontsFor = (html, names) => names.filter(name => ALWAYS.test(name) || SOMETIMES.some(([letters, font]) => font.test(name) && letters.test(html)))
/** Whether styles that are in a file already have them. */
export const hasFonts = (css, html, names) => fontsFor(html, names).every(name => css.startsWith('/*') && css.slice(0, css.indexOf('*/')).split(/[ *]/).includes(name))

/** `parts` with `math(html)`: KaTeX's styles, and the fonts that page needs. */
export const withMath = parts => ({ ...parts, math: html => {
  const names = fontsFor(html, Object.keys(parts.fonts))
  return `/*${names.join(' ')}*/${names.map(name => parts.fonts[name]).join('')}${parts.css}`
} })
