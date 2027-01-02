// What somebody changed in a note that went out, as changes to the note here.
// The one here has comments and links that stayed behind, and may have been
// worked on since; those are its own, and stay.
import { findPassage } from '../../shared/compare-text.mjs'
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

/** How much of two paragraphs is the same words. */
function alike(a, b) {
  const [these, those] = [a, b].map(text => new Set(text.split(/\s+/)))
  return [...these].filter(word => those.has(word)).length / Math.max(these.size, those.size)
}

/** The paragraphs of a text, and where each is in it. */
function placed(text) {
  const found = []
  let at = 0
  for (const block of text.split(/(?<=\n)[ \t]*\n(?=\S|[ \t]+\S)/)) {
    const start = text.indexOf(block, at), trimmed = block.trim()
    at = start + block.length
    if (trimmed) found.push({ text: trimmed, start: start + block.indexOf(trimmed), end: start + block.indexOf(trimmed) + trimmed.length })
  }
  return found
}
const blocks = text => placed(text).map(({ text }) => text)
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
 * came back.
 *
 * A passage is in the note once, by the same reading of it that Edits has, and
 * in no other one: two changes that need the same paragraph to say where they
 * are, or that are in one of `spans`, the passages in Edits already, are one.
 * So taking all of them makes the text that came back.
 */
export function returned({ here, was, start, back, spans = [], file = 'note.md' }) {
  const then = blocks(was), now = placed(here)
  const theirs = hunks(then, blocks(bringBack({ here: was, start, back }))), ours = hunks(then, now.map(({ text }) => text))
  const regions = []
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
    const merged = both && !clash(sent.join('\n\n'), mine.join('\n\n'), friend.join('\n\n'))
    const after = merged ? [bringBack({ here: mine.join('\n\n'), start: sent.join('\n\n'), back: friend.join('\n\n') })] : [...friend]
    // A paragraph that was only put in here stays, after the one it was put after.
    if (both && !merged) for (const hunk of ours.filter(({ start, end }) => start === end && start > from && start < to)) {
      const beside = friend.reduce((best, block, at) => { const same = alike(then[hunk.start - 1], block); return same > best.same ? { at, same } : best }, { at: friend.length - 1, same: 0 }).at
      after.splice(after.indexOf(friend[beside]) + 1, 0, ...hunk.items)
    }
    const at = from + ours.filter(hunk => hunk.end <= from && !(hunk.start === from && from === to)).reduce((more, { start, end, items }) => more + items.length - (end - start), 0)
    regions.push({ at, end: at + (both ? mine.length : to - from), after: after.filter(Boolean), sent: both ? sent : null })
  }

  const range = (at, end) => [now[at].start, now[end - 1].end]
  const inEdits = spans.map(([start, end]) => [now.findIndex(block => block.end > start), now.findLastIndex(block => block.start < end) + 1]).filter(([at, end]) => at >= 0 && end > at)
  /** What a group will be once it is taken, with the paragraph before it and after it. */
  const around = ({ at, end, regions }) => {
    const words = (from, to) => now.slice(Math.max(0, from), to).map(({ text }) => text)
    let last = at - 1
    const made = regions.flatMap(region => { const before = words(last, region.at); last = region.end; return [...before, ...region.after] })
    return [...made, ...words(last, end + 1)].join('\n\n')
  }
  let groups = regions.map(region => ({ at: region.at, end: region.end, regions: [region] }))
  for (let settled = false; !settled;) {
    settled = true
    for (const group of groups) {
      const wide = [group.at, group.end].join()
      for (const [at, end] of inEdits) if (at < Math.max(group.end, group.at + 1) && group.at < end && group.at !== group.end) { group.at = Math.min(group.at, at); group.end = Math.max(group.end, end) }
      const gone = () => group.regions.every(region => !region.after.length) && group.regions.reduce((sum, { at, end }) => sum + end - at, 0) === group.end - group.at
      // Nor may it be in what another change puts in: once that is taken, it would be there twice.
      const again = () => { const words = here.slice(...range(group.at, group.end)); return findPassage(here, words, file).error || groups.some(other => other !== group && findPassage(around(other), words, file).error !== 'missing') }
      while ((group.at === group.end || gone() || again()) && (group.at > 0 || group.end < now.length)) group.at > 0 ? group.at-- : group.end++
      if ([group.at, group.end].join() !== wide) settled = false
    }
    const joined = []
    for (const group of groups) {
      const last = joined.at(-1)
      if (last && group.at < last.end) { last.end = Math.max(last.end, group.end); last.at = Math.min(last.at, group.at); last.regions.push(...group.regions); settled = false }
      else joined.push(group)
    }
    groups = joined
  }

  return groups.map(({ at, end, regions }) => {
    // What isn't changed is as it stands, with the lines that are between it.
    const written = other => {
      let text = '', last = null
      const add = (words, from = null) => { text += (text && (last !== null && from === last + 1 ? here.slice(now[last].end, now[from].start) : '\n\n')) + words }
      for (let n = at; n <= end; n++) {
        for (const region of regions.filter(region => region.at === n && !region.written)) {
          for (const words of other(region)) { add(words); last = null }
          region.written = true
          if (region.end > n) n = region.end
        }
        if (n < end && !regions.some(region => region.at === n && !region.written)) { add(now[n].text, n); last = n } else if (n < end) n--
      }
      for (const region of regions) delete region.written
      return text
    }
    return { before: here.slice(...range(at, end)), after: written(({ after }) => after), ...(regions.some(({ sent }) => sent) ? { sent: written(({ sent, at, end }) => sent || now.slice(at, end).map(({ text }) => text)) } : {}) }
  }).filter(({ before, after }) => before !== after)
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
