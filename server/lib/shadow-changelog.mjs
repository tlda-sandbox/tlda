import { defaultTexTarget } from '../../shared/document-roots.mjs'
import { execFile as execFileCb, spawn } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { promisify } from 'util'
import { outputDir, readProject } from './project-store.mjs'
import { getShadowRepoDir } from './shadow-repo.mjs'
import { basenameOf, projectTargets, pageOffsetFor } from '../../shared/root-lookup.mjs'

const execFileAsync = promisify(execFileCb)

/**
 * Yield `git log` stdout lines without buffering the whole patch text.
 *
 * The changelog parser consumes COMMIT/+++/@@ headers and ignores hunk
 * bodies, but execFile buffers the bodies to 50MB before parsing starts.
 * Streaming preserves the exact `split('\n')` line sequence with O(parsed
 * commits) memory. Success requires both stdout exhaustion and child exit 0;
 * any other end throws and the caller keeps all-or-nothing per-row state.
 */
async function* gitLogLines(repoDir, args, { timeoutMs = 30000, signal } = {}) {
  const child = spawn('git', args, { cwd: repoDir, signal })
  // setEncoding decodes UTF-8 across chunk boundaries; the carry/split below
  // is LF-only, so lone \r bytes stay line content exactly as in split('\n')
  // (readline would split them and could forge header lines from hunk bodies).
  child.stdout.setEncoding('utf8')
  let stderrTail = ''
  let spawnError = null
  let timedOut = false
  let timeout = null
  let killGrace = null
  let carry = ''
  // Error/close handling is registered before the first await so a spawn
  // failure or a fast exit cannot slip past listener attach. Stderr drains
  // concurrently; only a 4KB error-text tail is kept.
  child.on('error', error => { spawnError = error })
  child.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-4096) })
  const closed = new Promise(resolve => {
    child.once('close', code => resolve(code))
  })
  timeout = setTimeout(() => {
    timedOut = true
    child.kill('SIGTERM')
    killGrace = setTimeout(() => { child.kill('SIGKILL') }, 2000)
    killGrace.unref()
  }, timeoutMs)
  timeout.unref()
  try {
    for await (const chunk of child.stdout) {
      const parts = (carry + chunk).split('\n')
      carry = parts.pop()
      for (const line of parts) yield line
    }
    // Unconditional: preserves split()'s trailing '' element, which the
    // parser ignores like every other blank line.
    yield carry
    const code = await closed
    if (timedOut) {
      const error = new Error(`git log timed out after ${timeoutMs}ms`)
      error.code = 'ETIMEDOUT'
      error.killed = true
      throw error
    }
    if (signal?.aborted) {
      const aborted = new Error('Aborted')
      aborted.name = 'AbortError'
      throw aborted
    }
    if (spawnError) throw spawnError
    if (code !== 0) throw new Error(`git log exited ${code}${stderrTail ? `: ${stderrTail}` : ''}`)
  } finally {
    // Retain error handling through actual child close: a kill issued here
    // can surface a queued abort/error after listener removal.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
    if (timeout) clearTimeout(timeout)
    if (killGrace) clearTimeout(killGrace)
    child.removeAllListeners('error')
  }
}

/** How far from a line with a known page a change can be and still be on that page. */
const NEAR = 50

/**
 * Where the lines of every version are in the paper as it is now.
 *
 * The pages known are those of today's lines, and a line of an old version was
 * at another number. So the log is read from the newest change to the oldest,
 * and each change is undone here on the way: the files are given in that
 * order, each with its changes from the top down.
 *
 * `filePages` has a file by its last name only, as the lookup does.
 */
function placesNow(filePages) {
  /** For each path, the line now that each of its lines is or was beside; past the end, all moved alike. */
  const files = new Map()
  const mapped = new Map([...filePages].map(([name, pages]) => [name, { pages, lines: [...pages.keys()].sort((a, b) => a - b) }]))
  let file = null

  const lineNow = (now, line) => line < now.length ? now[line] : now[now.length - 1] + line - now.length + 1

  /** The known pages from one of today's lines to another, or the page of the nearest line that has one. */
  const pagesOf = ({ pages, lines }, first, last) => {
    let low = 0, high = lines.length
    while (low < high) { const middle = (low + high) >> 1; if (lines[middle] < first) low = middle + 1; else high = middle }
    const found = []
    for (let i = low; i < lines.length && lines[i] <= last; i++) found.push(pages.get(lines[i]))
    if (found.length) return found
    const near = [lines[low - 1], lines[low]].filter(line => line !== undefined)
      .map(line => ({ line, away: line < first ? first - line : line - last }))
      .sort((a, b) => a.away - b.away)[0]
    return near && near.away < NEAR ? [pages.get(near.line)] : []
  }

  return {
    startOfFile(from, to) {
      if (file?.to === to) return
      const known = files.get(to) ?? (mapped.has(basenameOf(to)) ? { of: mapped.get(basenameOf(to)), now: [0] } : null)
      file = { from, to, known, changes: [] }
    },
    change(hunk) {
      if (!file?.known) return []
      file.changes.push(hunk)
      const { of, now } = file.known
      // Where text was only taken out, it was between two lines.
      return pagesOf(of, lineNow(now, hunk.newStart), lineNow(now, hunk.newStart + Math.max(hunk.newCount, 1) - 1))
    },
    /** All of a file's changes are known: from here on, it is as it was before them. */
    endOfFile() {
      if (!file?.known) { file = null; return }
      const { from, to, known, changes } = file
      const { now } = known
      for (const { oldCount, newStart, newCount } of changes.reverse()) {
        // With no lines of its own, a change is after the line it names.
        const start = newCount ? newStart : newStart + 1
        while (now.length < start + newCount + 1) now.push(lineNow(now, now.length))
        const last = Math.max(newCount - 1, 0)
        const before = Array.from({ length: oldCount }, (_, i) => now[start + Math.min(i, last)])
        now.splice(start, newCount, ...before)
      }
      if (from !== null && from !== to) files.delete(to)
      files.set(from ?? to, known)
      file = null
    },
  }
}

/**
 * Read one project's space-time changelog: for each commit, the pages of the
 * paper as it is now where its changes were.
 *
 * A finite limit reads that many recent commits. A null limit reads the whole
 * history, which callers need when placing several projects on matching axes.
 */
export async function readShadowChangelog(name, { limit = 200, signal } = {}) {
  const project = await readProject(name)
  if (!project) {
    const error = new Error('Project not found')
    error.code = 'PROJECT_NOT_FOUND'
    throw error
  }

  const repoDir = getShadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) {
    return { commits: [], totalPages: 0 }
  }

  // Every target's lookup in recorded order, primary first; without recorded
  // targets, the one legacy primary read. Pages are global across roots, and
  // a file mapped by two roots keeps the first root's pages.
  const targets = projectTargets(project)
  const lookupPaths = targets
    ? targets.map(t => join(outputDir(name), `${t.texBase}-lookup.json`))
    : [join(outputDir(name), `${defaultTexTarget(project)?.texBase || 'main'}-lookup.json`)]
  const filePages = new Map()
  let totalPages = project.pages || 0

  lookupPaths.forEach((lookupPath, targetIndex) => {
    if (!existsSync(lookupPath)) return
    try {
      const lookup = JSON.parse(readFileSync(lookupPath, 'utf8'))
      const lines = lookup.lines || {}
      const mainFile = lookup.meta?.texFile || defaultTexTarget(project)?.mainFile || 'main.tex'
      const offset = targets && targets.length > 1 ? pageOffsetFor(targets, targetIndex) : 0
      const localPages = new Map()

      for (const [key, entry] of Object.entries(lines)) {
        if (!entry.page) continue
        const colonIdx = key.indexOf(':')
        const file = colonIdx >= 0 ? key.slice(0, colonIdx) : mainFile
        const lineNum = parseInt(colonIdx >= 0 ? key.slice(colonIdx + 1) : key, 10)
        if (Number.isNaN(lineNum)) continue
        if (!localPages.has(file)) localPages.set(file, new Map())
        localPages.get(file).set(lineNum, entry.page + offset)
        if (entry.page + offset > totalPages) totalPages = entry.page + offset
      }
      for (const [file, lineMap] of localPages) {
        if (!filePages.has(file)) filePages.set(file, lineMap)
      }
    } catch {
      // A missing or malformed lookup leaves the changelog unmapped, matching
      // the existing endpoint's fallback to commit timestamps without pages.
    }
  })

  // Only request patch hunks (`-U0`) when a line-to-page lookup table exists.
  // Projects without `*-lookup.json` (e.g. Quarto/Markdown) never map diff hunks
  // to pages (`filePages.size === 0`), and `-U0` forces Git to compute full text
  // diffs for every modified commit only to discard every hunk line.
  const args = ['-c', 'core.quotePath=false', 'log', '-M', '--format=COMMIT %H %at', ...(filePages.size > 0 ? ['-U0'] : []), '--diff-filter=MR']
  if (Number.isFinite(limit)) args.push('-n', String(limit))

  const places = placesNow(filePages)
  const commits = []
  let currentCommit = null
  let from = null
  // Lines of a hunk still to come: text, whatever it looks like.
  let text = 0

  for await (const line of gitLogLines(repoDir, args, { timeoutMs: 30000, signal })) {
    if (text > 0) {
      if (!line.startsWith('\\')) text--
    } else if (line.startsWith('COMMIT ')) {
      places.endOfFile()
      const parts = line.split(' ')
      currentCommit = {
        hash: parts[1],
        timestamp: parseInt(parts[2], 10) * 1000,
        changedPages: new Set(),
      }
      commits.push(currentCommit)
    } else if (line.startsWith('diff --git ')) {
      places.endOfFile()
      from = null
    } else if (line.startsWith('rename from ')) {
      from = line.slice(12)
    } else if (line.startsWith('rename to ')) {
      places.startOfFile(from, line.slice(10))
    } else if (line.startsWith('--- a/')) {
      // Git ends a name that has a space in it with a tab.
      from = line.slice(6).replace(/\t$/, '')
    } else if (line.startsWith('+++ b/')) {
      places.startOfFile(from, line.slice(6).replace(/\t$/, ''))
    } else if (line.startsWith('@@ ') && currentCommit) {
      const match = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
      if (!match) continue
      const [oldStart, oldCount, newStart, newCount] = [match[1], match[2] ?? 1, match[3], match[4] ?? 1].map(Number)
      text = oldCount + newCount
      for (const page of places.change({ oldStart, oldCount, newStart, newCount })) currentCommit.changedPages.add(page)
    }
  }

  return {
    commits: commits.map(commit => ({
      hash: commit.hash,
      timestamp: commit.timestamp,
      changedPages: [...commit.changedPages].sort((a, b) => a - b),
    })),
    totalPages,
  }
}

/**
 * Return index metadata only for projects with real edit history.
 * The synthetic `init` commit does not count; a single build is scratch.
 */
export async function readShadowIndexInfo(name, { signal } = {}) {
  const repoDir = getShadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return null

  // This wants two facts: how many real commits there are, and the oldest one.
  // It used to read the entire log -- `%H%x09%at%x09%s` for every commit -- and
  // throw all of it away except `length` and `[0]`. Reading a commit's subject
  // means reading the commit object, so the cost was one object read per commit,
  // per project, on every app load. Measured on the live volume 2026-08-18 there
  // are 758 shadow repos and the client asks for all of them:
  //
  //   balancing-act             951 commits   full log 986.8ms   rev-list 28.8ms
  //   dev-linked-remote-probe   905 commits   full log 1434.2ms  rev-list 26.0ms
  //
  // `rev-list` walks the same graph without reading commit contents, so the
  // count is 34-55x cheaper. Only the two oldest commits are then read, because
  // only they can be the answer: `init` is the synthetic root.
  //
  // One behaviour did change, and it is deliberate. The old form filtered
  // `init` across the whole log; this one can only see it in the oldest two, so
  // a repo carrying an `init`-messaged commit mid-history would now be counted
  // where it previously was not. That is not reasoning -- both implementations
  // were run over all 758 shadow repos on the live volume 2026-08-18 and agreed
  // on every one, so no such repo exists today. If one is ever created, this is
  // the line that predicted it.
  //
  // `git log --reverse -n 2` looks like it would do this and does not -- the
  // limit is applied before the reverse, so it returns the two NEWEST. That
  // silently wrong form is why the oldest pair comes off `rev-list` instead.
  const { stdout: revList } = await execFileAsync(
    'git',
    ['rev-list', 'HEAD'],
    { cwd: repoDir, timeout: 10000, maxBuffer: 10 * 1024 * 1024, signal },
  )
  const hashes = revList.trim().split('\n').filter(Boolean)
  if (hashes.length === 0) return null

  // rev-list is newest-first, so the tail is the oldest.
  const oldestPair = hashes.slice(-2).reverse()
  const { stdout: oldestLog } = await execFileAsync(
    'git',
    ['log', '--no-walk', '--format=%H%x09%at%x09%s', ...oldestPair],
    { cwd: repoDir, timeout: 10000, maxBuffer: 1024 * 1024, signal },
  )
  const oldestCommits = oldestLog
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [hash, unixTime, message] = line.split('\t')
      return { hash, timestamp: parseInt(unixTime, 10) * 1000, message }
    })
    .sort((a, b) => a.timestamp - b.timestamp)

  const initCount = oldestCommits.filter(commit => commit.message === 'init').length
  const versions = oldestCommits.filter(commit => commit.message !== 'init')
  const commitCount = hashes.length - initCount

  if (commitCount <= 1 || versions.length === 0) return null
  return {
    commitCount,
    oldest: {
      hash: versions[0].hash,
      timestamp: versions[0].timestamp,
    },
  }
}
