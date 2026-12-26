/** The start of a passage is enough to know it by, with room for words added to it. */
const START = 300
const wordsOf = (text: string) => text.slice(0, START).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/** How much of two passages is the same words in the same order, from 0 to 1. */
export function likeness(one: string, other: string): number {
  const [a, b] = [wordsOf(one), wordsOf(other)]
  if (!a.length || !b.length) return 0
  let above = new Array<number>(b.length + 1).fill(0)
  for (const word of a) {
    const row = [0]
    b.forEach((next, i) => { row.push(word === next ? above[i] + 1 : Math.max(above[i + 1], row[i])) })
    above = row
  }
  return 2 * above[b.length] / (a.length + b.length)
}

/**
 * Which passage a mark's words have become, when none holds them as they were:
 * the likest one, if at least half of it is the same, and of those the nearest.
 */
export function editedPassage<T extends { words: string; away: number }>(words: string, passages: T[]): T | null {
  let best: { passage: T; like: number } | null = null
  for (const passage of passages) {
    const like = likeness(words, passage.words)
    if (like >= 0.5 && (!best || like > best.like || (like === best.like && passage.away < best.passage.away))) best = { passage, like }
  }
  return best?.passage ?? null
}
