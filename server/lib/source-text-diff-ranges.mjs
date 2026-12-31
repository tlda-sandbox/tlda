import { diff } from '@codemirror/merge'

const LINES = /[^\n]*\n|[^\n]+$/g
const WORDS = /[\p{L}\p{N}]+|\s+|[^\p{L}\p{N}\s]/gu
// Matching two spans takes time in the product of their lengths.
const LETTERS = 4_000_000

// Past this many changes, ones with only a few equal letters between them are
// one: those letters are chance, and each change is a cost to the room and to
// every editor that has the file open.
const MANY = 1000
const FEW_LETTERS = 8

function joined(changes) {
  if (changes.length <= MANY) return changes
  const out = []
  for (const change of changes) {
    const last = out.at(-1)
    if (last && change.fromA - last.toA < FEW_LETTERS) Object.assign(last, { toA: change.toA, toB: change.toB })
    else out.push({ ...change })
  }
  return out
}

/**
 * `before` against `after` piece by piece, as offsets into them. Null when that
 * costs more than `afford` allows, or when there are too many different pieces
 * to give each a character.
 */
function byPiece(before, after, pieces, afford = () => true) {
  const tokens = new Map()
  let nextToken = 1
  function encode(text) {
    let encoded = '', offset = 0
    const offsets = [0]
    for (const piece of text.match(pieces) || []) {
      if (!tokens.has(piece)) {
        if (nextToken === 0xd800) nextToken = 0xe000
        tokens.set(piece, String.fromCharCode(nextToken++))
      }
      encoded += tokens.get(piece)
      offsets.push(offset += piece.length)
    }
    return { encoded, offsets }
  }
  const a = encode(before), b = encode(after)
  if (nextToken > 0x10000 || !afford(a.encoded.length * b.encoded.length)) return null
  return diff(a.encoded, b.encoded).map(range => ({
    fromA: a.offsets[range.fromA], toA: a.offsets[range.toA],
    fromB: b.offsets[range.fromB], toB: b.offsets[range.toB],
  }))
}

/**
 * Preserve equal lines, then equal words in what changed, then equal letters in
 * the words that did.
 *
 * Equal pieces give the same diff as the letters would, in smaller independent
 * spans, without deleting and recreating the Yjs items in the unchanged pieces,
 * which would discard a disconnected editor's deletion of them.
 *
 * `budget` is for a caller that nothing else can run beside. On December 31,
 * 2026, a room's text from two weeks before met a paper much rewritten since,
 * compared letter by letter, and the server answered nobody for eleven minutes.
 * Equal lines are always kept. Once matching inside the changed ones has cost
 * the budget, the rest of them are replaced whole.
 */
export function sourceTextDiffRanges(before, after, { budget = Infinity } = {}) {
  let left = budget
  const afford = cost => cost <= left && ((left -= cost), true)
  const within = (ranges, compare) => ranges.flatMap(range => (
    compare(before.slice(range.fromA, range.toA), after.slice(range.fromB, range.toB))
      ?? [{ fromA: 0, toA: range.toA - range.fromA, fromB: 0, toB: range.toB - range.fromB }]
  ).map(change => ({
    fromA: range.fromA + change.fromA, toA: range.fromA + change.toA,
    fromB: range.fromB + change.fromB, toB: range.fromB + change.toB,
  })))
  const whole = [{ fromA: 0, toA: before.length, fromB: 0, toB: after.length }]
  const lines = within(whole, (a, b) => byPiece(a, b, LINES))
  const words = within(lines, (a, b) => byPiece(a, b, WORDS, afford))
  return joined(within(words, (a, b) => a.length * b.length <= LETTERS && afford(a.length * b.length) ? diff(a, b) : null))
}
