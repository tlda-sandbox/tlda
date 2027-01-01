/**
 * The save that first brought some words into a paper, for many passages at once.
 *
 * It says who saved them and when. That is not who wrote them: an agent saves
 * what a person dictated, and a person what an agent drafted. One save carries
 * one name for everything in it (shared/revision-actor-trailers.mjs).
 *
 * Words a save brought in touch something it changed, so only what is around
 * each of its changes is searched, and never the whole paper again.
 * daemon/passage-history.mjs answers for one passage by its exact text, which
 * re-wrapping changes; here spaces, line breaks and comments say nothing.
 *
 * It takes seconds on a long history, so it has a thread to itself: the
 * server's goes on answering, and so does the ribbon's (ribbon-worker.mjs).
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { parseActorTrailers } from '../../shared/revision-actor-trailers.mjs'
import { readBlobs } from './doc-history-index.mjs'

const git = promisify(execFile)
// Files are held this many saves at a time, so a long history is never all in memory.
const AT_ONCE = 20
// Passages are looked up by how they start. Less than this, "where" or "and", is in every paper from the first day.
const START = 6
/** A number for the three characters at `at`, to rule out nearly every place no passage starts. */
const three = (text, at) => (text.charCodeAt(at) * 961 + text.charCodeAt(at + 1) * 31 + text.charCodeAt(at + 2)) & 0xffff

/** What a text says, with nothing of how it is laid out. */
const flat = text => text.replace(/(?<!\\)((?:\\\\)*)%[^\n]*/g, '$1').replace(/[\s~]+/g, '')

/** Every save up to `tip` that changed a TeX file, parents first, with each file's id as it became and the lines that are new in it, `[first, count]`. */
async function savesOf(repoDir, tip) {
  const { stdout } = await git('git', ['-c', 'core.quotePath=true', 'log', '--full-history', '--reverse', '--date-order', '-m', '-p', '-U0', '--text', '--full-index', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv',
    '--format=%x01%H%x00%an%x00%aI%x00%B%x00', tip, '--', '*.tex'], { cwd: repoDir, timeout: 120_000, maxBuffer: 1024 * 1024 * 1024 })
  const saves = []
  for (const record of stdout.split(/^\u0001(?=[0-9a-f]{40}\0)/m).slice(1)) {
    const [commit, account, at, message] = record.split('\0', 4), files = []
    for (const [, id, first, count] of record.slice(commit.length + account.length + at.length + message.length + 4).matchAll(/^(?:index [0-9a-f]+\.\.([0-9a-f]+)|@@ -\S+ \+(\d+)(?:,(\d+))? @@)/gm)) {
      if (id) files.push({ id, changes: [] }); else files.at(-1).changes.push([Number(first), Number(count ?? 1)])
    }
    const { actor, unknown } = parseActorTrailers(message)
    saves.push({ files: files.filter(({ id }) => !/^0+$/.test(id)), save: { commit, at, account, actor, unknown, overleaf: /^Update on Overleaf\.?$/i.test(message.split('\n')[0]) } })
  }
  return saves
}

/**
 * For each of `passages`, TeX source of the paper at `tip`, the first save that
 * has it: `{ commit, at, account, actor, unknown, overleaf }`, or null when no
 * save does or it is too short to tell. `actor` is who was seen saving it, and `unknown`
 * why nobody was; a save from before that was recorded has neither.
 */
export function firstSaved(repoDir, tip, passages) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { firstSaved: [repoDir, tip, passages] }, resourceLimits: { maxOldGenerationSizeMb: 1024 } })
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error(`Looking for who saved what in ${repoDir} stopped before it had an answer, code ${code}`)))
  })
}

async function search(repoDir, tip, passages) {
  const says = passages.map(flat), found = new Map(), left = new Map(), starting = new Uint8Array(0x10000)
  let longest = 0
  for (const words of new Set(says)) {
    if (words.length < START) continue
    const start = words.slice(0, START)
    left.set(start, [...left.get(start) ?? [], words])
    starting[three(words, 0)] = 1
    longest = Math.max(longest, words.length)
  }
  const saves = await savesOf(repoDir, tip)
  // Nearly every line of a file is as it was in the save before.
  let lines = new Map(), kept = new Map()
  const flatLine = line => { const says = kept.get(line) ?? lines.get(line) ?? flat(line); lines.set(line, says); return says }
  for (let n = 0; n < saves.length && left.size; n += AT_ONCE) {
    const some = saves.slice(n, n + AT_ONCE)
    const blobs = await readBlobs(repoDir, some.flatMap(({ files }) => files.map(({ id }) => id)))
    kept = lines; lines = new Map()
    for (const { save, files } of some) for (const { id, changes } of files) {
      const text = (blobs.get(id)?.toString('utf8') ?? '').split('\n').map(flatLine)
      const starts = [0]
      for (const line of text) starts.push(starts.at(-1) + line.length)
      const all = text.join('')
      let searched = 0
      for (const [first, count] of changes) {
        // With no new lines, `first` is the one before what was taken out: what was apart now meets there.
        const from = Math.max(searched, starts[count ? first - 1 : first] - longest), to = starts[count ? first - 1 + count : first]
        for (let at = from; at <= to; at++) {
          if (!starting[three(all, at)]) continue
          const start = all.slice(at, at + START), waiting = left.get(start)
          if (!waiting) continue
          const still = waiting.filter(words => !all.startsWith(words, at))
          if (still.length === waiting.length) continue
          for (const words of waiting) if (!still.includes(words)) found.set(words, save)
          if (still.length) left.set(start, still); else left.delete(start)
        }
        searched = Math.max(searched, to)
      }
    }
  }
  return says.map(words => found.get(words) ?? null)
}

if (!isMainThread && workerData?.firstSaved) parentPort.postMessage(await search(...workerData.firstSaved))
