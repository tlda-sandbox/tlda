/**
 * History API routes.
 *
 * Mounted at /api/projects/:name/history by projects.mjs.
 * Provides shadow-repo version history, shadow rendering endpoints, source
 * diffs, checkout/revert, and staleness checks.
 */

import { defaultTexTarget } from '../../shared/document-roots.mjs'
import { parseSourceCommitTrailer } from '../../shared/build-tree-trailers.mjs'
import { parseActorTrailers } from '../../shared/revision-actor-trailers.mjs'
import { checkProse, reviewMatchesBuild } from '../lib/prose-review.mjs'
import { Worker } from 'node:worker_threads'
import { Router } from 'express'
import { join, basename, dirname } from 'path'
import { access, cp, readFile, readdir, rm } from 'fs/promises'
import { exec as execCb, execFile as execFileCb } from 'child_process'
import { promisify } from 'util'
import { createHash } from 'crypto'
const execAsync = promisify(execCb)
const execFileAsync = promisify(execFileCb)
import { may, requireRead, requireOperatorWrite } from '../lib/auth.mjs'
import { classroomPrincipal } from './classroom-api.mjs'
import { readProject, updateProject, outputDir, projectDir, sourceDir as getSourceDir, sourceLifecycleStore, validateSourceFilePath } from '../lib/project-store.mjs'
import { isPassagePreview, passageSection } from '../lib/tex-section-locks.mjs'
import { listVersions, listVersionRange, versionAt, versionTimestamp, versionIndex, checkoutSource, getShadowRepoDir, historicalRenderInput, getTimeBounds, adjacentVersion, buildCurrentPage } from '../lib/shadow-repo.mjs'
import { versionsOfTags } from '../lib/checkout-tags.mjs'
import { ensure, historicalCompileCurrent, historicalCtx } from '../lib/ensure.mjs'
import { announcePageJson } from '../../shared/pagination-announce.mjs'
import { broadcastSignal, getRecord, upsertShape } from '../lib/sync-rooms.mjs'
import { EDIT_CARD_H, EDIT_CARD_W } from '../../shared/edit-card-metrics.mjs'
import { attributeEditsToBuilds, editsFromActivity } from '../lib/edit-bridge-attribution.mjs'
import { summarizeChange } from '../lib/edit-bridge-change.mjs'
import { loadProofInfo, dryRunInvalidation } from '../lib/invalidation-graph.mjs'
import { loadSynctex } from '../lib/synctex-query.mjs'
import { readPublishedAcceptSeq } from '../lib/build-runner.mjs'
import { builtSavesOf } from '../lib/build-dispatch.mjs'
import { comparePrinted, levelPrinted, locatePrintedPassages } from '../lib/printed-diff.mjs'
import { markFromAgent, ribbonAgainst, ribbonReport, ribbonRows, ribbonSentences } from '../lib/ribbon.mjs'
import { retainedBuildFile } from '../lib/retained-build-file.mjs'
import { tellAppLaneSafely } from '../lib/build-card-recipients.mjs'
import { isTemporaryIdentityName } from '../../src/fleet/identity-persistence.mjs'

async function pathExists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function snapshotFromDirectory(root, relative = '') {
  const files = []
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const path = relative ? `${relative}/${entry.name}` : entry.name
    if (path === '.gitignore') continue
    if (entry.isDirectory()) files.push(...await snapshotFromDirectory(root, path))
    else if (entry.isFile()) files.push({ path, content: (await readFile(join(root, path))).toString('base64'), encoding: 'base64' })
  }
  return files
}

async function submitHistorySnapshot(req, name, root) {
  const daemon = req.app?.locals?.sourceRoomDaemon
  if (!daemon?.submitFiles) throw new Error('source-room Git submission is not configured')
  const files = await snapshotFromDirectory(root)
  const result = await daemon.submitFiles(name, {
    files,
    sourceManifest: files.map(file => file.path).sort(),
  })
  if (!result.body?.ok) throw new Error(result.body?.error || result.body?.status || `source snapshot failed (${result.status})`)
  return result
}

async function readJsonOr(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return fallback
  }
}

const router = Router({ mergeParams: true })

// Operator tooling reads the original retained render, including its relative
// assets. This route never rebuilds a missing artifact or follows a selection.
router.get('/retained/:branch/:root/:buildId/*filePath', requireOperatorWrite, async (req, res) => {
  try {
    const { name: project, branch, root, buildId, filePath } = req.params
    const file = Array.isArray(filePath) ? filePath.join('/') : filePath
    const held = await retainedBuildFile({ project, branch, root, buildId, file })
    res.set('Cache-Control', 'private, max-age=31536000, immutable')
    res.set('X-Tlda-Source-Revision', held.provenance.sourceRevision)
    res.set('X-Tlda-Build-Id', held.provenance.buildId)
    res.sendFile(basename(held.path), { root: dirname(held.path), dotfiles: 'deny' }, (error) => {
      if (error && !res.headersSent) {
        res.status(404).json({ error: `Retained build unavailable: ${error.message}` })
      }
    })
  } catch (error) {
    res.status(404).json({ error: `Retained build unavailable: ${error.message}` })
  }
})

/**
 * GET /shadow/diff?ref1=<hash>&ref2=<hash> — Diff between two shadow repo refs.
 * ref2 defaults to HEAD if omitted.
 * NOTE: must be defined before /:id/diff or Express routes it as id="shadow".
 */
router.get('/shadow/diff', requireRead, async (req, res) => {
  const { name } = req.params
  const { ref1, ref2 = 'HEAD' } = req.query

  if (!ref1) return res.status(400).json({ error: 'ref1 is required' })
  // The refs went into a shell string, so a crafted ref ran commands. Accept
  // only commit hashes (as /shadow/source does) and HEAD, and call git
  // without a shell.
  const refPattern = /^(?:[0-9a-f]{7,40}|HEAD)$/i
  if (![ref1, ref2].every(r => typeof r === 'string' && refPattern.test(r))) {
    return res.status(400).json({ error: `ref1/ref2 must be commit hashes or HEAD; got ref1=${JSON.stringify(ref1)} ref2=${JSON.stringify(ref2)}` })
  }

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const repoDir = getShadowRepoDir(name)
  if (!await pathExists(join(repoDir, '.git'))) {
    return res.status(400).json({ error: 'Shadow repo not initialized for this project' })
  }

  try {
    res.json({ diff: await shadowDiff(repoDir, ref1, ref2), ref1, ref2 })
  } catch (e) {
    if (e.tooLarge) return res.status(422).json(e.tooLarge)
    res.status(500).json({ error: `shadow diff failed: ${e.message}` })
  }
})

export const SHADOW_DIFF_MAX_BYTES = 10 * 1024 * 1024

/**
 * The text diff between two shadow refs, or an error carrying `tooLarge` when
 * it exceeds `maxBytes`. The same request will exceed the limit every time,
 * so the refusal says so and carries the size of the change -- files,
 * insertions, deletions and the largest files -- read from git's numstat.
 */
export async function shadowDiff(repoDir, ref1, ref2, { maxBytes = SHADOW_DIFF_MAX_BYTES } = {}) {
  try {
    const { stdout } = await execFileAsync('git', ['diff', ref1, ref2], { cwd: repoDir, timeout: 15000, maxBuffer: maxBytes })
    return stdout
  } catch (e) {
    if (e?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw e
    const { stdout } = await execFileAsync('git', ['diff', '--numstat', ref1, ref2], { cwd: repoDir, timeout: 15000, maxBuffer: 64 * 1024 * 1024 })
    const files = stdout.split('\n').filter(Boolean).map(line => {
      const [added, deleted, ...path] = line.split('\t')
      const binary = added === '-'
      return { path: path.join('\t'), added: binary ? null : Number(added), deleted: binary ? null : Number(deleted), binary }
    })
    const lines = f => (f.added || 0) + (f.deleted || 0)
    const err = new Error('diff too large')
    err.tooLarge = {
      error: 'diff too large',
      detail: `git diff ${ref1} ${ref2} exceeds ${maxBytes} bytes; this request will fail the same way on every retry`,
      ref1, ref2, limitBytes: maxBytes, retryable: false,
      files: files.length,
      insertions: files.reduce((n, f) => n + (f.added || 0), 0),
      deletions: files.reduce((n, f) => n + (f.deleted || 0), 0),
      binaryFiles: files.filter(f => f.binary).length,
      largest: [...files].sort((a, b) => lines(b) - lines(a)).slice(0, 10),
    }
    throw err
  }
}

/**
 * GET /shadow/bridge?from=<hash>&to=<hash> — the builds between two versions,
 * oldest first, each with the files it changed and who changed them.
 *
 * This is the edit bridge's one read. It answers a question `/shadow` cannot:
 * that route walks back from the tip by a count and has no cursor, by a
 * decision written into it, so it can say what the recent builds are and never
 * what happened between two chosen ones.
 *
 * Provenance is joined here rather than shipped as a second resource because
 * the join is a server fact: neither repository records an author. A shadow
 * commit says `Build at <time>`; the daemon's revision commit says `tlda
 * project revision`; the git author is whoever's identity the machine holds.
 * The only record of who edited a file is the activity event the daemon
 * stamps with the project and the project-relative path.
 *
 * A build with no matching activity returns an empty `editors` array and is a
 * perfectly ordinary build -- edits predating the event store, edits made by a
 * person outside a bound checkout, and edits whose path the daemon could not
 * resolve all land there. It is not an error and it must not be presented as
 * one. Nothing here infers an author it was not told.
 */
router.get('/shadow/bridge', requireRead, async (req, res) => {
  const { name } = req.params
  const from = String(req.query.from || '')
  const to = String(req.query.to || '')

  if (!from || !to) return res.status(400).json({ error: 'from and to are required' })

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    // Both endpoints are resolved BEFORE the range is walked, and not
    // concurrently with it. Run together, an unknown ref makes `git log`
    // throw first and the caller gets a 500 quoting a git command line
    // instead of being told which version does not exist -- measured on a
    // running server, which is the only place the ordering shows.
    const fromTime = await versionTimestamp(name, from)
    if (fromTime === null) return res.status(404).json({ error: `Unknown version: ${from}` })
    if (await versionTimestamp(name, to) === null) {
      return res.status(404).json({ error: `Unknown version: ${to}` })
    }
    const builds = await listVersionRange(name, from, to)

    // One store read for the whole interval, attributed below. Per-build reads
    // would be one query per build, and a bridge over a busy week is hundreds.
    //
    // The window is the earliest and latest time in the range rather than its
    // first and last entries, because commit order is topological and commit
    // TIME need not agree with it -- a clock adjustment on the box, or a
    // rebuilt history, is enough. Taking the ends on faith produced a window
    // that started after it finished, which is not an error anywhere: the
    // query is simply empty and every build truthfully reports no author.
    // Silent, and indistinguishable from a project no agent has touched.
    const fleetStore = req.app.locals.fleetStore
    const times = [fromTime, ...builds.map(build => build.timestamp)]
    const activity = fleetStore
      ? await fleetStore.listSourceEditActivity({
        project: name,
        sinceMs: Math.min(...times),
        untilMs: Math.max(...times),
      })
      : []

    // The attribution itself lives in edit-bridge-attribution.mjs and is
    // pinned by tests there. It is the only step of this route that decides
    // rather than reads, so it is the only part that can be confidently wrong.
    const withEditors = attributeEditsToBuilds(builds, editsFromActivity(activity))

    // Cards name agents, never fleet ids -- a friendly name is the pointer and
    // the id is the address. Looked up by the ids actually present, which is a
    // handful, rather than by reading the whole roster.
    const editorIds = [...new Set(withEditors.flatMap(b => b.editors.map(e => e.agentId)).filter(Boolean))]
    const agents = editorIds.length && fleetStore ? await fleetStore.getAgentsByIds(editorIds) : []
    const nameById = new Map(agents.map(agent => [agent.id, agent.friendly_name || null]))

    res.json({
      project: name,
      from,
      to,
      fromTimestamp: fromTime,
      builds: withEditors.map(({ patch, ...build }) => ({
        ...build,
        // What the edit DID, which is the question the card is named for. The
        // patch itself is not sent: the card shows the prose that changed, and
        // shipping every build's full diff to render a two-line excerpt is the
        // payload doing the opposite of what §11's "visually compact" asks.
        change: summarizeChange(patch),
        editors: build.editors.map(editor => ({
          ...editor,
          name: nameById.get(editor.agentId) || null,
        })),
      })),
    })
  } catch (e) {
    res.status(500).json({ error: `shadow bridge failed: ${e.message}` })
  }
})

/**
 * POST /shadow/bridge/annotate — write a note on one build of a bridge.
 *
 * The spec's §14: an agent reads an interval and annotates it -- groups edits,
 * summarises a run, flags a likely mistake -- without touching the document.
 * That is how the cheap organisational work in §1 is supposed to get done, and
 * until this existed only a person clicking in a browser could record anything.
 *
 * It writes the same card a person writes on, found by the same id, so an
 * agent's note and a reader's note are one object rather than two surfaces
 * that have to be reconciled. Writing while the bridge is closed is normal:
 * the card is created, and opening the bridge later finds it and keeps it.
 *
 * `author` is required and is not decoration. A card where an agent's guess
 * and a person's judgement look identical is lying about the one thing it
 * exists to say, which is the same rule as never inventing an author for a
 * build.
 */
router.post('/shadow/bridge/annotate', requireOperatorWrite, async (req, res) => {
  const { name } = req.params
  const hash = String(req.body?.hash || '')
  const note = String(req.body?.note ?? '')
  const author = String(req.body?.author || '').trim()

  if (!/^[0-9a-f]{7,40}$/i.test(hash)) {
    return res.status(400).json({ error: 'hash must be a Git commit hash' })
  }
  if (!author) return res.status(400).json({ error: 'author is required — an unsigned note is not one' })

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  // The build has to exist, or the note is about nothing. Cheap, and it stops
  // a typo becoming a card nobody can explain.
  if (await versionTimestamp(name, hash) === null) {
    return res.status(404).json({ error: `Unknown version: ${hash}` })
  }

  const hash7 = hash.slice(0, 7)
  const shapeId = `shape:edit-card-${hash7}`
  try {
    await upsertShape(`doc-${name}`, shapeId, (current) => {
      const base = current || {
        id: shapeId,
        typeName: 'shape',
        type: 'edit-card',
        x: 0,
        y: 0,
        rotation: 0,
        index: 'a1',
        parentId: 'page:page',
        isLocked: false,
        opacity: 1,
        meta: {},
        props: {
          w: EDIT_CARD_W, h: EDIT_CARD_H, hash, timestamp: 0,
          filesJson: '[]', editorsJson: '[]', note: '', noteAuthor: '',
        },
      }
      // Only the note and its author. Everything else on the card is what the
      // bridge read from history, and an annotator does not get to change it.
      return { ...base, props: { ...base.props, note, noteAuthor: note.trim() ? author : '' } }
    })
    res.json({ ok: true, project: name, hash, shapeId, author })
  } catch (e) {
    res.status(500).json({ error: `annotate failed: ${e.message}` })
  }
})

/**
 * GET /shadow/source?version=<hash>&file=<project-relative-path>
 * Read one source file from the per-project Git history.
 */
router.get('/shadow/source', requireRead, async (req, res) => {
  const { name } = req.params
  const version = String(req.query.version || '')
  const file = String(req.query.file || '')

  if (!/^[0-9a-f]{7,40}$/i.test(version)) {
    return res.status(400).json({ error: 'version must be a Git commit hash' })
  }
  if (!file) return res.status(400).json({ error: 'file is required' })

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    validateSourceFilePath(name, file)
  } catch (e) {
    return res.status(400).json({ error: e.message })
  }

  try {
    const { repoDir, input, revision, sourceRevision = revision, timestamp, producerAcceptSeq } = await historicalRenderInput(name, version)
    const { stdout } = await execFileAsync(
      'git',
      ['show', `${input}:${file}`],
      { cwd: repoDir, encoding: 'utf8', timeout: 10000, maxBuffer: 20 * 1024 * 1024 },
    )
    res.json({ project: name, version, sourceRevision, input, ...(producerAcceptSeq && { producerAcceptSeq }), timestamp, file, content: stdout })
  } catch (e) {
    res.status(404).json({ error: `Could not read ${file} at ${version}: ${e.message}` })
  }
})

/**
 * GET /shadow/:hash7/quarto?root=<root> — render a Quarto root as it was at a
 * shadow version (once; cached), and say where the page is served. The compare
 * view calls this before pointing a frame at the page, so the wait is a
 * request it can show as loading rather than a blank frame.
 */
router.get('/shadow/:hash7/quarto', requireRead, async (req, res) => {
  const { name, hash7 } = req.params
  const root = String(req.query.root || '')
  if (!/^[0-9a-f]{7,40}$/i.test(hash7)) return res.status(400).json({ error: 'version must be a commit hash' })
  if (!root) return res.status(400).json({ error: 'root is required' })
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  try {
    validateSourceFilePath(name, root)
  } catch (e) {
    return res.status(400).json({ error: e.message })
  }
  try {
    const { ensureHistoricalPage } = await import('../lib/historical-page.mjs')
    const fleetStore = req.app?.locals?.fleetStore
    const resolveAgentNames = fleetStore ? () => fleetStore.getAgentDisplayNames() : null
    const { page } = await ensureHistoricalPage(name, hash7, root, console.log, { resolveAgentNames })
    res.json({ hash7, root, page, url: `/docs/${encodeURIComponent(name)}/history/shadow-${hash7}/quarto/${page}` })
  } catch (e) {
    res.status(422).json({ error: `Version ${hash7} of ${root} did not render: ${e.message}` })
  }
})

/**
 * GET /shadow/:hash7/lookup — SyncTeX lookup table for a shadow version.
 * Returns the lookup.json if compiled with synctex, 404 if not available.
 */
router.get('/shadow/:hash7/lookup', requireRead, async (req, res) => {
  const { name, hash7 } = req.params

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  // Use the ensure system: chains lookup → synctex → DVI → source.
  const texBase = defaultTexTarget(project)?.texBase || 'main'
  const ctx = historicalCtx(name, hash7, texBase)
  ensure(ctx, `${texBase}-lookup.json`)
    .then(async lookupPath => {
      const data = await readFile(lookupPath, 'utf8')
      res.setHeader('Content-Type', 'application/json')
      res.send(data)
    })
    .catch(e => {
      console.warn(`[history] lookup build failed (${name}@${hash7}):`, e.message)
      res.status(404).json({ error: 'Lookup not available', detail: e.message })
    })
})

const metaNoticeExpiry = new Map()

function metaFailure(req, res, status, error) {
  const { name, hash7 } = req.params
  const now = Date.now()
  const observedAt = new Date(now).toISOString()
  const text = `[history] GET /api/projects/${name}/history/shadow/${hash7}/meta returned HTTP ${status} at ${observedAt}. ${error}`
  console.error(text)

  // Keep every failure in the server log. A repeatedly opened link only
  // needs one on-call notice per six hours. Entries expire in insertion order.
  for (const [key, expiry] of metaNoticeExpiry) {
    if (expiry > now) break
    metaNoticeExpiry.delete(key)
  }
  const key = JSON.stringify([name, hash7, status])
  const notify = req.app?.locals?.tellAppLane
  if (notify && !metaNoticeExpiry.has(key)) {
    metaNoticeExpiry.set(key, now + 6 * 60 * 60 * 1000)
    void tellAppLaneSafely(notify, text, { type: 'history_meta_error', project: name, hash7, status, error, observedAt })
  }
  return res.status(status).json({ error })
}

/**
 * GET /shadow/:hash7/meta — Page count and compile status for a shadow version.
 * Projects with a per-target build record get measured per-target counts:
 * { pages, targets: [{ texBase, pages }], hash7, compiledAt }, with pages the
 * sum across targets. Anything else keeps the legacy scalar behavior below.
 */
router.get('/shadow/:hash7/meta', requireRead, async (req, res) => {
  try {
    return await shadowMeta(req, res)
  } catch (error) {
    return metaFailure(req, res, 500, error.message)
  }
})

async function shadowMeta(req, res) {
  const { name, hash7 } = req.params

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const shadowDir = join(projectDir(name), 'history', `shadow-${hash7}`)
  const liveTargets = Array.isArray(project.targets) ? project.targets.filter(t => t?.texBase) : []

  // Every live-record target gets its historical count measured: sidecars
  // when present, otherwise the sidecar ensure-recipe (which backfills from
  // the existing DVI's postamble, or compiles first when no DVI exists).
  // A document added later has no pages in this revision. The historical root
  // resolver distinguishes that absence (after following renames) from an
  // unreadable history or failed compile, which must still fail loudly.
  if (liveTargets.length > 0) {
    // Compile missing targets concurrently so multi-target manuscripts (e.g.
    // manuscript + supplement + appendices) do not serialize full TeX compiles
    // while the history column sits waiting for /meta.
    const results = await Promise.all(liveTargets.map(async (t) => {
      const ctx = { ...historicalCtx(name, hash7, t.texBase), shown: true }
      let sidecar = await readJsonOr(join(shadowDir, `${t.texBase}.meta.json`), null)
      const counted = Number.isInteger(sidecar?.pages) && sidecar.pages > 0
      if (!counted || !historicalCompileCurrent(ctx)) {
        try {
          await ensure(ctx, `${t.texBase}.meta.json`)
        } catch (e) {
          if (e.code === 'HISTORICAL_DOCUMENT_ABSENT') return { absent: true }
          if (!counted) return { error: `Historical build failed for target ${t.texBase}: ${e.message}` }
          // The compile it already had still shows, pages and count together.
          console.error(`[history] ${name}@${hash7} ${t.texBase} could not be compiled again, showing its earlier compile: ${e.message}`)
        }
        sidecar = await readJsonOr(join(shadowDir, `${t.texBase}.meta.json`), null)
      }
      if (!sidecar || !Number.isInteger(sidecar.pages) || sidecar.pages < 1) {
        return { error: `No measured historical page count for target ${t.texBase}` }
      }
      // Labels as this revision compiled them; null for a version whose
      // sidecar predates their recording (not today's labels in their place).
      return {
        target: { texBase: t.texBase, pages: sidecar.pages, labels: Array.isArray(sidecar.labels) ? sidecar.labels : null },
      }
    }))
    const failed = results.find(r => r.error)
    if (failed) return metaFailure(req, res, 500, failed.error)
    const targets = results.filter(r => r.target).map(r => r.target)
    if (targets.length === 0) {
      let selected
      try {
        selected = await historicalRenderInput(name, hash7)
      } catch (error) {
        return metaFailure(req, res, 409, error.message)
      }
      if (!selected.named) {
        const roots = liveTargets.map(t => t.mainFile).join(', ')
        return metaFailure(req, res, 409,
          `Historical version ${hash7} cannot be rendered because the recorded snapshot contains none of this project's document roots (${roots}).`)
      }
      return res.status(404).json({ error: `No selected document root in the verified build input ${selected.input} for ${name}@${hash7}` })
    }
    const total = targets.reduce((sum, t) => sum + t.pages, 0)
    return res.json({ pages: total, targets, hash7, compiledAt: Date.now() })
  }

  const metaPath = join(shadowDir, 'meta.json')
  if (await pathExists(metaPath)) {
    const meta = await readJsonOr(metaPath, null)
    if (meta) return res.json(meta)
  }

  // Not yet compiled — check if cached SVGs exist (older entries from cacheSvgSnapshot)
  const svgDir = join(projectDir(name), 'history', `shadow-${hash7}`)
  if (await pathExists(svgDir)) {
    const svgs = (await readdir(svgDir)).filter(f => /page-\d+\.svg$/.test(f))
    if (svgs.length > 0) {
      return res.json({ pages: svgs.length, hash7, compiledAt: null })
    }
  }

  res.json({ pages: null, hash7 })
}

const BUILT_SAVES_PAGE_SIZE = 24

router.get('/built-saves', requireRead, async (req, res) => {
  const { name } = req.params
  const beforeRevision = req.query.before ?? null
  if (beforeRevision !== null && (typeof beforeRevision !== 'string' || !/^[a-f0-9]{7,64}$/i.test(beforeRevision))) {
    return res.status(400).json({ error: 'The save cursor must be a source revision' })
  }
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  try {
    const lifecycle = await sourceLifecycleStore(name, { existingProject: project })
    const saves = builtSavesOf(name, lifecycle.listRevisionLifecycles(name), {
      beforeRevision,
      limit: BUILT_SAVES_PAGE_SIZE + 1,
    })
    const nextBefore = saves.length > BUILT_SAVES_PAGE_SIZE ? saves[BUILT_SAVES_PAGE_SIZE - 1].sourceRevision : null
    res.set('Cache-Control', 'no-store')
    res.json({ builtSaves: saves.slice(0, BUILT_SAVES_PAGE_SIZE), nextBefore })
  } catch (error) {
    res.status(503).json({ error: `Accepted save history unavailable for ${name}: ${error.message}` })
  }
})

/**
 * GET /shadow — List shadow repo versions, optionally before a known version.
 * ?timestamp=<unix_ms> — find the version active at that time.
 * ?limit=<n> — max entries (default 20).
 */
router.get('/shadow', requireRead, async (req, res) => {
  const { name } = req.params
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  const ts = req.query.timestamp ? parseInt(req.query.timestamp, 10) : null
  const limit = parseInt(req.query.limit, 10) || 20
  const before = req.query.before ?? null
  if (before !== null && (typeof before !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(before))) {
    return res.status(400).json({ error: 'The version cursor must be a full shadow hash' })
  }

  try {
    if (ts) {
      const version = await versionAt(name, ts)
      res.json({ version })
    } else {
      // Ask for one more than we will return, so overflow is known without a
      // second count. `versions` is unchanged — the extra row is dropped here.
      // Length alone cannot prove exhaustion, because listVersions filters the
      // init commit out after its own limit, so only a strict overshoot is
      // treated as "there is more".
      const probed = await listVersions(name, { limit: limit + 1, before })
      const paged = probed.length > limit
      const versions = paged ? probed.slice(0, limit) : probed
      const nextBefore = paged ? versions.at(-1)?.hash ?? null : null
      res.json({
        versions,
        page_limited: paged,
        nextBefore,
        pagination: announcePageJson({
          shown: versions.length,
          total: paged ? null : versions.length,
          noun: 'version',
          nextCursor: nextBefore,
          nextCall: nextBefore ? `GET ?limit=${limit}&before=${nextBefore}` : null,
        }),
      })
    }
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /version-index — every build, and the versions from before the first, for the history scrubber,
 * which goes through them one at a time and looks them up without asking again.
 */
router.get('/version-index', requireRead, async (req, res) => {
  const { name } = req.params
  if (!await readProject(name)) return res.status(404).json({ error: 'Project not found' })
  try {
    res.set('Cache-Control', 'no-store')
    res.json(await versionIndex(name))
  } catch (e) {
    res.status(503).json({ error: `Versions unavailable for ${name}: ${e.message}` })
  }
})

/**
 * GET /checkout-tags — the Git tags in the project's linked checkout, and the
 * version each is of. Asked of the machine that has the checkout, so it can
 * be unavailable when the rest of the history is not.
 */
router.get('/checkout-tags', requireRead, async (req, res) => {
  const { name } = req.params
  if (!await readProject(name)) return res.status(404).json({ error: 'Project not found' })
  res.set('Cache-Control', 'no-store')
  try {
    const answer = await req.app.locals.sendProjectSourceDaemon(name, 'project-git-remote', { operation: 'checkout-tags' })
    await req.app.locals.linkedVersions?.listed(name, answer)
    res.json({ tags: await versionsOfTags(name, answer.tags) })
  } catch (e) {
    // A project written in the browser has no checkout, so no tags of its own.
    if (e.code === 'NO_CHECKOUT') return res.json({ tags: [] })
    res.status(503).json({ error: `The tags in this project's checkout couldn't be read: ${e.message}` })
  }
})

/**
 * GET /version-called?name=<tag> — the version a Git tag in the project's
 * checkout is of (lib/linked-versions.mjs). One that a message linked to was
 * looked up when it was sent; otherwise the machine with the checkout is asked.
 */
router.get('/version-called', requireRead, async (req, res) => {
  const { name } = req.params
  if (!await readProject(name)) return res.status(404).json({ error: 'Project not found' })
  const tag = String(req.query.name || ''), linked = req.app.locals.linkedVersions
  res.set('Cache-Control', 'no-store')
  const none = why => res.status(404).json({ error: `${name} has no version “${tag}”: ${why}` })
  try {
    const version = linked.known(name, tag) ?? await linked.find(name, tag)
    if (!version) return none('its checkout has no Git tag called that.')
    res.json({ version })
  } catch (e) {
    if (e.code === 'NO_CHECKOUT') return none('it has no linked checkout, so no Git tags.')
    res.status(503).json({ error: `The version “${tag}” couldn't be had from the checkout: ${e.message}` })
  }
})

/**
 * GET /source-revisions?limit=<n> — the project's accepted source revisions,
 * newest first, as the same `{ hash, timestamp, message }` rows `/shadow`
 * returns for builds.
 *
 * **The scrubber's own list cannot answer this.** `/shadow` lists builds, and
 * a project's builds begin when it was linked, so on `bregman-duality` that
 * list reaches 2026-10-31 and the manuscript it was assembled from, written
 * from April onward, is not in it at all. This route reads the accepted source
 * history instead, which is the one that goes back as far as the writing does.
 *
 * Ancestry of the accepted head, so every row named here is a revision the
 * comparison routes will accept: `/source-changes` admits only revisions in
 * the accepted history, and `historicalRepoDir` extracts from the same
 * repository this walks.
 */
router.get('/source-revisions', requireRead, async (req, res) => {
  const { name } = req.params
  if (!await readProject(name)) return res.status(404).json({ error: 'Project not found' })
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 2000)
  try {
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    const head = await git.head(name)
    if (!head) return res.json({ versions: [], head: null })
    const { stdout } = await execFileAsync(
      'git',
      ['--git-dir', git.gitDir, 'log', '--format=%H %at %s', '-n', String(limit), head],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 10 * 1024 * 1024 },
    )
    const versions = stdout.trim().split('\n').filter(Boolean).map(line => {
      const [hash, unixTime, ...messageParts] = line.split(' ')
      return { hash, timestamp: parseInt(unixTime, 10) * 1000, message: messageParts.join(' ') }
    })
    res.set('Cache-Control', 'no-store')
    res.json({ versions, head })
  } catch (e) {
    res.status(503).json({ error: `Source revisions unavailable for ${name}: ${e.message}` })
  }
})

/**
 * GET /shadow/at?time=<string> — Find version at a time string.
 * time can be ISO, unix ms, or relative like "20 minutes ago".
 */
router.get('/shadow/at', requireRead, async (req, res) => {
  const { name } = req.params
  const { time } = req.query
  if (!time) return res.status(400).json({ error: 'time is required' })

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    // If time is a pure number string, treat as unix milliseconds so git
    // doesn't interpret it as a literal year-58000 date string.
    const parsedTime = /^\d+$/.test(time) ? parseInt(time, 10) : time
    const version = await versionAt(name, parsedTime)
    res.json({ version })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * POST /shadow/:ref/checkout — Restore source at a shadow repo ref.
 * Extracts source from shadow repo, copies to project source dir, triggers a build.
 */
router.post('/shadow/:ref/checkout', requireOperatorWrite, async (req, res) => {
  const { name, ref } = req.params
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    const tmpDir = await checkoutSource(name, ref)
    await submitHistorySnapshot(req, name, tmpDir)
    await rm(tmpDir, { recursive: true, force: true })

    // Tell the viewer it's showing a pinned old version (cleared when daemon pushes fresh files)
    broadcastSignal(`doc-${name}`, 'signal:view-pin', { ref: ref.slice(0, 7), timestamp: Date.now() })

    res.json({ ok: true, ref, message: `Source restored to ${ref.slice(0, 7)}, build triggered` })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * POST /shadow/:ref/revert — Permanent revert.
 * Like /checkout but ALSO writes to the author's working copy (project.sourceDir)
 * so the watcher picks up the restored files and doesn't overwrite them on next edit.
 * Destructive: overwrites any uncommitted changes in project.sourceDir.
 */
router.post('/shadow/:ref/revert', requireOperatorWrite, async (req, res) => {
  const { name, ref } = req.params
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    const tmpDir = await checkoutSource(name, ref)
    const authorDir = project.sourceDir

    // Also write to author's working copy — this is what makes revert permanent
    const authorDirExists = !!(authorDir && await pathExists(authorDir))
    if (authorDirExists) {
      for (const entry of await readdir(tmpDir)) {
        if (entry === '.gitignore') continue
        const dest = join(authorDir, entry)
        await cp(join(tmpDir, entry), dest, { recursive: true })
      }
    }

    await submitHistorySnapshot(req, name, tmpDir)
    await rm(tmpDir, { recursive: true, force: true })

    res.json({
      ok: true,
      ref,
      author_dir_updated: authorDirExists,
      message: `Reverted to ${ref.slice(0, 7)} — server source + author working copy updated, build triggered`,
    })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * Source-relative path for a synctex-recorded input, or null when the
 * recorded path cannot be mapped. Distinct inputs resolve to distinct files;
 * nothing stands in for one that doesn't map.
 *
 * A synctex records the absolute path of each input AT BUILD TIME. Builds
 * run in an ephemeral instance directory, so that path is usually gone later.
 *
 * The mapping is the instance layout itself (build-instance.mjs):
 * instances are mkdtemp'd under a stable `tlda-build-instance-` prefix
 * and assemble `<instance>/<name>/source/<tree>`, so the tail after
 * `/<name>/source/` is the source-relative path. In-place builds record
 * source-dir paths, which map by prefix strip. Anything else — including
 * relative inputs, whose relativeness the synctex parse already destroyed
 * by resolving against the server CWD — is unmappable and returns null.
 */
export function synctexInputToRel(hitFileAbsolute, srcDir) {
  // Path-boundary prefix: a sibling whose name merely begins with the same
  // text (source-evil/, source2/) is not inside the project source.
  const root = srcDir.endsWith('/') ? srcDir : srcDir + '/'
  if (hitFileAbsolute && hitFileAbsolute.startsWith(root)) {
    return hitFileAbsolute.slice(root.length)
  }
  const m = hitFileAbsolute && hitFileAbsolute.match(/\/tlda-build-instance-[^/]*\/[^/]+\/source\/(.+)$/)
  if (m) {
    const segs = m[1].split('/').filter(seg => seg && seg !== '.')
    if (segs.length > 0 && !segs.some(seg => seg === '..')) return segs.join('/')
  }
  return null
}

/**
 * Measured historical page count for one target: its sidecar when present,
 * otherwise the sidecar ensure-recipe (DVI-postamble backfill, or compile
 * first when no DVI exists). Throws with target context when the
 * measurement fails; returns zero when the root did not exist, and null
 * only when an existing target has no measured count.
 */
async function _historicalTargetPages(name, hash7, texBase) {
  const shadowDir = join(projectDir(name), 'history', `shadow-${hash7}`)
  const sidecarPath = join(shadowDir, `${texBase}.meta.json`)
  let sidecar = await readJsonOr(sidecarPath, null)
  if (!sidecar || !Number.isInteger(sidecar.pages) || sidecar.pages < 1) {
    try {
      await ensure(historicalCtx(name, hash7, texBase), `${texBase}.meta.json`)
    } catch (e) {
      if (e.code === 'HISTORICAL_DOCUMENT_ABSENT') return 0
      throw new Error(`Historical build failed for target ${texBase}: ${e.message}`)
    }
    sidecar = await readJsonOr(sidecarPath, null)
  }
  if (!sidecar || !Number.isInteger(sidecar.pages) || sidecar.pages < 1) return null
  return sidecar.pages
}

function recordedRelativePath(path, srcDir, name) {
  if (!path) return null
  if (path.includes('/tlda-build-instance-') && !path.includes('/' + name + '/source/')) return null
  return synctexInputToRel(path, srcDir)
}

function exactInputId(map, file, srcDir, name) {
  const ids = [...(map?.recordedInputMap ?? [])]
    .filter(([, path]) => recordedRelativePath(path, srcDir, name) === file)
  return ids.length === 1 ? ids[0][0] : null
}

async function publishedTexInput(name, occurrence) {
  const stamp = readPublishedAcceptSeq(outputDir(name))
  if (!Number.isSafeInteger(stamp) || stamp < 1 || stamp !== occurrence?.acceptSeq) {
    throw new Error('displayed acceptance does not match the published build stamp')
  }
  const sentinel = await getRecord(`doc-${name}`, 'shape:doc-version--sentinel')
  const props = sentinel?.props
  if (sentinel?.type !== 'doc-version' || !/^[0-9a-f]{40}$/.test(props?.sourceRevision ?? '') ||
      !Number.isFinite(props.buildReadyAt) ||
      ['sourceRevision', 'commitHash', 'acceptSeq', 'buildReadyAt'].some(key => props[key] !== occurrence[key])) {
    throw new Error('displayed acceptance does not identify the published source occurrence')
  }
  return historicalRenderInput(name, props.sourceRevision)
}

// The ribbon names a position on a target-local page. ref names a declaration
// in that target's source. Both must agree with the same published map.
async function verifiedPassage(name, q, sendDaemon) {
  if (!isPassagePreview(name)) {
    return { status: 404, error: 'Passage history is limited to the selected preview project' }
  }
  const project = await readProject(name)
  const target = project?.targets?.find(t => t.texBase === q.target)
  if (!target?.mainFile || !/^[^/\\]+$/.test(target.texBase)) return { status: 400, error: 'Unknown TeX target' }
  const { texBase, mainFile } = target
  const dir = outputDir(name)
  const fromPage = q.page !== undefined
  try {
    const map = await readJsonOr(join(dir, `${texBase}-source-map.json`), null)
    const p = map?.publication
    if (!p || p.project !== name || p.root !== mainFile || p.target !== texBase ||
        p.sourceRevision !== q.sourceRevision || p.acceptSeq !== Number(q.acceptSeq) ||
        p.acceptSeq !== readPublishedAcceptSeq(dir) || (!fromPage && p.input !== q.input)) {
      return { status: 409, error: `The published ${texBase} source map does not match revision ${q.sourceRevision} and build ${q.acceptSeq}` }
    }
    const occurrence = fromPage
      ? { sourceRevision: q.sourceRevision, commitHash: q.commitHash, acceptSeq: p.acceptSeq, buildReadyAt: Number(q.buildReadyAt) }
      : (await getRecord(`doc-${name}`, 'shape:doc-version--sentinel'))?.props
    const produced = await publishedTexInput(name, occurrence)
    if (produced.input !== p.input || produced.sourceRevision !== p.sourceRevision) {
      return { status: 409, error: 'The published map and rendered input differ' }
    }
    let file = q.file, line = Number(q.line), pageHash, tiedLines = []
    if (fromPage) {
      const page = Number(q.page), y = Number(q.y)
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isFinite(y)) return { status: 400, error: 'Invalid paper position' }
      // The running head above the text block can inherit a source line
      // from the next page when TeX ships this page out.
      const rows = (map.pages[page] || []).filter(row => row.y >= 0)
      const distance = Math.min(...rows.map(row => Math.abs(row.y - y)))
      // SyncTeX records baselines. Do not attribute blank margins or large
      // gaps to whichever passage happens to be the nearest on the page.
      if (distance > 10) return { status: 422, error: `No nearby source line on ${texBase} page ${page}` }
      const hits = rows.filter(row => Math.abs(row.y - y) <= distance + 0.001)
      if (hits.some(row => row.file !== hits[0].file)) return { status: 422, error: `Ambiguous source files on ${texBase} page ${page}` }
      ;({ file, line } = hits[0])
      tiedLines = hits.slice(1).map(row => row.line)
      const bytes = await readFile(join(dir, `${texBase}-page-${page}.svg`))
      pageHash = createHash('sha256').update(bytes).digest('hex')
    } else if (file !== mainFile && !Object.values(map.pages).some(rows => rows.some(row => row.file === file))) {
      return { status: 422, error: `Source file is absent from the ${texBase} map` }
    }
    if (typeof file !== 'string' || !file.endsWith('.tex') || !Number.isSafeInteger(line) || line < 1) {
      return { status: 422, error: 'No TeX line at this position' }
    }
    validateSourceFilePath(name, file)
    const git = await (await sourceLifecycleStore(name)).gitRepository()
    const { message } = await git.readCommitMeta(p.sourceRevision)
    const revision = parseSourceCommitTrailer(message)
    const bytes = (await git.readRevisionFiles(p.input, [file])).get(file)
    if (!bytes) return { status: 422, error: `${file} is absent from build input ${p.input}` }
    if (!revision && !(await git.readRevisionFiles(p.sourceRevision, [file])).get(file)?.equals(bytes)) {
      return { status: 409, error: `${file} at accepted revision ${p.sourceRevision} differs from the build input ${p.input}` }
    }
    const fileHash = createHash('sha256').update(bytes).digest('hex')
    const result = await sendDaemon(name, 'project-git-remote', {
      operation: 'passage-history', revision, ...(!revision && { adoptedRevision: p.sourceRevision }), file, line, fileHash, tiedLines,
    })
    const matches = revision ? result?.revision === revision
      : result?.adoptedRevision === p.sourceRevision && /^[0-9a-f]{40}$/.test(result.revision)
    if (!matches || result.fileHash !== fileHash || result.file !== file || result.line !== line ||
        readPublishedAcceptSeq(dir) !== p.acceptSeq) {
      return { status: 409, error: `Passage history no longer matches ${file} at build ${p.acceptSeq}` }
    }
    // Old marks have no authenticated reviewer or target. Even an exact
    // path and commit match can only be reported as an unverified mark.
    const ribbon = await getRecord(`doc-${name}`, 'shape:understanding-ribbon')
    const segments = JSON.parse(ribbon?.props?.segments || '[]')
    const marks = segments.filter(s => s.startFile === file && s.endFile === file &&
      s.approvedAtCommit === occurrence.commitHash && s.startLine <= line && line <= s.endLine)
      .map(s => ({ status: s.status, stale: !!s.stale, reportedBy: s.checkedByName || s.checkedById || null }))
    const locks = (project.texSectionLocks ?? []).filter(lock => lock.file === file)
    return { project: name, target: texBase, root: mainFile, sourceRevision: p.sourceRevision,
      input: p.input, acceptSeq: p.acceptSeq, pageHash, ...result,
      ...passageSection(bytes.toString('utf8'), line, tiedLines, locks),
      revisionActor: parseActorTrailers(message), review: { state: 'unknown', unverifiedMarks: marks } }
  } catch (error) {
    return { status: 422, error: `Passage unavailable for ${texBase} at build ${q.acceptSeq}: ${error.message}` }
  }
}

// Bind the layout to the accepted build here and to the displayed SVG
// bytes in the reader. A pending build still permits source-only review.
async function addPaperSuggestions(name, project, lifecycle, git, file, bytes, result, res, retry) {
  const dir = outputDir(name)
  const stamp = readPublishedAcceptSeq(dir)
  if (retry && retry.build !== stamp) return
  if (!await reviewMatchesBuild({
    git, lifecycles: lifecycle.listRevisionLifecycles(name), stamp, file, revision: result.revision, bytes,
  })) return
  const targets = []
  for (const target of project.targets?.length ? project.targets : [defaultTexTarget(project)]) {
    if (!target?.mainFile || !target.texBase || /[/\\]/.test(target.texBase)) continue
    if (retry && target.texBase !== retry.texBase) continue
    const map = await loadSynctex(name, target.texBase)
    const id = exactInputId(map, file, getSourceDir(name), name)
    if (id != null) targets.push({ texBase: target.texBase, records: map.records.filter(r => r.inputId === id) })
  }
  if (!targets.length || res.destroyed) return
  const text = bytes.toString('utf8').replace(/\r\n?/g, '\n')
  const groups = await new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../lib/prose-placement-worker.mjs', import.meta.url), {
      workerData: { dir, targets, text, spans: result.spans, retry },
    })
    const stop = () => { void worker.terminate() }
    const timer = setTimeout(stop, 30_000)
    res.once('close', stop)
    worker.once('message', resolve)
    worker.once('error', reject)
    worker.once('exit', code => {
      clearTimeout(timer)
      res.off('close', stop)
      reject(new Error('Prose placement worker exited without results, code ' + code))
    })
  })
  if (await git.head(name) !== result.revision || readPublishedAcceptSeq(dir) !== stamp) return
  result.paperBuild = stamp
  for (const [i, span] of result.spans.entries()) {
    const { paper, pendingPaper } = groups[i]
    span.paper = paper
    if (pendingPaper.length) span.pendingPaper = pendingPaper
  }
}

export function proseOriginReader(req) {
  return async (project, revision) => {
    if (!may(req.identity, { type: 'project', name: project }, 'read')) return null
    const store = req.app.locals.classroomStore
    if (store) {
      const resolvePrincipal = req.app.locals.resolveClassroomPrincipal || classroomPrincipal
      const access = store.documentAccess(project, resolvePrincipal(req, store))
      if (access.restricted && !access.allowed) return null
    }
    const lifecycle = await sourceLifecycleStore(project)
    if (!lifecycle.listRevisionLifecycles(project).some(row => row.sourceRevision === revision)) return null
    const git = await lifecycle.gitRepository()
    return await git.isAncestor(revision, await git.head(project)) ? git : null
  }
}

async function proseReview(req, res) {
  res.set('Cache-Control', 'no-store')
  const { name } = req.params
  const { file } = req.query
  if (typeof file !== 'string' || !/\.(tex|qmd)$/i.test(file) || /[\0\r\n\\:]/.test(file) ||
      file.split('/').some(part => !part || part === '..' || part === '.')) {
    return res.status(400).json({ error: 'Expected a project-relative TeX or Quarto path' })
  }
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  try {
    validateSourceFilePath(name, file)
    const lifecycle = await sourceLifecycleStore(name)
    const git = await lifecycle.gitRepository()
    const revision = await git.head(name)
    const bytes = revision && (await git.readRevisionFiles(revision, [file])).get(file)
    if (!bytes) return res.status(404).json({ error: file + ' is absent from the accepted source' })
    if (bytes.length > 2 << 20) return res.status(413).json({ error: file + ' exceeds the 2 MiB prose check limit' })
    if (req.method === 'POST') {
      const { filename, pageSha256, paperBuild, spans } = req.body ?? {}
      const match = typeof filename === 'string' && /^([^/\\]+)-page-([1-9]\d*)\.svg$/.exec(filename)
      const page = match ? Number(match[2]) : NaN
      const text = bytes.toString('utf8').replace(/\r\n?/g, '\n')
      const sha256 = createHash('sha256').update(text).digest('hex')
      if (!/\.tex$/i.test(file) || !match || !Number.isSafeInteger(page) || !Number.isSafeInteger(paperBuild) ||
          typeof pageSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(pageSha256) || !Array.isArray(spans) || !spans.length ||
          !spans.every(span => span && Number.isSafeInteger(span.from) && Number.isSafeInteger(span.to) &&
            span.from >= 0 && span.to > span.from && span.to <= text.length)) {
        return res.status(400).json({ error: 'Expected a TeX page, build, SVG digest, and suggestion ranges' })
      }
      if (req.body.revision !== revision || req.body.sha256 !== sha256) {
        return res.status(409).json({ error: 'The accepted source changed since Check prose ran' })
      }
      const result = { revision, sha256, spans: spans.map(({ from, to }) => ({ from, to })) }
      await addPaperSuggestions(name, project, lifecycle, git, file, bytes, result, res,
        { texBase: match[1], page, build: paperBuild, sha256: pageSha256 })
      if (!result.paperBuild) return res.status(409).json({ error: 'The checked paper build is no longer available' })
      return res.json(result)
    }
    const result = await checkProse({
      git, revision, file, bytes, fleet: req.app.locals.fleetStore, openOrigin: proseOriginReader(req),
    })
    if (req.query.paper === '1' && /\.tex$/i.test(file) && result.spans.length) {
      try {
        await addPaperSuggestions(name, project, lifecycle, git, file, bytes, result, res)
      } catch (error) {
        result.paperError = 'Paper review unavailable for ' + file + ' at ' + revision + '. ' + error.message
      }
    }
    res.json(result)
  } catch (error) {
    res.status(503).json({ error: 'Prose check unavailable for ' + file + '. ' + error.message })
  }
}

router.route('/prose-review').get(requireRead, proseReview).post(requireRead, proseReview)

router.get('/passage', requireRead, async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const result = await verifiedPassage(req.params.name, req.query, req.app.locals.sendProjectSourceDaemon)
  if (result.error) return res.status(result.status).json({ error: result.error })
  res.json(result)
})

// Called only on the human fleet socket, inside the same publication queue
// as a checked edit. The browser supplies a page position, never a range.
export async function setPassageLock({ project: name, address, pageHash, label, sha256, locked }, sendDaemon) {
  if (!isPassagePreview(name) || !address?.page || typeof locked !== 'boolean') {
    throw new Error('A section lock requires a displayed page of the selected preview')
  }
  const view = await verifiedPassage(name, address, sendDaemon)
  if (view.error || !view.section) throw new Error(view.error || view.sectionUnavailable)
  const { file, section } = view
  if (view.pageHash !== pageHash || section.label !== label || section.sha256 !== sha256 ||
      section.locked === locked) throw new Error(`The displayed section or its lock changed at build ${view.acceptSeq}`)
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const head = await git.head(name)
  const current = head && (await git.readRevisionFiles(head, [file])).get(file)
  if (!current || createHash('sha256').update(current).digest('hex') !== view.fileHash) {
    throw new Error(`${file} at accepted revision ${head} differs from displayed build ${view.acceptSeq}`)
  }
  const project = await readProject(name)
  const locks = (project.texSectionLocks ?? []).filter(lock => lock.file !== file || lock.label !== label)
  if (locked) locks.push({ file, label, rank: section.rank, sha256, input: view.input })
  const saved = await updateProject(name, { texSectionLocks: locks })
  const active = saved?.texSectionLocks?.filter(lock => lock.file === file)
  if (!active || active.some(lock => lock.label === label) !== locked) throw new Error(`Could not confirm the section lock for ${file} at ${label}`)
  return passageSection(current.toString('utf8'), view.line, [], active)
}

/** The page files of one document in one build, in order, making any that are missing. */
async function printedPages(count, pageFile) {
  const files = new Array(count)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(4, count) }, async () => {
    while (next < count) { const i = next++; files[i] = await pageFile(i + 1) }
  }))
  return files
}

/**
 * GET /printed-diff?version=<hash>&target=<texBase> — the words that differ
 * between the current pages of one document and an old build of it.
 *
 * Reads only the rendered pages, so it doesn't matter which source file the
 * words came from or which page they landed on. Positions are fractions of
 * the document's own pages; `pages` gives the digest of each page compared.
 * `{ absent: true }` when the old version had no such document.
 */
router.get('/printed-diff', requireRead, async (req, res) => {
  const { name } = req.params
  const { version, target: texBase } = req.query
  if (typeof version !== 'string' || !/^[0-9a-f]{7,40}$/.test(version) || typeof texBase !== 'string') {
    return res.status(400).json({ error: 'Required: version, target' })
  }
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const targets = (project.targets ?? []).filter(t => t?.texBase)
  const at = targets.findIndex(t => t.texBase === texBase)
  if (at < 0) return res.status(404).json({ error: `${name} has no document "${texBase}". Its documents are: ${targets.map(t => t.texBase).join(', ') || 'none recorded; build it once'}.` })
  const pages = targets[at].pages
  if (!Number.isInteger(pages) || pages < 1) return res.status(409).json({ error: `The number of pages in ${texBase} is not recorded. Build it once and try again.` })
  const hash7 = version.slice(0, 7)
  try {
    // The old column stacks its documents in this order, so the ones before
    // this one say which row its first page is on.
    const counts = await Promise.all(targets.slice(0, at + 1).map(async t => {
      const n = await _historicalTargetPages(name, hash7, t.texBase)
      if (n == null) throw new Error(`No measured page count for ${t.texBase} at ${hash7}`)
      return n
    }))
    const before = counts.pop()
    if (before === 0) return res.json({ absent: true })
    const old = historicalCtx(name, hash7, texBase)
    const [historical, current] = await Promise.all([
      printedPages(before, page => ensure(old, `${texBase}-page-${page}.svg`)),
      printedPages(pages, async page => {
        const path = join(outputDir(name), `${texBase}-page-${page}.svg`)
        return await pathExists(path) ? path : buildCurrentPage(name, page, texBase)
      }),
    ])
    const result = await comparePrinted(historical, current)
    result.historical.first = counts.reduce((sum, n) => sum + n, 0) + 1
    res.json(result)
  } catch (error) {
    console.error(`[history] comparing ${name}/${texBase} with ${hash7}: ${error.message}`)
    res.status(500).json({ error: `Could not compare ${texBase} with ${hash7}: ${error.message}` })
  }
})

/**
 * GET /level?version=<hash>&target=<texBase>&page=<n>&y=<fraction> — the place
 * in an old build that belongs level with a place on the current pages, found
 * by the words around it. Answers `{ page, y, old: { page, y } }`, the points to
 * bring level, with pages numbered within the document. `old` is null when the
 * two print nothing alike, or the old version had no such document.
 */
router.get('/level', requireRead, async (req, res) => {
  const { name } = req.params
  const { version, target: texBase } = req.query
  const page = Number(req.query.page), y = Number(req.query.y)
  if (typeof version !== 'string' || !/^[0-9a-f]{7,40}$/.test(version) || typeof texBase !== 'string' || !Number.isInteger(page) || !(y >= 0 && y <= 1)) {
    return res.status(400).json({ error: 'Required: version, target, page and y, a fraction of the page' })
  }
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const pages = project.targets?.find(t => t?.texBase === texBase)?.pages
  if (!(page >= 1 && page <= pages)) return res.status(404).json({ error: `${name} has no page ${page} of "${texBase}"` })
  const hash7 = version.slice(0, 7)
  try {
    const before = await _historicalTargetPages(name, hash7, texBase)
    if (before == null) throw new Error('its number of pages is not recorded')
    if (!before) return res.json({ page, y, old: null })
    const old = historicalCtx(name, hash7, texBase)
    const some = async (from, to, file) => (await printedPages(to - from + 1, n => file(from + n - 1))).map((path, i) => ({ path, number: from + i }))
    const between = (from, to, count) => [Math.max(1, from), Math.min(count, to)]
    const level = async (was, is, reach) => {
      const [historical, current] = await Promise.all([
        some(...was, n => ensure(old, `${texBase}-page-${n}.svg`)),
        some(...is, async n => {
          const path = join(outputDir(name), `${texBase}-page-${n}.svg`)
          return await pathExists(path) ? path : buildCurrentPage(name, n, texBase)
        }),
      ])
      return levelPrinted(historical, current, { page, y }, reach)
    }
    // Making and reading every page takes seconds, and text seldom moves far.
    const about = Math.round(page * before / pages)
    const found = await level(between(about - 3, about + 3, before), between(page - 1, page + 1, pages), 0.5)
      ?? await level([1, before], [1, pages], Infinity)
    res.json(found ?? { page, y, old: null })
  } catch (error) {
    console.error(`[history] levelling ${name}/${texBase} with ${hash7}: ${error.message}`)
    res.status(500).json({ error: `Could not find this place of ${texBase} in ${hash7}: ${error.message}` })
  }
})

/**
 * POST /passage-boxes { slots: [{ slot_id, file, line, readable, target? }] }
 * — where each passage is printed on the current pages, from its first word to
 * its last (server/lib/passage-boxes.mjs). Answers
 * `{ slots: { [slot_id]: { target, page, anchorY, boxes: [{ page, x, y, w, h }] } | { error } } }`,
 * with pages numbered within the target and positions as fractions of the
 * page, as /printed-diff gives them. A slot without `target` is looked for in
 * the document whose line table has its file. With `edit`, what the passage
 * would read instead, `cut` has the boxes of the words that would go, or `spots`
 * the places words are added when none go.
 */
router.post('/passage-boxes', requireRead, async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const { name } = req.params
  const slots = req.body?.slots
  if (!Array.isArray(slots) || slots.length > 500 || slots.some(slot => !slot || typeof slot.slot_id !== 'string' || typeof slot.readable !== 'string' ||
      (slot.file != null && typeof slot.file !== 'string') || (slot.line != null && !Number.isInteger(slot.line)) || (slot.target != null && typeof slot.target !== 'string') || (slot.edit != null && typeof slot.edit !== 'string'))) {
    return res.status(400).json({ error: 'Required: slots, an array of at most 500 { slot_id, readable, file?, line?, target?, edit? }' })
  }
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const known = (project.targets ?? []).filter(t => t?.texBase && Number.isInteger(t.pages) && t.pages > 0)
  const named = new Set(slots.map(slot => slot.target).filter(Boolean))
  const targets = named.size === slots.length ? known.filter(t => named.has(t.texBase)) : known
  if (!targets.length) return res.status(409).json({ error: `${name} has no built TeX document with a recorded page count. Its documents are: ${(project.targets ?? []).map(t => t?.texBase).filter(Boolean).join(', ') || 'none recorded'}.` })
  try {
    const dir = outputDir(name)
    const located = await locatePrintedPassages(await Promise.all(targets.map(async t => ({
      texBase: t.texBase,
      lookupPath: join(dir, `${t.texBase}-lookup.json`),
      pages: await printedPages(t.pages, async page => {
        const path = join(dir, `${t.texBase}-page-${page}.svg`)
        return await pathExists(path) ? path : buildCurrentPage(name, page, t.texBase)
      }),
    }))), slots.map(({ slot_id, file, line, readable, target, edit }) => ({ slot_id, file, line, readable, target, edit })))
    res.json({ slots: located })
  } catch (error) {
    console.error(`[history] locating passages in ${name}: ${error.message}`)
    res.status(500).json({ error: `Could not locate passages on the pages of ${name}: ${error.message}` })
  }
})

// A tab opened before this comparison existed still asks the old way.
router.post('/diff-region', requireRead, (_req, res) => res.status(410).json({ error: 'Reload this tab to compare versions' }))

/**
 * GET /shadow/bounds — Time range of the shadow repo history.
 * Returns { oldest: {hash, timestamp}, newest: {hash, timestamp} }.
 * Used by the time-axis scrubber to set its range without fetching the full list.
 */
router.get('/shadow/bounds', requireRead, async (req, res) => {
  const { name } = req.params
  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    const bounds = await getTimeBounds(name)
    if (!bounds) return res.json({ oldest: null, newest: null })
    res.json(bounds)
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

/**
 * GET /shadow/adjacent?hash=<hash>&dir=older|newer
 * Returns the build immediately before or after the given hash.
 * Returns { version: {hash, timestamp} } or { version: null } if at boundary.
 */
router.get('/shadow/adjacent', requireRead, async (req, res) => {
  const { name } = req.params
  const { hash, dir } = req.query

  if (!hash) return res.status(400).json({ error: 'hash is required' })
  if (dir !== 'older' && dir !== 'newer') return res.status(400).json({ error: 'dir must be older or newer' })

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })

  try {
    const version = await adjacentVersion(name, hash, dir)
    res.json({ version })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

const answerRibbon = work => async (req, res) => {
  try {
    res.json(await work(req))
  } catch (error) {
    if (!error.status) console.error(`[ribbon] ${req.params.name}: ${error.stack || error}`)
    res.status(error.status ?? 500).json({ error: error.message })
  }
}

/**
 * POST /ribbon — what is approved in a version of the paper, worked out afresh
 * from the marks. Body: { version?, person?, document?, file?, startLine?, endLine? };
 * the version readers have on screen when none is named. With `rows` it answers for
 * the printed lines of the current build, which is what the ribbon draws, with
 * those of `others` who have approved something, and
 * with `sentences` for those of one `file`, with its text. Both take the
 * reader's own `marks` from their browser. With `against`, versions as
 * `{ called, version }`, it says instead whether the words of the passage are in each.
 */
router.post('/ribbon', requireRead, answerRibbon(async req => {
  const { version, person, document, file, startLine, endLine, rows, sentences, marks, automated, against } = req.body ?? {}
  if (against) return ribbonAgainst(req.params.name, { ref: version, against, file, startLine, endLine })
  if (!rows && !sentences) return ribbonReport(req.params.name, { ref: version, person, document, file, startLine, endLine })
  if (marks !== undefined && !Array.isArray(marks)) throw Object.assign(new Error('marks must be an array'), { status: 400 })
  const fleet = req.app.locals.fleetStore
  const isPerson = async id => { const who = await fleet?.getAgent(id); return !!who?.human && !isTemporaryIdentityName(who.friendly_name) }
  const reader = { ref: version, person, marks, automated: automated === true, isPerson }
  if (sentences) return ribbonSentences(req.params.name, { ...reader, file })
  return ribbonRows(req.params.name, reader)
}))

/**
 * POST /ribbon/mark — an agent's mark, or a person's that an agent passes on.
 * Body: { status, version?, file?, startLine?, endLine?, said?, actor }.
 */
router.post('/ribbon/mark', requireOperatorWrite, answerRibbon(req => markFromAgent(req.params.name, req.body, req.app.locals.fleetStore)))

/**
 * POST /invalidation/dry-run — structural (dependency-graph) invalidation of a
 * PROPOSED edit, without committing it.
 *
 * Body: { fromLine, toLine, file? }  — the source line range the edit would touch.
 * Response: { directlyStale: [...], cascadeStale: [...] }
 *   directlyStale: proof nodes whose own statement the edit changes
 *   cascadeStale:  nodes that transitively depend on a changed node (with depth + via)
 *
 * Pure graph + interval logic over proof-info.json — no git needed, because the
 * proposed range IS the change. Line numbers are relative to `file` (omit it for
 * the project's main file), matched against each pair's `statementAnchor`.
 */
router.post('/invalidation/dry-run', requireRead, async (req, res) => {
  const { name } = req.params
  const { fromLine, toLine, file } = req.body ?? {}

  const project = await readProject(name)
  if (!project) return res.status(404).json({ error: 'Project not found' })
  const lo = Number(fromLine)
  const hi = Number(toLine)
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 1 || hi < 1) {
    return res.status(400).json({ error: 'fromLine and toLine must be positive integers' })
  }
  if (file != null && typeof file !== 'string') {
    return res.status(400).json({ error: 'file must be a string' })
  }
  // The main file is addressable both ways: omitted, or named explicitly the way
  // a source-edit event names it. statementAnchor.file is null for the main file.
  const anchorFile = !file || file === defaultTexTarget(project)?.mainFile ? null : file

  const proofInfo = loadProofInfo(outputDir(name))
  if (!proofInfo) return res.json({ directlyStale: [], cascadeStale: [], reason: 'no-proof-info' })

  res.json(dryRunInvalidation(proofInfo, lo, hi, anchorFile))
})

export default router
