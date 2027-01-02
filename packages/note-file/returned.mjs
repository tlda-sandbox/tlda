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

const blocks = text => text.split(/(?<=\n)[ \t]*\n(?=\S|[ \t]+\S)/).map(block => block.trim()).filter(Boolean)
/**
 * The passages of `here` that `next` changes: `{ before, after }`. A new
 * paragraph comes with the one before it, and one that was taken out with its
 * neighbor, so each says where it belongs.
 */
export function passages(here, next) {
  const now = blocks(here), made = []
  for (const { start, end, items } of hunks(now, blocks(next))) {
    const pairs = end - start === items.length
    if (pairs) { items.forEach((after, n) => made.push({ before: now[start + n], after })); continue }
    const beside = start > 0 ? start - 1 : null
    if (beside !== null) made.push({ before: now.slice(beside, end).join('\n\n'), after: [now[beside], ...items].join('\n\n') })
    else if (end < now.length) made.push({ before: now.slice(0, end + 1).join('\n\n'), after: [...items, now[end]].join('\n\n') })
    else made.push({ before: now.join('\n\n'), after: items.join('\n\n') })
  }
  return made
}
