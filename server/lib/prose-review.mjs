import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { CONFIG_DIR } from '../../shared/config.mjs'
import { parseActorTrailers } from '../../shared/revision-actor-trailers.mjs'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { parseGuardedSourcePinTrailer } from '../../shared/guarded-source-pin-trailers.mjs'
import { parseRestoredProseTrailer } from '../../shared/restored-prose-trailer.mjs'
import { projectRevisionStatus } from './project-revision-status.mjs'

// A source-only save leaves the last paper on screen. Only reuse its layout
// if every intervening save skipped rendering and this exact file is unchanged.
export async function reviewMatchesBuild({ git, lifecycles, stamp, file, revision, bytes }) {
  const head = projectRevisionStatus(lifecycles)
  if (head.sourceRevision !== revision || !Number.isSafeInteger(stamp) || stamp < 1) return false
  if (head.acceptSeq === stamp) return true
  if (head.status !== 'not_required' || !Number.isSafeInteger(head.acceptSeq) || head.acceptSeq < stamp) return false
  const built = lifecycles.find(row => row.acceptSeq === stamp)
  if (built?.build?.state !== 'built' || built.build.result?.ok === false || !built.sourceRevision) return false
  if (lifecycles.some(row => row.acceptSeq > stamp && row.build?.state !== 'not_required')) return false
  const files = await git.readRevisionFiles(built.sourceRevision, [file])
  return files.get(file)?.equals(bytes) === true
}

// Keep the installation's detector and model private. Only the accepted
// file goes to stdin. Neither the command nor its arguments carry any prose.
function run(command, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout: 15000, maxBuffer: 16 << 20 },
      (error, stdout) => error ? reject(new Error(
        command + ' failed during prose review (' + (error.signal || error.code) + ')',
      )) : resolve(stdout))
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') reject(error)
    })
    child.stdin.end(input)
  })
}

// The last writer of the file says nothing about unrelated paragraphs.
// Resolve only the revisions that contributed lines to the checked text.
async function fileProvenance(gitDir, revision, file) {
  const git = (...args) => run('git', ['--git-dir', gitDir, '--literal-pathspecs', ...args])
  // Appending the next paragraph can add a final newline to an earlier
  // author's last line. Whitespace alone must not change who wrote it.
  // Follow project saves. The additional build-tree parent can carry the
  // same bytes without the actor recorded on the save that introduced them.
  const blame = await git('blame', '--first-parent', '-w', '--root', '--porcelain', revision, '--', file)
  const lines = new Map()
  for (const [, sha, sourceLine, line] of blame.matchAll(/^([a-f0-9]{40}) (\d+) (\d+)(?: \d+)?$/gm)) {
    lines.set(Number(line), { sha, sourceLine: Number(sourceLine) })
  }
  const revisions = [...new Set([...lines.values()].map(line => line.sha))]
  const messages = new Map()
  for (let i = 0; i < revisions.length; i += 256) {
    const history = await git('log', '--no-walk', '-z', '--format=%H%x00%B', ...revisions.slice(i, i + 256))
    const fields = history.split('\0')
    for (let j = 0; j + 1 < fields.length; j += 2) {
      messages.set(fields[j], fields[j + 1])
    }
  }
  return { lines, messages, git, file }
}

async function hasHumanFileEvidence(git, file, revision, message) {
  const { pin, error } = parseGuardedSourcePinTrailer(message)
  if (!pin) return !error
  const entryAt = commit => git('ls-tree', '-z', commit, '--', file)
  try {
    if (await entryAt(pin)) return true
    const build = parseBuildTreeTrailer(await git('log', '-1', '--format=%B', pin))
    if (!build) return true
    const blob = entry => /^100(?:644|755) blob ([a-f0-9]{40})\t/.exec(entry)?.[1]
    const original = blob(await entryAt(build))
    // Re-including an unchanged input makes the whole file appear new in
    // source blame. The submitter's actor supplies no authorship for its words.
    return !original || original !== blob(await entryAt(revision))
  } catch {
    // An unreadable pin or build cannot support a human authorship claim.
    return false
  }
}

async function recordedHumanLines({ lines, messages, git, file }, fleet) {
  const actors = new Map([...messages].map(([sha, message]) => [sha, parseActorTrailers(message).actor]))
  const ids = [...new Set(actors.values())].filter(Boolean)
  const people = new Set((ids.length ? await fleet.getAgentsByIds(ids) : []).filter(a => a.human).map(a => a.id))
  for (const id of ids) {
    if (!id.startsWith('fleet:') && (await fleet.resolveHumanByToken(id))?.human) people.add(id)
  }
  const humanRevisions = new Set()
  for (const [sha, actor] of actors) {
    if (people.has(actor) && await hasHumanFileEvidence(git, file, sha, messages.get(sha))) humanRevisions.add(sha)
  }
  return new Set([...lines].filter(([, { sha }]) => humanRevisions.has(sha)).map(([line]) => line))
}

export async function humanLines(gitDir, revision, file, fleet) {
  return recordedHumanLines(await fileProvenance(gitDir, revision, file), fleet)
}

const normalizeText = value => value.toString('utf8').replace(/\r\n?/g, '\n')
const restoreDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const normalizeRestoreText = value => normalizeText(typeof value === 'string' ? value : restoreDecoder.decode(value))

function uniqueOffset(text, fragment) {
  const offset = text.indexOf(fragment)
  return offset >= 0 && text.indexOf(fragment, offset + 1) < 0 ? offset : -1
}

function textLines(text, from, to) {
  const first = text.slice(0, from).split('\n').length
  return text.slice(from, to).split('\n').flatMap((line, i) => /\S/.test(line) ? [first + i] : [])
}

async function originalPassage(citation, openOrigin, fleet) {
  const { project, revision, file, from, to } = citation ?? {}
  if (typeof project !== 'string' || !/^[^/\\\0\r\n]{1,200}$/.test(project) || project === '.' || project === '..' ||
      typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision) ||
      typeof file !== 'string' || file.length > 512 || !/\.(tex|qmd|md|markdown)$/i.test(file) ||
      /[\0\r\n\\:]/.test(file) || file.split('/').some(part => !part || part === '.' || part === '..') ||
      !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) {
    throw new Error('Expected an original project, accepted revision, file and exact source offsets')
  }
  const git = await openOrigin(project, revision)
  if (!git) throw new Error('The cited accepted source is unavailable to this caller')
  const bytes = (await git.readRevisionFiles(revision, [file])).get(file)
  if (!bytes || bytes.length > 2 << 20) throw new Error('The cited source file is unavailable for Review')
  const text = normalizeRestoreText(bytes)
  const passage = text.slice(from, to)
  if (to > text.length || !/\S/.test(passage) ||
      /(?:^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$)/u.test(passage) || uniqueOffset(text, passage) !== from) {
    throw new Error('The cited source range does not identify one exact passage')
  }
  const human = await humanLines(git.gitDir, revision, file, fleet)
  if (textLines(text, from, to).some(line => !human.has(line))) {
    throw new Error('The cited source range does not have a recorded human writer')
  }
  return { source: { project, revision, file, from, to }, passage }
}

export async function verifyRestoredProse({ citation, file, before, after, openOrigin, fleet }) {
  const { source, passage } = await originalPassage(citation, openOrigin, fleet)
  const from = uniqueOffset(normalizeRestoreText(after), passage)
  if (from < 0 || normalizeRestoreText(before).includes(passage)) {
    throw new Error('The edit does not add one unambiguous exact copy of the cited passage')
  }
  return { source, destination: { file, from, to: from + passage.length } }
}

export async function restoredProseRanges({ git, revision, file, text, openOrigin, fleet, provenance }) {
  if (!openOrigin) return []
  const { lines, messages } = provenance ?? await fileProvenance(git.gitDir, revision, file)
  const ranges = []
  for (const [sha, message] of messages) {
    const citation = parseRestoredProseTrailer(message)
    if (citation?.destination?.file !== file) continue
    const { pin, error } = parseGuardedSourcePinTrailer(message)
    if (error || !pin) continue
    try {
      const after = (await git.readRevisionFiles(sha, [file])).get(file)
      const before = (await git.readRevisionFiles(pin, [file])).get(file)
      if (!after || !before) continue
      const saved = normalizeRestoreText(after)
      const { from, to } = citation.destination
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from || to > saved.length) continue
      const passage = saved.slice(from, to)
      const current = uniqueOffset(text, passage)
      if (current < 0) continue
      const originalLines = textLines(saved, from, to)
      const currentLines = textLines(text, current, current + passage.length)
      if (!currentLines.length || currentLines.some((line, i) => {
        const origin = lines.get(line)
        return origin?.sha !== sha || origin.sourceLine !== originalLines[i]
      })) continue
      const verified = await verifyRestoredProse({ citation: citation.source, file, before, after, openOrigin, fleet })
      if (verified.destination.from !== from || verified.destination.to !== to) continue
      ranges.push({ from: current, to: current + passage.length })
    } catch {
      // Missing provenance leaves the ordinary detector result in place.
    }
  }
  return ranges.sort((a, b) => a.from - b.from)
}

// Detector offsets count Unicode code points. CodeMirror counts UTF-16
// units. Derive both the paragraph and the mark from the same LF snapshot.
export function reviewSpans(text, findings, protectedLines, restoredRanges = []) {
  const offsets = [0], protectedCount = [0]
  let line = 1, pos = 0
  for (const ch of text) {
    pos += ch.length
    offsets.push(pos)
    const muted = protectedLines.has(line) && !/\s/.test(ch)
    protectedCount.push(protectedCount.at(-1) + Number(muted))
    if (ch === '\n') line++
  }
  const spans = []
  for (const hit of findings) {
    const from = offsets[hit.from], to = offsets[hit.to]
    if (!(offsets[hit.para_from] <= from && from < to && to <= offsets[hit.para_to]) ||
        text.slice(from, to) !== hit.text) throw new Error('Detector range does not match the accepted source')
    if (protectedCount[hit.para_to] !== protectedCount[hit.para_from]) continue
    const suggestion = { component: hit.component, reason: hit.reason, gutter: hit.span_kind === 'paragraph_gutter' }
    let start = from
    for (const range of restoredRanges) {
      if (range.to <= start) continue
      if (range.from >= to) break
      if (start < range.from && /\S/.test(text.slice(start, range.from))) spans.push({ from: start, to: range.from, ...suggestion })
      start = range.to
    }
    if (start === from || (start < to && /\S/.test(text.slice(start, to)))) spans.push({ from: start, to, ...suggestion })
  }
  return spans
}

export async function checkProse({ git, revision, file, fleet, bytes, openOrigin }) {
  const text = normalizeText(bytes)
  const sha256 = createHash('sha256').update(text).digest('hex')
  const output = await run('python3', ['-I', '-X', 'utf8', join(CONFIG_DIR, 'prose-review.py'),
    file.toLowerCase().endsWith('.qmd') ? 'qmd' : 'tex'], text)
  const findings = JSON.parse(output)
  if (!findings.length) return { revision, sha256, spans: [] }
  const provenance = await fileProvenance(git.gitDir, revision, file)
  const protectedLines = await recordedHumanLines(provenance, fleet)
  const restoredRanges = await restoredProseRanges({ git, revision, file, text, openOrigin, fleet, provenance })
  return { revision, sha256, spans: reviewSpans(text, findings, protectedLines, restoredRanges) }
}
