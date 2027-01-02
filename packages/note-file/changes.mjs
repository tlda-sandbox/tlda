// What is different between two texts, for a person to read.
const FRONT = /^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/

/**
 * A text that came back from a chat or an editor, as the note it is: without
 * the fence a chat puts around it, and with the front matter it lost.
 */
export function cameBack(text, now) {
  let note = text.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '')
  const fenced = /^\s*(`{3,}|~{3,})(?:markdown|md)?[ \t]*\n([\s\S]*?)\n\1[ \t]*\s*$/i.exec(note)
  if (fenced && !fenced[2].split('\n').includes(fenced[1])) note = fenced[2]
  note = note.replace(/^\s*\n/, '')
  const front = FRONT.exec(now)?.[0]
  if (front && !FRONT.test(note)) note = `${front}\n${note}`
  return `${note.trimEnd()}\n`
}

/** The steps from one list to another: `[sign, item]`, the sign being ' ', '-' or '+'. */
export function steps(before, after) {
  let from = 0, beforeEnd = before.length, afterEnd = after.length
  while (from < beforeEnd && from < afterEnd && before[from] === after[from]) from++
  while (beforeEnd > from && afterEnd > from && before[beforeEnd - 1] === after[afterEnd - 1]) { beforeEnd--; afterEnd-- }
  const a = before.slice(from, beforeEnd), b = after.slice(from, afterEnd)
  const middle = []
  // A whole other text is that, and not worth finding the few lines they share.
  if (a.length * b.length > 4e6) middle.push(...a.map(item => ['-', item]), ...b.map(item => ['+', item]))
  else {
    const width = b.length + 1, same = new Uint32Array((a.length + 1) * width)
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) same[i * width + j] = a[i] === b[j] ? same[(i + 1) * width + j + 1] + 1 : Math.max(same[(i + 1) * width + j], same[i * width + j + 1])
    for (let i = 0, j = 0; i < a.length || j < b.length;) {
      if (i < a.length && j < b.length && a[i] === b[j]) { middle.push([' ', a[i]]); i++; j++ }
      else if (j >= b.length || (i < a.length && same[(i + 1) * width + j] >= same[i * width + j + 1])) middle.push(['-', a[i++]])
      else middle.push(['+', b[j++]])
    }
  }
  return [...before.slice(0, from).map(item => [' ', item]), ...middle, ...before.slice(beforeEnd).map(item => [' ', item])]
}

/**
 * The lines that differ, as lists of `[sign, words]`: a changed line once, with
 * the words that went and the words that came in it.
 */
export function changes(before, after) {
  const lines = steps(before.replace(/\r\n?/g, '\n').split('\n'), after.replace(/\r\n?/g, '\n').split('\n'))
  const shown = []
  for (let at = 0; at < lines.length;) {
    if (lines[at][0] === ' ') { at++; continue }
    const gone = [], come = []
    for (; at < lines.length && lines[at][0] !== ' '; at++) (lines[at][0] === '-' ? gone : come).push(lines[at][1])
    while (gone.length && come.length) {
      const words = steps(gone[0].split(/(\s+)/), come[0].split(/(\s+)/))
      // Two lines with little in common are one that went and one that came.
      if (words.filter(([sign, word]) => sign === ' ' && word.trim()).length * 3 < Math.max(gone[0].split(/\s+/).length, come[0].split(/\s+/).length)) break
      gone.shift(); come.shift(); shown.push(words)
    }
    shown.push(...gone.filter(line => line.trim()).map(line => [['-', line]]), ...come.filter(line => line.trim()).map(line => [['+', line]]))
  }
  return shown
}
