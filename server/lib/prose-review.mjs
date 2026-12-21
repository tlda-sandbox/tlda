import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { CONFIG_DIR } from '../../shared/config.mjs'
import { parseActorTrailers } from '../../shared/revision-actor-trailers.mjs'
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
export async function humanLines(gitDir, revision, file, fleet) {
  const git = (...args) => run('git', ['--git-dir', gitDir, '--literal-pathspecs', ...args])
  // Appending the next paragraph can add a final newline to an earlier
  // author's last line. Whitespace alone must not change who wrote it.
  // Follow project saves. The additional build-tree parent can carry the
  // same bytes without the actor recorded on the save that introduced them.
  const blame = await git('blame', '--first-parent', '-w', '--root', '--porcelain', revision, '--', file)
  const lines = new Map()
  for (const [, sha, line] of blame.matchAll(/^([a-f0-9]{40}) \d+ (\d+)(?: \d+)?$/gm)) {
    lines.set(Number(line), sha)
  }
  const revisions = [...new Set(lines.values())]
  const actors = new Map()
  for (let i = 0; i < revisions.length; i += 256) {
    const history = await git('log', '--no-walk', '-z', '--format=%H%x00%B', ...revisions.slice(i, i + 256))
    const fields = history.split('\0')
    for (let j = 0; j + 1 < fields.length; j += 2) {
      const { actor } = parseActorTrailers(fields[j + 1])
      if (actor) actors.set(fields[j], actor)
    }
  }
  const ids = [...new Set(actors.values())]
  const people = new Set((ids.length ? await fleet.getAgentsByIds(ids) : []).filter(a => a.human).map(a => a.id))
  for (const id of ids) {
    if (!id.startsWith('fleet:') && (await fleet.resolveHumanByToken(id))?.human) people.add(id)
  }
  return new Set([...lines].filter(([, sha]) => people.has(actors.get(sha))).map(([line]) => line))
}

// Detector offsets count Unicode code points. CodeMirror counts UTF-16
// units. Derive both the paragraph and the mark from the same LF snapshot.
export function reviewSpans(text, findings, protectedLines) {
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
    spans.push({ from, to, component: hit.component, reason: hit.reason, gutter: hit.span_kind === 'paragraph_gutter' })
  }
  return spans
}

export async function checkProse({ git, revision, file, fleet, bytes }) {
  const text = bytes.toString('utf8').replace(/\r\n?/g, '\n')
  const sha256 = createHash('sha256').update(text).digest('hex')
  const output = await run('python3', ['-I', '-X', 'utf8', join(CONFIG_DIR, 'prose-review.py'),
    file.toLowerCase().endsWith('.qmd') ? 'qmd' : 'tex'], text)
  const findings = JSON.parse(output)
  const protectedLines = findings.length ? await humanLines(git.gitDir, revision, file, fleet) : new Set()
  return { revision, sha256, spans: reviewSpans(text, findings, protectedLines) }
}
