import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { parentPort } from 'node:worker_threads'
import { comparePrintedPages, pageWords } from './printed-words.mjs'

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

parentPort.on('message', async ({ id, historical, current }) => {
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
