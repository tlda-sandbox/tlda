// Math in most notes needs these. The rest go along where the note has such letters.
const ALWAYS = /^KaTeX_(?:Main-(?:Regular|Bold|Italic)|Math-Italic|Size[1-4]-Regular|AMS-Regular)$/
const SOMETIMES = [
  [/\bmathcal\b/, /^KaTeX_Caligraphic/], [/\b(?:mathfrak|textfrak)\b/, /^KaTeX_Fraktur/], [/\b(?:mathscr|textscr)\b/, /^KaTeX_Script/],
  [/\b(?:mathsf|textsf|mathsfit|textboldsf|textitsf)\b/, /^KaTeX_SansSerif/], [/\b(?:mathtt|texttt)\b/, /^KaTeX_Typewriter/],
  [/\bboldsymbol\b/, /^KaTeX_Math-BoldItalic/], [/\btextbf textit\b|\btextit textbf\b/, /^KaTeX_Main-BoldItalic/],
]

/** `parts` with `math(html)`: KaTeX's styles, and the fonts that page needs. */
export const withMath = parts => ({ ...parts, math: html => Object.entries(parts.fonts)
  .filter(([name]) => ALWAYS.test(name) || SOMETIMES.some(([letters, font]) => font.test(name) && letters.test(html)))
  .map(([, face]) => face).join('') + parts.css })
