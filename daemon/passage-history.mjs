import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { promisify } from 'node:util'
import { splitUnits } from '../shared/paper-rater.mjs'
import { parseActorTrailers } from '../shared/revision-actor-trailers.mjs'

const run = promisify(execFile)
const digest = text => createHash('sha256').update(text).digest('hex')

// A label on a statement also locates its immediately following, untitled
// proof. Compare the original lines, including comments, never the rater's
// normalized text. A hover in either passage returns the same two records.
function passagesAt(source, file, line, tiedLines) {
  const units = splitUnits(source, { file }).filter(unit => !unit.parent)
  const lines = source.split('\n')
  const i = units.findIndex(u => u.startLine <= line && line <= u.endLine)
  if (tiedLines.some(n => n !== line && !(i >= 0 && units[i].startLine <= n && n <= units[i].endLine))) {
    throw new Error(`Ambiguous position across passages in ${file} on lines ${[line, ...tiedLines].join(', ')}`)
  }
  const pair = j => units[j]?.type === 'statement' && units[j + 1]?.type === 'proof' &&
    !units[j + 1].title && lines.slice(units[j].endLine, units[j + 1].startLine - 1).every(s => !s.trim())
  const selected = i < 0 ? [{ type: 'line', startLine: line, endLine: line }]
    : pair(i) ? units.slice(i, i + 2) : pair(i - 1) ? units.slice(i - 1, i + 1) : [units[i]]
  return selected.map(({ type, startLine, endLine }) => ({
    type, startLine, endLine, text: lines.slice(startLine - 1, endLine).join('\n'),
  }))
}

// Git's pickaxe selects changes in the count of a literal string, including
// removals. Inspect the resulting blobs before reporting any match. Search
// the two histories separately: a saved tag is evidence, not a parent.
async function matchingRevisions(git, file, text, refs) {
  const log = await git('log', '--full-history', '-m', '--no-renames', '--no-textconv', '--no-ext-diff',
    '--topo-order', '-n', '13', '-z', '--format=%H%x00%an%x00%aI%x00%B',
    '-S' + text, ...refs, '--', file)
  const fields = log.split('\0')
  const matches = new Map()
  if (fields.length > 12 * 4 + 1) return null
  for (let i = 0; i + 3 < fields.length; i += 4) {
    const [commit, account, date, message] = fields.slice(i, i + 4)
    if (matches.has(commit)) continue
    const blob = await git('ls-tree', '--format=%(objectname)', commit, '--', file)
    if (!blob) continue
    const candidate = await git('cat-file', 'blob', blob.trim())
    const at = candidate.indexOf(text)
    if (at < 0) continue
    if (at !== candidate.lastIndexOf(text)) return null
    const { actor, unknown } = parseActorTrailers(message)
    matches.set(commit, {
      commit, account, date, actor, unknown,
      overleaf: /^Update on Overleaf\.?$/i.test(message.split('\n')[0]),
      startLine: candidate.slice(0, at).split('\n').length,
    })
  }
  return [...matches.values()]
}

export async function readPassageHistory(sourceDir, { revision, adoptedRevision, file, fileHash, line, tiedLines = [] }) {
  const adopted = revision === null && /^[0-9a-f]{40}$/.test(adoptedRevision)
  if ((!adopted && !/^[0-9a-f]{40}$/.test(revision)) || !Number.isSafeInteger(line) || line < 1 ||
      typeof file !== 'string' || !file.endsWith('.tex') || /[\0\r\n\\:]/.test(file) ||
      file.split('/').some(p => !p || p === '..' || p === '.')) throw new Error('Invalid passage address')
  async function git(command, ...args) {
    try {
      const { stdout } = await run('git', ['--literal-pathspecs', command, ...args],
        { cwd: sourceDir, timeout: 6000, maxBuffer: 8 * 1024 * 1024 })
      return stdout
    } catch (error) {
      // execFile's message includes the complete search text.
      throw new Error(`Git ${command} failed for ${file} at ${revision} (${error.signal || error.code})`)
    }
  }
  // A source-room write originates on the server. The checkout names the
  // accepted revision on its adoption commit, in the opposite direction.
  if (adopted) {
    revision = (await git('rev-parse', '--verify', 'HEAD^{commit}')).trim()
    const accepted = (await git('show', '-s', '--format=%(trailers:key=Tlda-Adopted-Revision,valueonly)', revision)).trim()
    if (accepted !== adoptedRevision) throw new Error(`Checkout ${revision} does not record adoption of ${adoptedRevision}`)
  }
  const source = await git('cat-file', 'blob', `${revision}:${file}`)
  if (digest(source) !== fileHash) throw new Error(`Checkout ${revision} and rendered ${file} differ`)
  if (line > source.split('\n').length) throw new Error(`Line ${line} is outside ${file} at ${revision}`)
  const passages = []
  for (const { text, ...range } of passagesAt(source, file, line, tiedLines)) {
    const bytes = Buffer.byteLength(text)
    const passage = { ...range, bytes, sha256: digest(text) }
    if (!text.trim() || text.includes('\0') || bytes > 32768) {
      passage.unavailable = 'No bounded source passage at this line'
    } else if (source.indexOf(text) !== source.lastIndexOf(text)) {
      passage.unavailable = 'Text occurs more than once in this file'
    } else {
      const checkout = await matchingRevisions(git, file, text, [revision])
      const preserved = await matchingRevisions(git, file, text, ['--tags', '--not', revision])
      if (!checkout || !preserved) passage.unavailable = 'Repeated text or too many conflicting history matches'
      else Object.assign(passage, { checkout, preserved })
    }
    passages.push(passage)
  }
  if (adopted) {
    const root = await realpath(sourceDir)
    const path = await realpath(join(root, file))
    if (!path.startsWith(root + sep) || digest(await readFile(path)) !== fileHash ||
        (await git('rev-parse', '--verify', 'HEAD^{commit}')).trim() !== revision) {
      throw new Error(`Bound checkout does not match ${file} at adoption ${revision}`)
    }
  }
  return { revision, ...(adopted && { adoptedRevision }), file, fileHash, line, passages }
}
