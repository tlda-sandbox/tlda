'use strict'
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// One homework, changed in two places since they last agreed. The class server
// and the editor plugin both merge with this file, so a student gets the same
// result whichever of them finds the difference first.
//
// Nothing a student typed is dropped, and nobody is shown Git's conflict marks:
// an answer whose two versions do not fit together keeps both, under names.

const ANSWER = /^\s*:{3,}\s*\{[^}]*#(ans-[A-Za-z0-9_-]+)[^}]*\}/
const slot = id => `<!-- tlda-answer-slot ${id} -->`
const SLOT = /^<!-- tlda-answer-slot (ans-[A-Za-z0-9_-]+) -->$/
const PLACEHOLDER = /^\s*\*?\(?your answer here\)?\*?\s*$/i
const GENERATED_LABEL = /^\s*#\|\s*(?:label:\s*cell-[A-Za-z0-9-]+|autorun:\s*false)\s*$/

/** The document with each answer's body lifted out, leaving a line that says where it goes. */
function split(source) {
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  const outside = []
  const answers = new Map()
  const openers = new Map()
  for (let i = 0; i < lines.length; i++) {
    const id = ANSWER.exec(lines[i])?.[1]
    outside.push(lines[i])
    if (!id || answers.has(id)) continue
    const body = []
    let depth = 1, fence = null, j = i + 1
    for (; j < lines.length; j++) {
      const mark = /^\s*(`{3,}|~{3,})(.*)$/.exec(lines[j])
      if (fence) {
        if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null
      } else if (mark) fence = mark[1]
      else if (/^\s*:{3,}\s*$/.test(lines[j])) { if (--depth === 0) break }
      else if (/^\s*:{3,}\s*\S/.test(lines[j])) depth++
      body.push(lines[j])
    }
    // An unclosed box has no body to lift out: it is left in the text around it.
    if (j === lines.length) continue
    openers.set(id, lines[i])
    answers.set(id, body.join('\n'))
    outside.push(slot(id))
    i = j - 1
  }
  return { outside: outside.join('\n'), answers, openers }
}

/** Git's own line merge. `text` is null when the two do not fit together. */
function mergeLines(base, ours, theirs, options = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-merge-'))
  try {
    const files = [ours, base, theirs].map((text, index) => {
      const file = path.join(directory, String(index))
      fs.writeFileSync(file, `${text}\n`)
      return file
    })
    try {
      const text = execFileSync('git', ['merge-file', '-p', ...options, ...files],
        { cwd: directory, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      return text.replace(/\n$/, '')
    } catch (error) {
      // Its exit code is how many conflicts it found; anything else is a failure.
      if (error.status > 0 && error.status < 128) return null
      throw error
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

// What the website adds to a cell by itself, and blank space, are not a change
// the student made.
const typed = body => body.split('\n').filter(line => line.trim() && !PLACEHOLDER.test(line) && !GENERATED_LABEL.test(line))
  .map(line => line.trimEnd()).join('\n')

/** One version's cells get names of their own: Quarto refuses a page with one name twice. */
function renameCells(body, taken) {
  const fresh = name => {
    let n = 2
    while (taken.includes(`${name}-${n}`)) n++
    return `${name}-${n}`
  }
  return body
    .replace(/^(\s*#\|\s*label:\s*)([A-Za-z0-9_-]+)[ \t]*$/gm, (line, start, name) => (taken.includes(name) ? start + fresh(name) : line))
    .replace(/^(\s*`{3,}\{(?:r|webr)[ \t]+)([A-Za-z0-9_.-]+)(?=[ \t]*[,}])/gm, (line, start, name) => (taken.includes(name) ? start + fresh(name) : line))
}

// Without the blank lines around it. A space at the end stays: somebody may be about to type the next word.
const inner = body => body.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '')

function keepBoth(first, second) {
  return ['', '**This answer was changed in two places. Keep the version you want and delete the other.**', '',
    '**Version saved first:**', '', inner(renameCells(first, second)), '',
    '**Version saved second:**', '', inner(second)].join('\n')
}

/**
 * `larger` with the older text inside it brought up to date, or null when the
 * older text is not there whole, once. Somebody still typing in one version
 * while the other is added beside it changes only their own part.
 */
function updateInside(larger, older, newer) {
  const lines = larger.split('\n')
  const ends = lines.map(line => line.trimEnd())
  for (const [from, to] of [[older, newer], [renameCells(older, older), renameCells(newer, older)]]) {
    // Spaces at the end of a line are not compared: a save can differ by only those.
    const wanted = inner(from).split('\n').map(line => line.trimEnd())
    if (!wanted.some(Boolean)) return null
    const found = ends.flatMap((_, at) => (wanted.every((line, k) => ends[at + k] === line) ? [at] : []))
    if (found.length === 1) return lines.slice(0, found[0]).concat(inner(to).split('\n'), lines.slice(found[0] + wanted.length)).join('\n')
  }
  return null
}

// An answer's handwriting is one picture, made from the strokes, and its name
// changes with them. It is carried over beside the words: whichever version has
// the newer one, it is never something a person has to choose between.
const DRAWING = /!\[[^\]]*\]\((photos\/[\w-]+-drawing-(\w+)\.svg)\)(\{[^}]*\})?/g

function liftDrawing(body) {
  if (body === undefined) return { words: body }
  const [found] = body.matchAll(DRAWING)
  return found ? { words: body.replace(DRAWING, ''), path: found[1], size: found[3] || '' } : { words: body }
}

const newer = (was, mine, other) => (mine === was ? other : other === was ? mine : other ?? mine)

function mergeDrawing(body, versions, drawings) {
  const [b, m, o] = drawings
  // A page names its first stroke's picture before the class server has made it.
  const path = o.path && /-drawing-new\.svg$/.test(m.path || '') ? o.path : newer(b.path, m.path, o.path)
  if (!path) return body
  const reference = `![](${path})${newer(b.size, m.size, o.size) || ''}`
  const at = [o, m].findIndex(({ path: has, words }) => has && words === body)
  if (at >= 0) return versions[at].replace(DRAWING, () => reference)
  return `${body.replace(/(?:\n[ \t]*)+$/, '')}\n\n${reference}\n`
}

/**
 * Merge two versions of a homework that both started from `base`: `theirs` was
 * saved first, `ours` arrives now. `keptBoth` lists the answers that now hold
 * two versions.
 */
function mergeHomework({ base, ours, theirs }) {
  if (ours === theirs || theirs === base) return { document: ours, keptBoth: [] }
  if (ours === base) return { document: theirs, keptBoth: [] }
  const [was, mine, other] = [base, ours, theirs].map(split)
  const answers = new Map()
  const keptBoth = []
  for (const id of new Set([...mine.answers.keys(), ...other.answers.keys()])) {
    const whole = [was, mine, other].map(version => version.answers.get(id))
    const drawings = whole.map(liftDrawing)
    const [b, m, o] = drawings.map(({ words }) => words)
    if (m === undefined || o === undefined) answers.set(id, m ?? o)
    else if (typed(m) === typed(o)) answers.set(id, o)
    else if (b !== undefined && typed(m) === typed(b)) answers.set(id, o)
    else if (b !== undefined && typed(o) === typed(b)) answers.set(id, m)
    else {
      const merged = b === undefined ? null : updateInside(o, b, m) ?? updateInside(m, b, o) ?? mergeLines(b, m, o)
      if (merged === null) keptBoth.push(id)
      answers.set(id, merged ?? keepBoth(o, m))
    }
    if (drawings.some(({ path }) => path)) answers.set(id, mergeDrawing(answers.get(id), [whole[2], whole[1]], drawings))
  }
  const outside = mine.outside === other.outside || other.outside === was.outside ? mine.outside
    : mine.outside === was.outside ? other.outside
      : mergeLines(was.outside, mine.outside, other.outside, ['--union'])
  const placed = new Set()
  const lines = outside.split('\n').flatMap(line => {
    const id = SLOT.exec(line)?.[1]
    if (!id) return [line]
    if (placed.has(id)) return []
    placed.add(id)
    return [answers.get(id)]
  })
  // A box one side deleted while the other was writing in it.
  for (const [id, body] of answers) {
    if (placed.has(id) || typed(body) === typed(was.answers.get(id) ?? '')) continue
    lines.push('', mine.openers.get(id) ?? other.openers.get(id), body, ':::', '')
  }
  return { document: lines.join('\n'), keptBoth }
}

/** Whether two versions differ by nothing a person wrote. */
const sameWork = (one, other) => typed(one) === typed(other)

module.exports = { mergeHomework, sameWork }
