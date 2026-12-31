/**
 * The understanding ribbon: who approved which text of a paper, and what of it
 * is still there in the version asked about.
 *
 * The marks are kept on the ribbon's own shape (shared/ribbon-marks.mjs), each
 * person's apart. A mark is what somebody did and nothing else:
 *   { id, status, approvedAtCommit, at, by, byName }     who, when, on which version
 *   whole: true, files?                                  all of it, or whole files
 *   spans: [[file, from, to], …]                         or these stretches of it
 *   via, viaName, said                                   the agent that passed it on, and the message
 *   automated                                            made by a browser nobody was at
 * What it comes to in another version is worked out when asked, on a thread of
 * its own (ribbon-worker.mjs), and never saved.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { Worker } from 'node:worker_threads'
import { defaultTexTarget } from '../../shared/document-roots.mjs'
import { marksOf, withMarks } from '../../shared/ribbon-marks.mjs'
import { readProject, outputDir } from './project-store.mjs'
import { historicalRepoDir } from './shadow-repo.mjs'
import { getRecord, upsertShape } from './sync-rooms.mjs'

const git = promisify(execFile)
export const RIBBON_ID = 'shape:understanding-ribbon'
const SENTINEL_ID = 'shape:doc-version--sentinel'
const STATUSES = new Set(['approved', 'understood', 'presentation', 'uncertain', 'rejected', 'unchecked'])
const refuse = (status, message) => Object.assign(new Error(message), { status })

const paperTargets = project => (project?.targets?.length ? project.targets : [defaultTexTarget(project)])
  .filter(target => target?.texBase && /\.tex$/i.test(target.mainFile ?? ''))

let worker = null, next = 0
const waiting = new Map()

function start() {
  const started = new Worker(new URL('./ribbon-worker.mjs', import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 1024 } })
  started.on('message', ({ id, result, error }) => {
    const request = waiting.get(id)
    waiting.delete(id)
    if (!waiting.size) started.unref()
    if (error) request?.reject(Object.assign(new Error(error.message), error.status && { status: error.status })); else request?.resolve(result)
  })
  const stopped = error => {
    if (worker !== started) return
    worker = null
    for (const request of waiting.values()) request.reject(error)
    waiting.clear()
  }
  started.on('error', stopped)
  started.on('exit', code => stopped(new Error(`Working out what is approved stopped, code ${code}`)))
  return started
}

function work(job) {
  worker ??= start()
  return new Promise((resolve, reject) => {
    const id = ++next
    waiting.set(id, { resolve, reject })
    worker.ref()
    worker.postMessage({ id, job })
  })
}

const found = new Map()
/**
 * Which repository holds a version, and its whole hash. A mark's never changes,
 * and each takes two runs of git to find. A tag's version can be given as
 * several, the best first: its own commit, then the build with its text.
 */
async function find(name, ref) {
  if (Array.isArray(ref)) {
    for (const each of ref.slice(0, -1)) try { return await find(name, each) } catch { /* the next one, then */ }
    return find(name, ref.at(-1))
  }
  if (!/^[0-9a-f]{7,40}$/i.test(String(ref ?? ''))) throw refuse(400, `A version is named by its Git commit hash; got ${JSON.stringify(ref ?? null)}`)
  const key = `${name}\0${ref}`
  if (found.has(key)) return found.get(key)
  const repoDir = await historicalRepoDir(name, ref)
  const { stdout } = await git('git', ['rev-parse', `${ref}^{commit}`], { cwd: repoDir, timeout: 5000 })
  const version = { repoDir, commit: stdout.trim() }
  if (version.commit === ref) found.set(key, version)
  return version
}

/** The version readers have on screen. */
export async function versionOnScreen(name) {
  const hash = (await getRecord(`doc-${name}`, SENTINEL_ID))?.props?.commitHash
  if (!/^[0-9a-f]{7,40}$/i.test(hash ?? '')) throw refuse(409, `${name} has no built version yet`)
  return hash
}

/**
 * Have `what` worked out for the paper as it is at `ref`: what `person` has
 * approved of it, or everybody. `marks` are the reader's own from their browser
 * when it has some the server may not have yet. With `isPerson`, everybody else
 * who has approved something has an answer of their own.
 */
async function ask(name, what, { ref, person = null, marks, automated = false, isPerson = null, ...options }) {
  const project = await readProject(name)
  if (!project) throw refuse(404, 'Project not found')
  const targets = paperTargets(project).map(({ texBase, mainFile }) => ({ texBase, mainFile }))
  if (!targets.length) throw refuse(422, `${name} has no TeX documents`)
  const paper = await find(name, ref ?? await versionOnScreen(name))
  let all = (marks ?? marksOf((await getRecord(`doc-${name}`, RIBBON_ID))?.meta))
    .filter(mark => mark?.approvedAtCommit && STATUSES.has(mark.status) && (automated || !mark.automated))
  // Whoever approved something first is first, so that a new one never moves the rest.
  const others = isPerson && []
  if (isPerson) for (const by of new Set(all.filter(mark => mark.status === 'approved' && mark.by !== person).map(mark => mark.by))) if (await isPerson(by)) others.push(by)
  if (person) all = all.filter(({ by }) => by === person || others?.includes(by))
  const at = {}, missing = []
  for (const commit of new Set(all.map(mark => mark.approvedAtCommit))) {
    try { at[commit] = (await find(name, commit)).repoDir } catch (error) { missing.push({ version: commit, error: error.message }) }
  }
  const answer = await work({ what, name, output: outputDir(name), targets, roots: targets.map(({ mainFile }) => mainFile), ...paper, at, marks: all.filter(mark => at[mark.approvedAtCommit]), person, others, ...options })
  // One that was found before and can't be read now is looked for again next time.
  for (const { version } of answer.missing ?? []) found.delete(`${name}\0${version}`)
  return answer.missing ? { ...answer, missing: [...missing, ...answer.missing] } : answer
}

/** The printed lines of the current build with what is approved on them, the reader's and everybody else's. */
export const ribbonRows = (name, options) => ask(name, 'rows', options)
/** The sentences of one `file`, with its text. */
export const ribbonSentences = (name, options) => ask(name, 'sentences', options)
/** The same as plain data: stretches of the source, approved and not, with their words. */
export const ribbonReport = (name, options) => ask(name, 'report', options)

/** Whether the words of a passage of `file`, or of all of it, are in each of the versions `against`, `[{ called, version }]`. */
export async function ribbonAgainst(name, { against, file, ...options }) {
  if (typeof file !== 'string' || !file) throw refuse(400, 'Say which file: a passage of it, or all of it, is looked for in the other versions')
  if (!Array.isArray(against) || !against.length || against.length > 10) throw refuse(400, 'Name one to ten versions to look in')
  const versions = []
  for (const { called, version } of against) {
    try { versions.push({ called, ...await find(name, version) }) } catch (error) { versions.push({ called, error: error.message }) }
  }
  return ask(name, 'against', { ...options, file, marks: [], against: versions })
}

/** Keep every approved version for as long as a mark is made on it, whatever becomes of its tag or branch. */
async function keepVersions(name, marks) {
  const wanted = new Map()
  for (const commit of new Set(marks.map(mark => mark.approvedAtCommit).filter(Boolean))) {
    try {
      const version = await find(name, commit)
      wanted.set(`${version.repoDir}\0refs/approved/${version.commit}`, version)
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
  if (!await readProject(name)) throw refuse(404, 'Project not found')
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

  const { commit } = await find(name, body.version ?? await versionOnScreen(name))
  const mark = {
    id: randomUUID(), status, approvedAtCommit: commit, at: Date.now(), by, byName,
    ...(said != null && { said: Number(said), via: actor.id ?? null, viaName: actor.name ?? null }),
    ...(reason && { reason: String(reason).slice(0, 160) }), ...(method && { method: String(method).slice(0, 80) }), ...(taskId && { taskId: String(taskId).slice(0, 120) }),
  }
  const { where, sentences, files } = await ask(name, 'place', { ref: commit, person: by, marks: [mark], mark, file: body.file, startLine, endLine })
  Object.assign(mark, where)
  if (status !== 'unchecked' && !sentences) throw refuse(422, 'Those lines hold no whole sentence. A mark covers sentences, so name all the lines of one.')
  let all
  await upsertShape(`doc-${name}`, RIBBON_ID, current => {
    const shape = current ?? {
      id: RIBBON_ID, typeName: 'shape', type: 'understanding-line', parentId: 'page:page', index: 'a1',
      x: -6, y: 0, rotation: 0, isLocked: true, opacity: 1, props: { w: 6, h: 100, segments: '[]' }, meta: {},
    }
    const meta = withMarks(shape.meta, by, marks => [...marks, mark])
    all = marksOf(meta)
    return { ...shape, meta }
  })
  await keepVersions(name, all)
  return { mark, sentences, files }
}
