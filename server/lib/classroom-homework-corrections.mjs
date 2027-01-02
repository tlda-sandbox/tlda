// What was corrected in a homework after a student began it, part by part.
import crypto from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const hash = text => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)

/**
 * A homework's parts, each with a hash of its words: every exercise and answer
 * by its id, and the text outside them by the heading it is under, '#' at the top.
 */
export function homeworkParts(qmd) {
  const text = String(qmd).replace(/\r\n/g, '\n').replace(/^\s*---[ \t]*\n[\s\S]*?\n---[ \t]*\n/, '')
  const parts = new Map()
  const add = (key, line) => parts.set(key, `${parts.get(key) || ''}${line.trim()}\n`)
  const open = []
  let heading = '#', code = null
  for (const line of text.split('\n')) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (code) { if (fence?.startsWith(code) && line.trim() === fence) code = null }
    else if (fence) code = fence
    else if (/^\s*:{3,}\s*\S/.test(line)) open.push(/#((?:ans-)?exr-[\w-]+)/.exec(line)?.[1] || null)
    else if (!open.length) heading = /^#{1,6}\s+(.+?)\s*(?:\{[^}]*\})?\s*$/.exec(line)?.[1].replace(/^/, '#') || heading
    add(open.find(Boolean) || heading, line)
    if (!code && /^\s*:{3,}\s*$/.test(line)) open.pop()
  }
  return Object.fromEntries([...parts].map(([key, words]) => [key, words.replace(/\n{2,}/g, '\n').trim()]).filter(([, words]) => words).map(([key, words]) => [key, hash(words)]))
}

/**
 * What differs between the homework a student began and as it is posted now, and
 * is not in theirs already. Everybody is shown the posted question; the answer
 * box, with any starting code, is the student's own, so `box` says to look there.
 */
export function correctedParts({ began, posted, own = {} }) {
  const changed = Object.keys(posted).filter(key => posted[key] !== began[key] && posted[key] !== own[key])
  const exercises = [...new Set(changed.filter(key => key[0] !== '#').map(key => key.replace(/^ans-/, '')))]
  return { exercises: exercises.map(id => ({ id, box: changed.includes(`ans-${id}`) })), sections: changed.filter(key => key[0] === '#').map(key => key.slice(1)) }
}

/** When this version of a homework was first seen here, kept in `file`. */
export async function firstSeen(file, version) {
  const known = await readFile(file, 'utf8').then(JSON.parse).catch(() => null)
  if (known?.version === version) return known.at
  const at = new Date().toISOString()
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeFile(`${file}.new`, JSON.stringify({ version, at }), { mode: 0o600 })
  await rename(`${file}.new`, file)
  return at
}
