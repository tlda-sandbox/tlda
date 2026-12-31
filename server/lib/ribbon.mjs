/**
 * The understanding ribbon: who approved which text of a paper, and what of it
 * is still there in the version asked about.
 *
 * The marks are kept on the ribbon's own shape, in its `meta.marks`, oldest
 * first. A mark is what somebody did and nothing else:
 *   { id, status, approvedAtCommit, at, by, byName }     who, when, on which version
 *   whole: true, files?                                  all of it, or whole files
 *   spans: [[file, from, to], …]                         or these stretches of it
 *   via, viaName, said                                   the agent that passed it on, and the message
 *   automated                                            made by a browser nobody was at
 * What it comes to in another version is worked out when asked and never kept.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import { defaultTexTarget } from '../../shared/document-roots.mjs'
import { readPaperVersion, runForward, stretches } from './approved-text.mjs'
import { readProject, outputDir } from './project-store.mjs'
import { printedRows, readPlaces, rowStates } from './ribbon-rows.mjs'
import { historicalRepoDir } from './shadow-repo.mjs'
import { getRecord, upsertShape } from './sync-rooms.mjs'
import { wordInputRelFile } from './synctex-query.mjs'

const git = promisify(execFile)
export const RIBBON_ID = 'shape:understanding-ribbon'
const SENTINEL_ID = 'shape:doc-version--sentinel'
const STATUSES = new Set(['approved', 'understood', 'presentation', 'uncertain', 'rejected', 'unchecked'])
const refuse = (status, message) => Object.assign(new Error(message), { status })

const paperTargets = project => (project?.targets?.length ? project.targets : [defaultTexTarget(project)])
  .filter(target => target?.texBase && /\.tex$/i.test(target.mainFile ?? ''))
const marksOf = shape => Array.isArray(shape?.meta?.marks) ? shape.meta.marks : []

async function versionOf(name, project, ref) {
  if (!/^[0-9a-f]{7,40}$/i.test(String(ref ?? ''))) throw refuse(400, `A version is named by its Git commit hash; got ${JSON.stringify(ref ?? null)}`)
  const repoDir = await historicalRepoDir(name, ref)
  const { stdout } = await git('git', ['rev-parse', `${ref}^{commit}`], { cwd: repoDir, timeout: 5000 })
  const roots = paperTargets(project).map(target => target.mainFile)
  if (!roots.length) throw refuse(422, `${name} has no TeX documents`)
  return { repoDir, version: await readPaperVersion(repoDir, stdout.trim(), roots) }
}

/** The version readers have on screen. */
export async function versionOnScreen(name) {
  const hash = (await getRecord(`doc-${name}`, SENTINEL_ID))?.props?.commitHash
  if (!/^[0-9a-f]{7,40}$/i.test(hash ?? '')) throw refuse(409, `${name} has no built version yet`)
  return hash
}

const laid = new Map()
/** The printed lines of the build that is published now, or none where it can't be told which text is on them. */
async function rowsOf(name, project, version) {
  const rows = []
  for (const { texBase } of paperTargets(project)) {
    const paths = ['-word.synctex.gz', '.synctex.gz', '-word-map.json'].map(end => join(outputDir(name), texBase + end))
    let built
    try { built = (await Promise.all(paths.map(path => stat(path)))).map(({ ino, mtimeMs }) => `${ino}:${mtimeMs}`).join() } catch { continue }
    const key = `${name}\0${texBase}`, kept = laid.get(key)
    if (kept?.version === version && kept.built === built) { rows.push(...kept.rows); continue }
    const [words, plain, map] = await Promise.all(paths.map(path => readFile(path)))
    const [set, seen] = [words, plain].map(data => readPlaces(gunzipSync(data).toString('latin1')))
    let made = []
    // The word index has to be set exactly as the pages are, or its lines are not theirs.
    if (set.baselines.size === seen.baselines.size && [...set.baselines].every(place => seen.baselines.has(place))) {
      const files = new Map([...set.inputs].filter(([, path]) => path.endsWith('.tex')).map(([id, path]) => [id, wordInputRelFile(path)]))
      made = printedRows({ records: set.records, fileOf: id => files.get(id) ?? null, lineMap: JSON.parse(map).lineMap, version }).map(row => ({ ...row, target: texBase }))
    } else console.warn(`[ribbon] ${name}: the word index of ${texBase} is not set like its pages, so nothing on them is shown as approved`)
    laid.set(key, { version, built, rows: made })
    rows.push(...made)
  }
  return rows
}

/**
 * What `person` has approved of the paper as it is at `ref`. `marks` are the
 * reader's own from their browser when it has some the server may not have yet.
 */
export async function ribbonAt(name, { ref, person = null, marks, automated = false, rows: wantRows = false } = {}) {
  const project = await readProject(name)
  if (!project) throw refuse(404, 'Project not found')
  const { version } = await versionOf(name, project, ref ?? await versionOnScreen(name))
  const own = (marks ?? marksOf(await getRecord(`doc-${name}`, RIBBON_ID)))
    .filter(mark => mark?.approvedAtCommit && STATUSES.has(mark.status) && (!person || mark.by === person) && (automated || !mark.automated))
  const known = new Map(), missing = []
  for (const commit of new Set(own.map(mark => mark.approvedAtCommit))) {
    try { known.set(commit, (await versionOf(name, project, commit)).version) } catch (error) { missing.push({ version: commit, error: error.message }) }
  }
  const answer = runForward(own, commit => known.get(commit) ?? null, version)
  return {
    version, marks: own, missing, answer,
    ...(wantRows && { rows: rowStates(await rowsOf(name, project, version), version, answer).map((row, i, all) => row) }),
  }
}

/** The same as plain data: stretches of the source, approved and not, with their words. */
export async function ribbonReport(name, options = {}) {
  const { version, marks, missing, answer } = await ribbonAt(name, options)
  const { file, startLine, endLine } = options
  if (file && !version.byFile.has(file)) throw refuse(404, `${file} is not one of the files ${name} prints at ${version.commit.slice(0, 7)}: ${[...version.byFile.keys()].join(', ')}`)
  const wanted = stretches(version, answer).filter(run => (!file || run.file === file) &&
    (startLine == null || run.endLine >= startLine) && (endLine == null || run.startLine <= endLine))
  return {
    version: version.commit, files: [...version.byFile.keys()], missing,
    stretches: wanted.map(({ from, to, marks: numbers, ...run }) => ({
      ...run, text: version.texts.get(run.file).slice(from, to),
      by: [...new Map(numbers.map(number => marks[number]).map(({ by, byName, approvedAtCommit, said, viaName, at }) =>
        [`${by}\0${approvedAtCommit}\0${said ?? ''}`, { by, byName, version: approvedAtCommit, ...(said && { said, via: viaName }), at }])).values()],
    })),
  }
}

/** Keep every approved version for as long as a mark is made on it, whatever becomes of its tag or branch. */
async function keepVersions(name, project, marks) {
  const wanted = new Map()
  for (const commit of new Set(marks.map(mark => mark.approvedAtCommit).filter(Boolean))) {
    try {
      const { repoDir, version } = await versionOf(name, project, commit)
      wanted.set(`${repoDir}\0refs/approved/${version.commit}`, { repoDir, commit: version.commit })
    } catch { /* a version that is gone already can't be kept */ }
  }
  for (const [key, { commit, repoDir }] of wanted) await git('git', ['update-ref', key.split('\0')[1], commit], { cwd: repoDir, timeout: 5000 })
  for (const repoDir of new Set([...wanted.values()].map(entry => entry.repoDir))) {
    const { stdout } = await git('git', ['for-each-ref', '--format=%(refname)', 'refs/approved/'], { cwd: repoDir, timeout: 5000 })
    for (const kept of stdout.split('\n').filter(Boolean)) if (!wanted.has(`${repoDir}\0${kept}`)) await git('git', ['update-ref', '-d', kept], { cwd: repoDir, timeout: 5000 })
  }
}

/**
 * A mark made by an agent. Approval is a person's: an agent can only pass on
 * what somebody said, naming the message, and it counts as that person's.
 */
export async function markFromAgent(name, body, fleetStore) {
  const project = await readProject(name)
  if (!project) throw refuse(404, 'Project not found')
  const { status, said, actor = {}, startLine, endLine, reason, method, taskId } = body ?? {}
  if (!['approved', 'understood', 'unchecked'].includes(status)) throw refuse(400, 'status must be approved, understood or unchecked')
  let by = actor.id ?? null, byName = actor.name ?? null
  if (said != null) {
    const event = await fleetStore?.getEventById(Number(said))
    if (!event) throw refuse(404, `There is no message ${said}`)
    const sender = await fleetStore.getAgent(event.from ?? event.from_id)
    if (event.type !== 'chat' || !sender?.human) throw refuse(403, `Message ${said} is not from a person, so it approves nothing. Name the message in which they said so.`)
    by = sender.id; byName = sender.friendly_name ?? sender.name ?? sender.id
  } else if (status === 'approved') throw refuse(403, 'Only a person approves text. To pass on what somebody said, name the message in which they said it (said).')
  if (!by) throw refuse(400, 'Who is making this mark is not known')

  const { version } = await versionOf(name, project, body.version ?? await versionOnScreen(name))
  if (!version.byFile.size) throw refuse(422, `${version.commit.slice(0, 7)} holds none of ${name}'s documents (${paperTargets(project).map(target => target.mainFile).join(', ')})`)
  const file = body.file ?? (startLine != null && version.roots.length === 1 ? version.roots[0] : null)
  if (file && !version.byFile.has(file)) throw refuse(404, `${file} is not one of the files the paper prints at ${version.commit.slice(0, 7)}: ${[...version.byFile.keys()].join(', ')}`)
  let where = { whole: true, ...(file && { files: [file] }) }
  if (startLine != null) {
    if (!file) throw refuse(400, `Say which file the lines are in: ${[...version.byFile.keys()].join(', ')}`)
    const text = version.texts.get(file), lines = text.split('\n'), last = endLine ?? startLine
    if (!Number.isInteger(startLine) || !Number.isInteger(last) || startLine < 1 || last < startLine || last > lines.length) throw refuse(400, `${file} has lines 1 to ${lines.length} at ${version.commit.slice(0, 7)}; got ${startLine} to ${last}`)
    const from = lines.slice(0, startLine - 1).reduce((sum, line) => sum + line.length + 1, 0)
    where = { spans: [[file, from, from + lines.slice(startLine - 1, last).join('\n').length]] }
  }
  const mark = {
    id: randomUUID(), status, approvedAtCommit: version.commit, ...where, at: Date.now(), by, byName,
    ...(said != null && { said: Number(said), via: actor.id ?? null, viaName: actor.name ?? null }),
    ...(reason && { reason: String(reason).slice(0, 160) }), ...(method && { method: String(method).slice(0, 80) }), ...(taskId && { taskId: String(taskId).slice(0, 120) }),
  }
  const { answer } = await ribbonAt(name, { ref: version.commit, person: by, marks: [mark] })
  const sentences = answer.state.filter(Boolean).length
  if (status !== 'unchecked' && !sentences) throw refuse(422, 'Those lines hold no whole sentence. A mark covers sentences, so name all the lines of one.')
  let all
  await upsertShape(`doc-${name}`, RIBBON_ID, current => {
    const shape = current ?? {
      id: RIBBON_ID, typeName: 'shape', type: 'understanding-line', parentId: 'page:page', index: 'a1',
      x: -6, y: 0, rotation: 0, isLocked: true, opacity: 1, props: { w: 6, h: 100, segments: '[]' }, meta: {},
    }
    all = [...marksOf(shape), mark]
    return { ...shape, meta: { ...shape.meta, marks: all } }
  })
  await keepVersions(name, project, all)
  return { mark, sentences, files: [...new Set(version.sentences.filter(({ index }) => answer.state[index]).map(sentence => sentence.file))] }
}

