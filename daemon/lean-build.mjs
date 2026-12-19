import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { leanCheckRecordPath, leanCheckRecordText, parseLeanCheckRecord } from '../shared/lean-check-record.mjs'
import { validateLeanBuild } from '../shared/lean-build.mjs'

function execute(command, args, env, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', chunk => { out = (out + chunk).slice(-32768) })
    child.stderr.on('data', chunk => { err = (err + chunk).slice(-8192) })
    child.on('error', reject)
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error) })
    child.stdin.end(input)
    child.on('close', (code, signal) => {
      if (code === 0) resolve(out)
      else reject(new Error(`Lean build exited ${signal || code}\n${out.slice(-6000)}\n${err}`))
    })
  })
}

export async function runLeanBuild(request, { root, appRoot, api, env = process.env, dryRun = false }) {
  const { project, sourceRevision, file } = request
  const launcher = env.TLDA_QTM_LEAN
  if (!launcher || !isAbsolute(launcher)) throw new Error('This checkout machine has no absolute TLDA_QTM_LEAN launcher configured')
  // macOS login shells can put the system Python ahead of the configured
  // tools. Both the input check and qtm-lean need Python 3.11's tomllib.
  if (env.TLDA_LEAN_BIN) {
    const bin = env.TLDA_LEAN_BIN
    if (!isAbsolute(bin) || bin.includes(delimiter)) throw new Error('TLDA_LEAN_BIN must be one absolute directory')
    env = { ...env, PATH: [bin, env.PATH].filter(Boolean).join(delimiter) }
  }
  const base = `/api/projects/${project}`
  const current = (await api('GET', base + '/source-head')).revision
  if (current !== sourceRevision) throw new Error(`${project} moved from ${sourceRevision} to ${current} while queued`)
  const stage = await mkdtemp(join(tmpdir(), 'tlda-lean-'))
  const inputs = async phase => JSON.parse(await execute('python3',
    [join(appRoot, 'daemon/lean-inputs.py'), root(), stage, env.TLDA_LEAN_LIBRARY || '', phase],
    env, JSON.stringify(request)))
  try {
    const { lake, companion, libraries } = await inputs('prepare')
    const output = await execute('bash', [launcher, project, lake, '--revision', sourceRevision,
      ...(dryRun ? ['--dry-run'] : []), '--', companion], { ...env, TLDA_REPO: appRoot })
    const verified = await inputs('verify')
    if (JSON.stringify(verified.libraries) !== JSON.stringify(libraries)) throw new Error('Lean dependency revision changed during build')
    if (dryRun) return { state: 'planned', libraries, output }
    const text = await readFile(join(stage, project, leanCheckRecordPath(file)), 'utf8')
    const digest = createHash('sha256').update(await readFile(join(stage, project, file))).digest('hex')
    return await submitLeanCheck(request, { text, digest, companion, libraries }, api)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function submitLeanCheck({ project, sourceRevision, file, requester }, { text, digest, companion, libraries }, api) {
  const { record, error } = parseLeanCheckRecord(text)
  if (!record) throw new Error(`${file}: invalid Lean reply: ${error}`)
  if (record.revision !== sourceRevision || record.file !== companion || record.sha256 !== digest) {
    throw new Error(`${file}: returned check does not match ${project}@${sourceRevision}`)
  }
  const failed = record.endpoints.find(endpoint => endpoint.error || !endpoint.statement)
  if (!record.ok || failed) throw new Error(record.error || failed?.error || `${file}: Lean did not verify ${failed?.name || 'the companion'}`)
  if (Object.keys(libraries).length) record.pathDependencyRevisions = libraries
  const path = leanCheckRecordPath(file)
  const base = `/api/projects/${project}`
  const payload = { expectedRevision: sourceRevision, files: [{ path, encoding: 'utf8', content: leanCheckRecordText(record) }] }
  if (requester !== 'operator') payload.editedBy = requester
  const submitted = await api('POST', base + '/source-room/files', payload)
  if (!submitted.ok) throw new Error(submitted.error || `${project}: check submission failed`)
  // A proposal can be queued for publication. Compare the accepted record
  // itself before telling an agent the check reached the project.
  const deadline = Date.now() + 60000
  do {
    const { revision } = await api('GET', base + '/source-head')
    if (revision && (revision !== sourceRevision || submitted.status === 'unchanged')) {
      const saved = await api('GET', `${base}/source/${encodeURIComponent(path)}?revision=${revision}`, null, { requireJson: true })
      if (JSON.stringify(saved) !== JSON.stringify(record)) throw new Error(`${path} at ${revision} differs from the submitted check`)
      return { state: 'accepted', revision, path, libraries, endpoints: record.endpoints.length }
    }
    await wait(1000)
  } while (Date.now() < deadline)
  throw new Error(`${path} submitted as ${submitted.revision || 'pending'}, acceptance unconfirmed after 60s`)
}

// As with course-site-post, the daemon RPC returns a job. Queue the entire
// operation, including sync and readback, because QTM reuses a project folder.
export function createLeanBuilds({ sourceSync, appRoot, api, run = runLeanBuild, projects = process.env.TLDA_LEAN_PROJECTS }) {
  const enabled = new Set((projects || '').split(',').map(name => name.trim()).filter(Boolean))
  const jobs = new Map(), tails = new Map()
  const root = ({ project, bindingId }) => {
    const dir = sourceSync.getSourceDir(project)
    if (!dir || !sourceSync.bindingRecords().some(b => b.project === project && b.bindingId === bindingId)) {
      throw new Error(`${project} no longer has the requested checkout`)
    }
    return dir
  }
  function start(request) {
    const { project, file, sourceRevision, requester, bindingId } = request
    validateLeanBuild({ project, file, sourceRevision })
    if (!enabled.has(project)) throw new Error(`${project} has no Lean build permission on the linked machine`)
    root(request)
    for (const [id, row] of jobs) {
      if (row.finishedAt && Date.now() - row.finishedAt > 3600000) jobs.delete(id)
      else if (!row.finishedAt && row.project === project && row.requester === requester && row.bindingId === bindingId &&
          row.file === file && row.sourceRevision === sourceRevision) return status({ ...request, job: id })
    }
    const job = randomUUID()
    const row = { job, project, file, sourceRevision, requester, bindingId, state: 'queued' }
    jobs.set(job, row)
    const work = (tails.get(project) || Promise.resolve()).then(async () => {
      row.state = 'building'
      try {
        Object.assign(row, await run(request, { root: () => root(request), appRoot, api }))
      } catch (error) {
        Object.assign(row, { state: 'failed', error: error.message })
      } finally {
        row.finishedAt = Date.now()
        if (tails.get(project) === work) tails.delete(project)
      }
    })
    tails.set(project, work)
    return status({ ...request, job })
  }
  function status({ project, job, bindingId, requester }) {
    const row = jobs.get(job)
    if (!row || row.project !== project || row.bindingId !== bindingId || row.requester !== requester) throw new Error(`No Lean build ${job} for this workspace and project`)
    const { requester: owner, bindingId: binding, ...result } = row
    return result
  }
  return { start, status }
}
