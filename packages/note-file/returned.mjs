// What somebody changed in a note that went out, as changes to the note here.
// The one here has comments and links that stayed behind, and may have been
// worked on since; those are its own, and stay.
import { steps } from './changes.mjs'

// A link's brackets are apart from its words, which can change inside of them.
const words = text => text.match(/<!--[\s\S]*?-->|!?\[|\]\([^()\s]*(?:\([^()\s]*\)[^()\s]*)*\)|\]|\s+|(?:(?!!?\[|\]|<!--)\S)+/g) || []
/** Where `after` differs from `before`, as `{ start, end, items }` in places of `before`. */
function hunks(before, after) {
  const found = []
  let at = 0, open = null
  for (const [sign, item] of steps(before, after)) {
    if (sign === ' ') { at++; open = null; continue }
    if (!open) found.push(open = { start: at, end: at, items: [] })
    if (sign === '-') open.end = ++at
    else open.items.push(item)
  }
  return found
}

/** `here` with what changed between `start` and `back`. Where both changed the same words, those that came back. */
export function bringBack({ here, start, back }) {
  const began = words(start), theirs = hunks(began, words(back)), ours = hunks(began, words(here))
  const made = []
  let at = 0
  const all = [...theirs.map(hunk => ({ ...hunk, theirs: true })), ...ours].sort((a, b) => a.start - b.start || a.end - b.end || (a.theirs ? 1 : -1))
  for (const hunk of all) {
    const over = other => other !== hunk && other.start < hunk.end && hunk.start < other.end
    if (!hunk.theirs && theirs.some(over)) continue
    if (hunk.start < at) continue
    made.push(...began.slice(at, hunk.start), ...hunk.items)
    at = hunk.end
  }
  return [...made, ...began.slice(at)].join('')
}

/** Whether `a` and `b` both changed the same words of `start`, and so what came back stands over what is here. */
const clash = (start, a, b) => hunks(words(start), words(a)).some(one => hunks(words(start), words(b)).some(other =>
  (one.start < other.end && other.start < one.end) || (one.start === other.start && one.items.join('') !== other.items.join(''))))

const blocks = text => text.split(/(?<=\n)[ \t]*\n(?=\S|[ \t]+\S)/).map(block => block.trim()).filter(Boolean)
const apply = (list, changed, from, to) => {
  const made = []
  let at = from
  for (const { start, end, items } of changed.filter(hunk => hunk.start >= from && hunk.end <= to)) { made.push(...list.slice(at, start), ...items); at = end }
  return [...made, ...list.slice(at, to)]
}

/**
 * What a friend changed, for somebody to take or leave, passage by passage:
 * `before` as the note is `here`, `after` with the friend's change, and, where
 * it was changed here as well since it went out, `sent`, as it was then. `was`
 * is the note here at that time, `start` what went out of it, and `back` what
 * came back. A new paragraph comes with the one before it, and so does one whose
 * words are somewhere else in the note too, so each says where it belongs.
 */
export function returned({ here, was, start, back }) {
  const then = blocks(was), now = blocks(here)
  const theirs = hunks(then, blocks(bringBack({ here: was, start, back }))), ours = hunks(then, now)
  const made = []
  for (let n = 0; n < theirs.length; n++) {
    let { start: from, end: to } = theirs[n]
    // Everything either has changed that hangs together with it.
    for (let grown = true; grown;) {
      grown = false
      for (const hunk of [...theirs, ...ours]) if (hunk.start < to && from < hunk.end && (hunk.start < from || hunk.end > to)) { from = Math.min(from, hunk.start); to = Math.max(to, hunk.end); grown = true }
    }
    while (theirs[n + 1] && theirs[n + 1].end <= to && theirs[n + 1].start < to) n++
    const both = ours.some(hunk => hunk.start < to && from < hunk.end)
    const sent = then.slice(from, to), friend = apply(then, theirs, from, to), mine = apply(then, ours, from, to)
    const after = both && !clash(sent.join('\n\n'), mine.join('\n\n'), friend.join('\n\n'))
      ? [bringBack({ here: mine.join('\n\n'), start: sent.join('\n\n'), back: friend.join('\n\n') })] : friend
    let at = from + ours.filter(hunk => hunk.end <= from && !(hunk.start === from && from === to)).reduce((more, { start, end, items }) => more + items.length - (end - start), 0)
    let end = at + (both ? mine.length : to - from)
    const lead = [], trail = []
    while ((at === end || !after.length || here.split(now.slice(at, end).join('\n\n')).length !== 2) && (at > 0 || end < now.length) && !(lead.length + trail.length && !after.length && at !== end && here.split(now.slice(at, end).join('\n\n')).length === 2)) at > 0 ? lead.unshift(now[--at]) : trail.push(now[end++])
    const around = list => [...lead, ...list, ...trail].join('\n\n')
    made.push({ before: now.slice(at, end).join('\n\n'), after: around(after), ...(both ? { sent: around(sent) } : {}) })
  }
  return made.filter(({ before, after }) => before !== after)
}

const short = text => { const line = text.replace(/\s+/g, ' ').replace(/^[\s*_,.;:]+|[\s*_,;:]+$/g, ''); return line.length > 50 ? `${line.slice(0, 47).trim()}…` : line }
/** One line on what is different, for where there is no note here to hold it against. */
export function inWords(different) {
  const said = different.flatMap(line => {
    if (line.length === 1) return [`${line[0][0] === '+' ? 'added' : 'took out'} “${short(line[0][1])}”`]
    const found = []
    let gone = '', come = ''
    for (const [sign, word] of [...line, [' ', 'end']]) {
      if (sign === '-') gone += word
      else if (sign === '+') come += word
      else if (word.trim()) {
        if (gone.trim() && come.trim()) found.push(`“${short(gone)}” → “${short(come)}”`)
        else if (gone.trim() || come.trim()) found.push(`${come.trim() ? 'added' : 'took out'} “${short(come || gone)}”`)
        gone = come = ''
      }
    }
    return found
  })
  return said.length > 3 ? `${said.slice(0, 3).join('; ')}; and ${said.length - 3} more` : said.join('; ')
}
