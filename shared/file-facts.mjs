// Run a function that only asks which files exist, without blocking on any.
//
// `decide(files)` gets `files.exists(path)` and `files.isFile(path)` and must
// have no effects: it runs again each time an answer was missing, after all
// the missing ones have been read together. The result is that of the last run,
// which had every answer.
import fs from 'node:fs'

// The same questions answered at once, for a caller that may block.
export const FILES_NOW = {
  exists: path => fs.existsSync(path),
  isFile: path => { try { return fs.statSync(path).isFile() } catch { return false } },
}

export async function withFileFacts(decide) {
  const facts = new Map()
  for (;;) {
    const unknown = new Set()
    const fact = path => {
      if (!facts.has(path)) unknown.add(path)
      return facts.get(path)
    }
    const result = decide({ exists: path => Boolean(fact(path)), isFile: path => fact(path) === 'file' })
    if (!unknown.size) return result
    await Promise.all([...unknown].map(async path => {
      facts.set(path, await fs.promises.stat(path).then(stat => stat.isFile() ? 'file' : 'other', () => null))
    }))
  }
}

export const fileExists = path => fs.promises.stat(path).then(() => true, () => false)
