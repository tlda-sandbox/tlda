import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parentPort } from 'node:worker_threads'
import { comparePrintedPages, levelPlaces, pageWords } from './printed-words.mjs'
import { locatePassages, lookupHasFile } from './passage-boxes.mjs'

// Reading a page takes about a tenth of a second, and most pages of a paper
// are the same from one build to the next.
const read = new Map()
const KEPT = 600

async function page(path, number) {
  const bytes = await readFile(path)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  let result = read.get(sha256)
  read.delete(sha256)
  if (!result) {
    try { result = pageWords(bytes.toString('utf8')) } catch (error) { result = { error: error.message } }
  }
  read.set(sha256, result)
  if (read.size > KEPT) read.delete(read.keys().next().value)
  return { ...result, number, sha256 }
}

/** A line table, or null when the build left none or it can't be read. */
async function lookupAt(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch { return null }
}

/**
 * Passages located on the current pages. Each target is one document with its
 * page files and line table; a slot naming no target goes to the first whose
 * line table has its file.
 */
async function locate({ targets, slots }) {
  const read = await Promise.all(targets.map(async target => ({ ...target, lookup: await lookupAt(target.lookupPath) })))
  const located = {}
  for (const target of read) {
    const mine = slots.filter(slot => slot.target ? slot.target === target.texBase
      : (read.find(each => lookupHasFile(each.lookup, slot.file)) ?? read[0]) === target)
    if (!mine.length) continue
    const pages = []
    for (const [i, path] of target.pages.entries()) pages.push(await page(path, i + 1))
    for (const [slotId, result] of Object.entries(locatePassages(pages, mine, target.lookup))) located[slotId] = result.error ? result : { ...result, target: target.texBase }
  }
  for (const slot of slots) located[slot.slot_id] ??= { error: slot.target ? `This project has no document ${slot.target}.` : 'This project has no built document.' }
  return located
}

parentPort.on('message', async ({ id, historical, current, passages, level }) => {
  if (level) {
    try {
      const sheets = side => Promise.all(side.map(({ path, number }) => page(path, number)))
      parentPort.postMessage({ id, result: levelPlaces(await sheets(level.historical), await sheets(level.current), level.at, level.reach) })
    } catch (error) { parentPort.postMessage({ id, error: error.message }) }
    return
  }
  if (passages) {
    try { parentPort.postMessage({ id, result: await locate(passages) }) } catch (error) { parentPort.postMessage({ id, error: error.message }) }
    return
  }
  try {
    const sides = {}
    for (const [side, paths] of Object.entries({ historical, current })) {
      sides[side] = []
      for (const [i, path] of paths.entries()) sides[side].push(await page(path, i + 1))
    }
    const result = comparePrintedPages(sides.historical, sides.current)
    for (const side of ['historical', 'current']) result[side].pages = sides[side].map(({ sha256 }) => sha256)
    parentPort.postMessage({ id, result })
  } catch (error) {
    parentPort.postMessage({ id, error: error.message })
  }
})
