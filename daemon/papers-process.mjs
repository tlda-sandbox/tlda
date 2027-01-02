// The daemon's part for papers: watching the linked folders, saving, Git, and
// what the server and this machine's commands ask about them. It is a process
// of its own, which the daemon starts (bin/fleet-daemon.mjs, daemon/part.mjs).
//
// Agents are not here, so what they do cannot hold up a save. It asks their
// part for two things: who made an edit, and to move their folders along with a
// project's.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createContinuousProfiler } from '../server/lib/continuous-profiler.mjs'
import { courseItemLinkRefusal } from '../shared/course-book-spec.mjs'
import { courseSourceLocation } from '../shared/course-source-location.mjs'
import { createLogger } from '../shared/logger.mjs'
import {
  invalidProjectSourceEnvironmentOwners,
  projectBelongsToWorld as projectBelongsToEnvironment,
  readProjectWorlds as readProjectSourceEnvironmentOwners,
} from '../shared/project-worlds.mjs'
import { redactUrlCredentials } from '../shared/redact-url-credentials.mjs'
import { setProgramRunner } from '../shared/run-program.mjs'
import { createSourceTimingLog } from '../shared/source-timing-log.mjs'
import { requireServerQuietWindowClear } from '../shared/teaching-guard.mjs'
import { auditServerSourceHead, closeCompletedBookItem, editCompletedBookItem, inspectCompletedBookItem } from './completed-book-item.mjs'
import { createCourseSitePost } from './course-site-post.mjs'
import { createDroppedDocumentsNoticeGate } from './dropped-documents-notice.mjs'
import { createEditAuthorLookup } from './edit-author.mjs'
import { createDaemonGitExecutor } from './git-executor.mjs'
import { createGitProjectSync, proposalNeedsRebase } from './git-project-sync.mjs'
import { createGitSyncManager, syncRefusalIsCritical } from './git-sync-manager.mjs'
import { createLeanBuilds } from './lean-build.mjs'
import { createBoundProjectRetry, loadLocallyBoundProjects as loadBoundProjectMetadata } from './locally-bound-projects.mjs'
import { joinDaemon } from './part.mjs'
import { validateProjectLinkRestore } from './project-link-restore.mjs'
import { rebuildLinkedProject } from './project-rebuild.mjs'
import { createDaemonApi, observeDaemonHttp2, readFleetEvent } from './server-http.mjs'
import { createShadowMirror, historySeedPushSpecs, seedAndConfirmHistory } from './shadow-mirror.mjs'
import { trashProjectFolder } from './trash-project-folder.mjs'

// A save does not wait longer than this for the name of who made the edit.
const ACTOR_WAIT_MS = 1000
const PROPOSAL_ADMIT_CONFIRM_TIMEOUT_MS = 120_000

const log = createLogger('daemon')
const part = await joinDaemon({ name: 'papers', log })
// A fault here ends this process only; the daemon starts another one.
for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, error => {
  log.error(`[papers] ${event}: ${error?.stack || error}`)
  process.exit(1)
})

const {
  server: SERVER, storeUrl: STORE_URL, token: TOKEN, envName: ACTIVE_ENV, machineId: MACHINE_ID, environments: CONFIGURED_ENV_NAMES,
  bindingsFile: SOURCE_BINDINGS_FILE, projectWorldsFile: PROJECT_WORLDS_FILE, localSocket: LOCAL_RPC_SOCKET,
  droppedDocumentsFile, profilesDir,
} = part.settings
const DAEMON_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const daemonApi = createDaemonApi({ server: SERVER, token: TOKEN })
const http2Recovery = observeDaemonHttp2({ servers: [SERVER, STORE_URL], log })
const recordSourceTiming = createSourceTimingLog(log)
if (profilesDir) createContinuousProfiler({ dir: profilesDir }).start()
  .catch(error => log.error(`[papers] no profile will be recorded: ${error?.message || error}`))

let daemon = null // the calls to the other parts, once this one takes part
let serverReady = false
let serverProjects = []           // unfiltered project list from this world server
let projects = []                 // projects owned by this daemon config

// ---------- the server ----------
const sendMsg = part.createSend(message => part.server.send(message))
const machineRpc = part.createRpc(sendMsg)
function sendMsgWithReply(obj, { timeoutMs = 15000, linkTiming = null } = {}) {
  return machineRpc.requestWithReply(obj, { timeoutMs, linkTiming })
}

// ---------- programs ----------
// Starting a program holds up the thread that does it, so both run on threads
// of their own.
const gitExecutor = createDaemonGitExecutor({ onSlowCommand: detail => recordSourceTiming('source-command-latency', detail) })
const programs = createDaemonGitExecutor({ niced: false })
setProgramRunner(programs.execFile)

// ---------- the linked folders ----------
const droppedDocumentsNotice = createDroppedDocumentsNoticeGate({
  statePath: droppedDocumentsFile,
  log: message => log.warn(message),
})
const fetchSourceViewing = (signal = null) => daemonApi('GET', '/api/fleet/viewing', null, { signal })

const sourceSync = createGitSyncManager({
  bindingsFile: SOURCE_BINDINGS_FILE,
  daemonId: `${MACHINE_ID}:${ACTIVE_ENV}`,
  server: SERVER,
  token: TOKEN,
  log,
  execFile: gitExecutor.execFile,
  createProjectSync: options => createGitProjectSync({ ...options, execFileImpl: gitExecutor.execFile }),
  // Read fresh per check: this is the gate that keeps another environment's
  // checkouts stopped. Unmapped directories belong everywhere.
  ownsSourceDir: sourceDir => projectBelongsToEnvironment({ sourceDir }, ACTIVE_ENV, readProjectSourceEnvironmentOwners(PROJECT_WORLDS_FILE)),
  fetchViewing: fetchSourceViewing,
  resolveProposalActor: createEditAuthorLookup({
    ask: request => daemon.ask('agents', 'resolveProposalActor', request), waitMs: ACTOR_WAIT_MS, log,
  }),
  // The admission names the actor the revision's own trailer names, so the
  // chat message and the commit cannot disagree.
  onProposalSubmitted: async ({ project, revision, proposalRef, forceRebuild = false, explicitOperation, teaching, actor = null }) => {
    const editedBy = actor || null
    // Measured on a real deck, 144 confirmations that timed out at the 15 s
    // default: 136 were processed by the server AFTER the deadline (median 44
    // s late, max 369 s) and 0 were lost; the handler itself takes about 70
    // ms, and the lateness sits where the server's event loop stalls for a
    // minute or more while a build finishes. A deadline inside that lateness
    // turns an admitted save into a reported failure. This bound is for a
    // server that never answers, not one that answers late.
    const startedAt = new Date().toISOString()
    const startedMono = performance.now()
    let outcome = 'error'
    let errorText = null
    try {
      recordSourceTiming('source-proposal-confirmation', { phase: 'start', project, revision, proposalRef, startedAt })
      const admitted = await sendMsgWithReply({ type: 'source-proposal-admit', project, revision, ref: proposalRef, retry_terminal: forceRebuild, ...(editedBy ? { editedBy } : {}), ...(explicitOperation ? { explicitOperation, teaching } : {}) }, { timeoutMs: PROPOSAL_ADMIT_CONFIRM_TIMEOUT_MS })
      if (!admitted?.ok) throw new Error(`${project}: server did not confirm proposal admission`)
      outcome = proposalNeedsRebase(admitted) ? 'refused' : 'confirmed'
      log.info(`${project}: proposal admission ${outcome} id=${admitted.submissionId} state=${admitted.state} started_once=${admitted.startedOnce} lifecycle_present=${admitted.lifecyclePresent} reason=${admitted.terminalReason || 'none'}`)
      return admitted
    } catch (error) {
      outcome = error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.code === 'ERR_SOURCE_START_CANCELLED' ? 'cancelled' : 'error'
      errorText = redactUrlCredentials(error?.message || String(error))
      throw error
    } finally {
      recordSourceTiming('source-proposal-confirmation', { phase: 'end', project, revision, proposalRef, startedAt, endedAt: new Date().toISOString(), durationMs: performance.now() - startedMono, outcome, error: errorText })
    }
  },
  // A settle that leaves a tracked document out of the revision still reports
  // success, and on the watcher path there is no command output for it to
  // report into. `daemon-warning` is the one path from here to a person: the
  // server turns it into a chat message. Severity stays default so this does
  // not raise the per-document sync-error sentinel — nothing is broken, a file
  // is simply not in the project.
  onDocumentsDropped: ({ project, dropped }) => {
    const decision = droppedDocumentsNotice.evaluate(project, dropped)
    if (!decision.emit) return
    log.warn(`${project}: ${decision.message}`)
    sendMsg({ type: 'daemon-warning', project, warning: 'document-not-in-revision', message: decision.message, dropped: decision.files })
  },
  // A REFUSED settle, said where a person is. Same path and the same reasoning
  // as the callback above: the watcher has no command output to report into,
  // and `daemon-warning` is the one route from here to somebody.
  //
  // What this is for: a checkout standing on a branch the daemon does not
  // manage is refused `not-on-work-branch`, and until now the only trace was a
  // line in this daemon's own log file. The person's edit commits, their tree
  // goes clean, nothing errors, and the project never receives a revision — so
  // sync looks like it worked.
  //
  // The branch rule itself is unchanged and deliberately so. With a
  // daemon-managed branch checked out the daemon commits and pushes; otherwise
  // it does not. Nothing here pushes a branch the daemon does not manage; the
  // refusal stands, it just stops being silent.
  //
  // `not-on-work-branch` ALSO raises the per-document sync-error sentinel, and
  // that is a change from the first version of this callback, which said the
  // badge "would be a product decision nobody asked for". Somebody asked.
  //
  // Someone sitting down to work has to be able to see at a glance whether
  // everything is in order. The chat this already sends goes to
  // `SERVER_OWNER_ID`, which on a deployed box is the container's OS user and
  // not a person — measured on pic-dev, where ten of ten daemon warnings were
  // addressed to `fleet:root` and no such person exists at all. The sentinel is
  // the surface that does not depend on who anybody is: whoever opens the
  // project sees it.
  //
  // `not-on-work-branch` and `WrongHead` raise the badge: both eat an edit in
  // silence — the tree goes clean, nothing errors, and the project never
  // receives a revision. The first version stopped at the branch rule. It was
  // widened after every save of a deck was refused WrongHead for a night, and
  // the one chat line about it went to an owner identity nobody was logged in
  // as: the problem was the lack of information. `conflict-held` still tells
  // its own story through the conflict pill.
  onSyncRefused: ({ project, status, reason, head, revision, workBranch, actor }) => {
    log.warn(`${project}: ${reason}`)
    sendMsg({
      type: 'daemon-warning', project, warning: `sync-refused:${status}`, message: reason, head, revision, workBranch, actor,
      ...(syncRefusalIsCritical(status) ? { severity: 'critical' } : {}),
    })
  },
  onSourceStartupWarning: ({ project, sourceDir, reason, observedAt }) => {
    sendMsg({ type: 'daemon-warning', project, warning: 'source-startup-warning',
      message: reason, sourceDir, observedAt })
  },
  // The server's record is the authority for a project's documents, so a
  // root the daemon adds (the in-app adopt click) is written there first.
  addDocumentRoot: async ({ project, path }) => {
    const record = await daemonApi('POST', `/api/projects/${encodeURIComponent(project)}/document-roots`, { path })
    return record?.documentRoots || null
  },
  // A notice with no state: this checkout's sync state may have changed, so
  // the server's readers ask again. The server computes the state itself.
  onSyncChanged: ({ project }) => {
    sendMsg({ type: 'daemon-sync-ok', project })
  },
  onRemotePublishFailed: ({ project, revision, error }) => {
    const message = `${project}: preview reflection of ${String(revision).slice(0, 12)} failed: ${error?.message || error}`
    log.warn(message)
    sendMsg({ type: 'daemon-warning', project, warning: 'preview-reflection-failed', message, revision })
  },
  ...part.settings.manager,
})

let lastInvalidSourceOwnerSignature = null

function reportInvalidProjectSourceOwners(ownerMap) {
  const invalid = invalidProjectSourceEnvironmentOwners(ownerMap, CONFIGURED_ENV_NAMES)
  const signature = JSON.stringify(invalid)
  if (!invalid.length) {
    lastInvalidSourceOwnerSignature = null
    return
  }
  if (signature === lastInvalidSourceOwnerSignature) return
  lastInvalidSourceOwnerSignature = signature
  const byOwner = new Map()
  for (const entry of invalid) {
    if (!byOwner.has(entry.owner)) byOwner.set(entry.owner, [])
    byOwner.get(entry.owner).push(entry.sourceDir)
  }
  const known = CONFIGURED_ENV_NAMES.join(', ') || '(none)'
  const detail = [...byOwner.entries()]
    .map(([owner, dirs]) => `${owner} (not configured; known: ${known}): ${dirs.join(', ')}`)
    .join('; ')
  const message = `Project source directories have invalid environment owners and are not being watched by any daemon: ${detail}. Repair ${PROJECT_WORLDS_FILE}.`
  log.error(message)
  sendMsg({
    type: 'daemon-warning',
    warning: 'invalid-project-source-environment-owner',
    severity: 'critical',
    message,
    invalidOwners: invalid,
    knownEnvironments: CONFIGURED_ENV_NAMES,
    file: PROJECT_WORLDS_FILE,
  })
}

function applyProjectWorldOwnership(reason, viewing = null, serverHeads = null) {
  const projectSourceOwners = readProjectSourceEnvironmentOwners(PROJECT_WORLDS_FILE)
  reportInvalidProjectSourceOwners(projectSourceOwners)
  projects = serverProjects.filter(project => projectBelongsToEnvironment(project, ACTIVE_ENV, projectSourceOwners))
  part.tell({ projects })
  sourceSync.sync(projects, { viewing, ...(serverHeads?.size ? { serverHeads } : {}) })
    .catch(error => log.error(`project Git sync failed (${reason}): ${error.message}`))
  const missing = boundProjectRetry.missing()
  log.info(`project ownership applied (${reason}): ${projects.length}/${serverProjects.length + missing.length} projects in ${ACTIVE_ENV}`
    + (missing.length ? `; ${missing.length} could not be read and will be tried again: ${missing.join(', ')}` : ''))
}

const boundProjectRetry = createBoundProjectRetry({
  log,
  load: async (names, onFailure) => part.stopping || !serverReady ? [] : readBoundProjects(names, onFailure, () => {}),
  onLoaded: loaded => {
    if (part.stopping) return
    const names = new Set(loaded.map(project => project.name))
    serverProjects = [...serverProjects.filter(project => !names.has(project.name)), ...loaded]
    applyProjectWorldOwnership('metadata-retry')
  },
})

async function loadLocallyBoundProjects() {
  const failures = new Map()
  const loaded = await readBoundProjects(sourceSync.boundProjectNames(), (name, error) => failures.set(name, error), sendMsg)
  boundProjectRetry.begin(failures)
  return loaded
}

function readBoundProjects(names, onFailure, sendWarning) {
  return loadBoundProjectMetadata({
    boundProjectNames: () => names,
    onFailure,
    fetchProject: (name, { signal }) => daemonApi('GET', `/api/projects/${encodeURIComponent(name)}`, null, { signal, requireJson: true }),
    waitForMetadataRetry: http2Recovery.waitForMetadataRetry,
    sendWarning,
    log,
  })
}

// Linking is a clone, so the history goes with it. This working copy has been
// receiving that history on every build; the server being linked to has none.
//
// Two calls make a link, and they are not the same operation. Without
// projectMetadata the caller is still deciding — the project may not exist on
// that server yet — so this only ANSWERS whether the directory is already
// linked, and writes nothing. With projectMetadata the caller has just read
// `GET /api/projects/<name>`, which is what makes it true that the destination
// has the project, and only then is there somewhere for history to land.
//
// Offering history used to happen on both calls, so every link sent the bundle
// twice and the first one named a project the server had never heard of.
//
// The offer is a GATE. "The adopt usually arrives first" is not good enough,
// because the app does not lose data. So the link blocks until the destination
// reports the versions are there, and fails if they are not — and because the
// binding is written only after that answer, a failed link leaves nothing
// behind. A link that half-succeeds and leaves the paper starting from version
// one is the old broken behaviour wearing a success message. A link may name the
// server the caller's HTTP calls went to, and the seed push goes there. The
// pushed history is then adopted, and the source binding registered, through
// this daemon's own server (`adopt-shadow-history-ref` and `source-bindings-set`
// below), so a link to any other server pushes and then fails with "Project not
// found". Linking through a daemon to a different server is not currently
// supported; it is refused before anything is pushed or bound, naming both
// servers. Compared by origin, so a trailing slash, host case or a spelled-out
// default port is the same server.
function serverOrigin(value) {
  try { return new URL(value).origin } catch { return String(value) }
}

function assertLinkNamesThisDaemonsServer(project, named) {
  if (!named || serverOrigin(named) === serverOrigin(SERVER)) return
  throw new Error(`${project} was not linked and nothing was pushed: this command names server ${named}, `
    + `but this daemon (environment ${ACTIVE_ENV}, machine ${MACHINE_ID}, socket ${LOCAL_RPC_SOCKET}) serves ${SERVER}. `
    + 'Linking through a daemon to a different server is not currently supported, because adoption and the source binding go through the daemon\'s own server. '
    + `To link to ${named}, run under a daemon that serves it (set TLDA_ENV and TLDA_CONFIG_DIR for that environment).`)
}

// Before an RPC's first write: refuse while this daemon's server is inside a
// quiet window, unless the caller passed the override. The server enforces the
// window on the push itself; this keeps a refused RPC from changing anything.
function daemonQuietWindowPrecheck(operation, project, teaching = {}) {
  return requireServerQuietWindowClear(operation, {
    override: teaching.override === true, target: project, server: `server ${SERVER}`,
    readState: async () => (await daemonApi('GET', '/api/health'))?.quietWindow,
    log: message => log.warn(message),
  })
}

async function rpcLinkProjectSource({ project, sourceDir, projectMetadata = null, kind = null, remote = null, branch = null, mirrorMode = null, sourceOwner = null, seedBranch = null, seedRevision = 'HEAD', documentRoots = null, forceRebuild = false, acceptContainedServerHistory = false, continueServerSourceHead = false, preflightOnly = false, restore = false, server = null, token = null, teaching = {} }, { completedRevision = null, fromAcceptedHead = false } = {}) {
  if (!preflightOnly && (restore || projectMetadata?.name === project)) await daemonQuietWindowPrecheck('relink', project, teaching)
  if (!project || !sourceDir) throw new Error('project and sourceDir are required')
  assertLinkNamesThisDaemonsServer(project, server)
  sourceSync.assertCanBindSource(project, sourceDir, { sourceOwner, documentRoots })
  const courseRefusal = courseItemLinkRefusal({ project, sourceDir, sourceOwner })
  if (courseRefusal) throw new Error(courseRefusal)

  let restoredCheckout = null
  if (restore) {
    if (sourceOwner || seedBranch || seedRevision !== 'HEAD' || forceRebuild || acceptContainedServerHistory || continueServerSourceHead || kind || remote || branch || mirrorMode) {
      throw new Error(`${project}: restore only registers an existing checkout; history, source-owner, remote and rebuild options cannot be combined with it`)
    }
    restoredCheckout = await validateProjectLinkRestore({ project, sourceDir, documentRoots })
    // Read the existing project ourselves, not caller-supplied metadata. The
    // server also checks existence on the write so deletion cannot create it.
    projectMetadata = await daemonApi('GET', `/api/projects/${encodeURIComponent(project)}`)
    if (projectMetadata?.name !== project || projectMetadata.archived || projectMetadata.sourceOwner) {
      throw new Error(`${project}: restore requires an existing active project with its own source checkout`)
    }
  }

  const status = sourceSync.bindingStatus(project, sourceDir)
  if (preflightOnly || projectMetadata?.name !== project) {
    // Nothing to adopt into yet. Report, do not write.
    return { linked: false, alreadyLinked: status.alreadyLinked, sourceDir: status.sourceDir }
  }

  let auditedHeads = null
  if (!status.alreadyLinked && !restore && !fromAcceptedHead) {
    let serverHistoryContained = false
    if (continueServerSourceHead && acceptContainedServerHistory) {
      throw new Error(`${project} was not linked: continueServerSourceHead and acceptContainedServerHistory are different audits; name one`)
    }
    if (continueServerSourceHead) {
      // The audit for a project whose server history is not in the checkout.
      // `/history/shadow` lists build snapshots and whatever history the
      // project was seeded with, never source revisions, so a checkout can
      // continue the project's sources without containing any of it; a book
      // item seeded with its whole course repository is the ordinary case.
      // The continuity the first settle needs is the accepted source head:
      // `publishBuildInstance` publishes only a revision that descends from
      // it. When the link head does, no history is adopted; the binding still
      // submits, and later builds add to the server's history as usual. Roots
      // are required and must be the project's declared ones, because a link
      // without them discovers every document in the tree.
      //
      // The audit is held to the two commits it checked. `--version` names a
      // commit other than the checkout's, so it is refused rather than audited
      // in place of what the binding will settle; and before binding, both the
      // checkout head and the server head are read again and must not have moved.
      if (seedBranch || seedRevision !== 'HEAD') {
        throw new Error(`${project} was not linked: continuing the server's source head audits the checkout's own HEAD, and this link names ${seedBranch ? `${seedBranch}@` : ''}${seedRevision}`)
      }
      const declared = (projectMetadata.documentRoots || []).map(root => (typeof root === 'string' ? root : root?.path)).filter(Boolean)
      const linking = (documentRoots || []).filter(Boolean)
      if (!declared.length) {
        throw new Error(`${project} was not linked: continuing the server's source head keeps the project's declared document roots, and the server declares none`)
      }
      if (declared.length !== linking.length || declared.some(root => !linking.includes(root))) {
        throw new Error(`${project} was not linked: continuing the server's source head keeps the project's document roots (${declared.join(', ')}), and this link names ${linking.length ? linking.join(', ') : 'none'}`)
      }
      const readServerHead = async () => (await daemonApi('GET', `/api/projects/${encodeURIComponent(project)}/source-head`)).revision
      const serverHead = await readServerHead()
      if (!/^[0-9a-f]{40}$/i.test(String(serverHead || ''))) {
        throw new Error(`${project} was not linked: the server reports no accepted source head to continue (source-head answered ${JSON.stringify(serverHead ?? null)})`)
      }
      const linkHead = await shadowMirror.resolveCommit({ sourceDir, ref: 'HEAD' })
      // Only Edit supplies a completion, separately from the caller's RPC
      // parameters. A retained branch can have additional commits. Audit the
      // completed source exactly and pin the actual tip through registration.
      const auditHead = completedRevision || linkHead
      if (auditHead !== linkHead && !(await shadowMirror.containsCommitsInHistory({ sourceDir, ref: linkHead, hashes: [auditHead] })).ok) {
        throw new Error(`${project} was not linked: HEAD ${linkHead} no longer contains completed revision ${auditHead}`)
      }
      const relation = await auditServerSourceHead({ project, sourceDir, serverHead, linkHead: auditHead, mirror: shadowMirror })
      log.info(relation === 'descends'
        ? `${project}: HEAD ${linkHead} descends from the server's accepted source head ${serverHead}; relinking without adopting history (the binding still submits, and later builds add to the server's history)`
        : `${project}: the server's accepted source head ${serverHead} was formed from ${auditHead}, which carries every accepted file. Relinking at HEAD ${linkHead} without adopting history.`)
      auditedHeads = { linkHead, serverHead, readServerHead }
      serverHistoryContained = true
    }
    if (acceptContainedServerHistory) {
      const page = await daemonApi('GET', `/api/projects/${encodeURIComponent(project)}/history/shadow?limit=10000`)
      if (page.page_limited) throw new Error(`${project} was not linked: server history exceeds the containment audit page`)
      const hashes = (page.versions || []).map(version => version.hash)
      if (hashes.length) {
        const containment = await shadowMirror.containsCommits({ sourceDir, hashes })
        if (!containment.ok) {
          throw new Error(`${project} was not linked: local Git history is missing ${containment.missing.length} server version(s), beginning ${containment.missing.slice(0, 3).join(', ')}`)
        }
        // Containment is objects; continuity is ancestry. A fetch alone puts
        // the server versions in this repo without descending from them, and
        // preserving the server head over such a checkout stalls every later
        // settle at WrongHead with no mergeable base. The short-circuit holds
        // only when the link head descends from every server version; anything
        // else fails the link loudly with its recovery (relink without
        // acceptContainedServerHistory to adopt local history), never a
        // silent un-syncable binding.
        const ancestry = await shadowMirror.containsCommitsInHistory({ sourceDir, ref: seedRevision, hashes })
        if (!ancestry.ok) {
          throw new Error(`${project} was not linked: ${ancestry.missing.length} server version(s) are present but not ancestors of ${seedRevision}, beginning ${ancestry.missing.slice(0, 3).join(', ')}; relink without acceptContainedServerHistory to adopt local history`)
        }
        serverHistoryContained = true
        log.info(`${project}: all ${hashes.length} server versions are contained in ${sourceDir}; preserving server history during relink`)
      }
    }
    if (!serverHistoryContained && sourceOwner) {
      const settled = await sourceSync.settleSourceOwner(sourceOwner, { explicitOperation: 'relink', teaching })
      if (!settled?.ok || !settled.revision) {
        throw new Error(`${project} was not linked: source owner ${sourceOwner} did not settle (${settled?.status || 'unknown'})`)
      }
      await seedAndConfirmHistory({
        project,
        log,
        prepareSeed: async () => ({ repositoryDir: sourceDir, head: settled.revision }),
        pushSeed: history => sourceSync.pushHistorySeed(project, history.repositoryDir, history.head, server, token || undefined, true, 'filtered', teaching),
        confirmAdoption: ({ head, ref }, attempt) => sendMsgWithReply({ type: 'adopt-shadow-history-ref', project, head, ref, teaching }, { linkTiming: { kind: 'source-link-adoption', project, revision: head, ref, ...attempt } }),
      })
    } else if (!serverHistoryContained) {
      await seedAndConfirmHistory({
        project,
        log,
        prepareSeed: () => shadowMirror.prepareHistorySeed({ project, sourceDir, seedBranch, seedRevision, documentRoots: documentRoots || [] }),
        // `server` is the one the caller named. It has to be handed over here
        // because the binding that would otherwise carry it is written after
        // adoption is confirmed, which is deliberately later than this push.
        // The per-call `token` rides the same seam for the same reason: a
        // gated-box daemon holds no RW token of its own, and without the
        // caller's credential the seed push prompts and dies. Undefined when
        // the caller named none, so the daemon's own token still governs the
        // ordinary case.
        // Every spec in order; the first result feeds adoption, which takes
        // the filtered head. A second spec is the negotiation prime.
        pushSeed: async history => {
          let first = null
          for (const [index, spec] of historySeedPushSpecs(history).entries()) {
            const pushed = await sourceSync.pushHistorySeed(project, spec.repositoryDir, spec.revision, server, token || undefined, false, index === 0 ? 'filtered' : 'prime', teaching)
            first ??= pushed
          }
          return first
        },
        confirmAdoption: ({ head, ref }, attempt) => sendMsgWithReply({ type: 'adopt-shadow-history-ref', project, head, ref, teaching }, { linkTiming: { kind: 'source-link-adoption', project, revision: head, ref, ...attempt } }),
      })
    }
  }

  // An explicit `documentRoots` argument is the link-time selection and the
  // only root input this path reads: `project link --root` and a book item
  // pass the roots they are creating before the server knows them. After the
  // link the branch is the project, and nothing here re-reads a stored list.
  const effectiveRoots = Array.isArray(documentRoots) ? documentRoots : null
  if (restore) {
    projectMetadata = await daemonApi('POST', '/api/projects', {
      name: project, restore: true, documentRoots: effectiveRoots,
    })
    if (projectMetadata?.restored !== true) throw new Error(`${project}: the server did not acknowledge registration-only restore (restored=${JSON.stringify(projectMetadata?.restored ?? null)}); no local binding was registered`)
  }
  if (auditedHeads) {
    const serverHead = await auditedHeads.readServerHead()
    const linkHead = await shadowMirror.resolveCommit({ sourceDir, ref: 'HEAD' })
    if (linkHead !== auditedHeads.linkHead || serverHead !== auditedHeads.serverHead) {
      throw new Error(`${project} was not linked: ${linkHead !== auditedHeads.linkHead ? `the checkout's HEAD moved from ${auditedHeads.linkHead} to ${linkHead}` : `the server's accepted source head moved from ${auditedHeads.serverHead} to ${serverHead}`} after the audit; link again to audit the new state`)
    }
  }
  const result = fromAcceptedHead && status.alreadyLinked ? { ...status.binding, linked: false } : await sourceSync.bindSource(project, sourceDir, {
    // `branch` is the remote branch the poller follows; without it the
    // binding falls back to `main` whatever branch the link pushed.
    ...(!restore ? { kind, remote, branch: branch || undefined, mirrorMode, sourceOwner } : {}),
    // Only when the caller named one. Absent, the binding carries no server and
    // the manager falls back to the daemon's, which is every ordinary link.
    ...(server ? { server } : {}),
    ...(effectiveRoots ? { documentRoots: effectiveRoots } : {}),
  })
  try {
    if (fromAcceptedHead) await sourceSync.watchAcceptedCheckout(project, sourceDir)
    const registration = await sendMsgWithReply({
      type: 'source-bindings-set',
      source_bindings: sourceSync.bindingRecords(),
    }, { linkTiming: { kind: 'source-link-binding-registration', project } })
    if (!registration?.ok) throw new Error('server did not confirm source binding registration')
  } catch (error) {
    if (result.linked) await sourceSync.unbindSource(project, sourceDir)
    if (restore) throw new Error(`${project}: document roots were declared, but checkout registration was not confirmed (${error.message}); ${result.linked ? 'the new local binding was removed' : 'the existing local binding remains'}`)
    throw new Error(`${project} was not linked: its source binding could not be registered (${error.message})`)
  }
  serverProjects = [...serverProjects.filter(item => item.name !== project), projectMetadata]
  if (fromAcceptedHead) return result
  // A restore registers the existing location only. Ordinary later sync and
  // branch refusals stay unchanged; this call must not start a recovery/settle.
  if (restore) return { ...result, restored: true, branch: restoredCheckout.branch, documentRoots: effectiveRoots }
  // The full list, not just the new link: sync() starts every locally-bound
  // record now, and warns for whatever the passed list omits. Passing only the
  // new project would cry missing-metadata for every other binding on the box.
  if (!sourceOwner) void sourceSync.sync(serverProjects)
    .catch(error => log.error(`project Git sync failed (local-source-link): ${error.message}`))
  // Stand the checkout on its work branch, BEFORE the first submit.
  //
  // Nothing did this, and it is the whole reason linking produced a checkout
  // that never synced cleanly: the daemon commits to `tlda/<project>` and the
  // author was left on whatever they linked from, so their own branch never
  // moved and their tree was dirty against it from the first edit onward.
  //
  // Reported rather than thrown. A checkout that could not be moved is still
  // linked and still has its history on the server; failing the link would be a
  // worse outcome than a link that says which branch to check out.
  const workBranch = sourceOwner
    ? { ok: true, status: 'owned-by', project: sourceOwner }
    // A LINK NO LONGER REWRITES THE CHECKOUT'S BRANCH.
    //
    // This used to pass `refilter: !status.alreadyLinked`, so a first link whose checkout already
    // stood on `tlda/<project>` had its branch rewritten to the project's closure. Measured on a
    // 538-file course worktree: 538 tracked files became 13, with the other 525 left untracked
    // on disk. A branch rewritten to one root's closure cannot merge with another branch of the
    // same repository, which is what a branch per item is for.
    //
    // Neither path rewrites it now: the not-on-the-branch path in `standOnWorkBranch` stopped
    // filtering too, so a link moves a checkout to its work branch and leaves its tree alone.
    : await sourceSync.standOnWorkBranch(project)
      .catch(error => ({ ok: false, status: 'error', reason: error.message }))
  if (!workBranch.ok) log.warn?.(`${project}: linked, but this checkout is not on its work branch — ${workBranch.reason || workBranch.status}`)
  // The caller's server and token ride the same one-shot seam as the seed
  // push above: the proposal push remote is otherwise fixed at sync
  // `initialize` from the daemon's values. The submit path builds the
  // credential as a URL argument, never a stored remote; when the caller
  // names nothing the daemon's values still govern.
  const submission = await sourceSync.submit(project, {
    forceRebuild,
    explicitOperation: 'relink', teaching,
    ...(server ? { serverOverride: server } : {}),
    ...(token ? { tokenOverride: token } : {}),
  })
  applyProjectWorldOwnership('local-source-link')
  return { ...result, workBranch, submission }
}

// The server's list of a project's documents changed. Take it now, everywhere
// this daemon keeps a copy: a later pass over an old copy would put it back.
async function rpcFollowDocumentRoots({ project, submit = false, teaching = {} }) {
  const sourceDir = sourceSync.getSourceDir(project)
  if (!sourceDir) throw new Error(`${project}: no linked checkout on this machine`)
  const metadata = await daemonApi('GET', `/api/projects/${encodeURIComponent(project)}`)
  if (!Array.isArray(metadata?.documentRoots) || !metadata.documentRoots.length) throw new Error(`${project}: the server lists no documents`)
  serverProjects = [...serverProjects.filter(item => item.name !== project), metadata]
  await sourceSync.bindSource(project, sourceDir, { documentRoots: metadata.documentRoots })
  // The files are the same, so only a forced submission builds the new list.
  const submission = submit ? await sourceSync.submit(project, { forceRebuild: true, explicitOperation: 'relink', teaching }) : null
  applyProjectWorldOwnership('document-roots')
  return { linked: true, sourceDir, documentRoots: metadata.documentRoots, submission }
}

async function rpcRelineProjectSource({ project, onto, apply = false, teaching = {} }) {
  if (!project) throw new Error('project is required')
  // Moving a project's branch is a teaching operation, as a relink is.
  if (apply) await daemonQuietWindowPrecheck('reline', project, teaching)
  return sourceSync.reline(project, { onto, apply: apply === true })
}

async function rpcUnlinkProjectSource({ project, sourceDir }) {
  if (!project) throw new Error('project is required')
  const result = await sourceSync.unbindSource(project, sourceDir)
  const registration = await sendMsgWithReply({
    type: 'source-bindings-set',
    source_bindings: sourceSync.bindingRecords(),
  })
  if (!registration?.ok) throw new Error('server did not confirm source binding registration')
  applyProjectWorldOwnership('local-source-unlink')
  return result
}

async function rpcRenameProjectDirectory({ project, directoryName, destinationDir = null, expectedSourceDir, bindingId, outer = false }) {
  const current = sourceSync.getSourceDir(project)
  const binding = sourceSync.bindingRecords().find(item => item.project === project)
  if (!current || current !== expectedSourceDir || binding?.bindingId !== bindingId) {
    throw new Error(`${project}: checkout binding changed (expected ${expectedSourceDir}, current ${current || 'unbound'}, bindingId ${binding?.bindingId || 'none'}); read GET /api/projects/${encodeURIComponent(project)}/directory or retry \`tlda project rename ${project} --dir ...\` with the current binding`)
  }
  const onMoved = await daemon.ask('agents', 'prepareDirectoryMove', {
    sourceDir: outer ? path.dirname(fs.realpathSync(current)) : current,
    directoryName,
    destinationDir,
  })
  const result = await sourceSync.renameDirectory(project, directoryName, { onMoved, destinationDir, outer })
  try {
    const registration = await sendMsgWithReply({ type: 'source-bindings-set', source_bindings: sourceSync.bindingRecords() })
    if (!registration?.ok) throw new Error('server did not confirm the updated binding')
  } catch (error) {
    throw new Error(`${project}: directory is now ${result.sourceDir} and its local binding and watcher were updated, but server registration failed: ${error.message}. Read GET /api/projects/${encodeURIComponent(project)}/directory before another rename.`)
  }
  return result
}

// The daemon side of a project rename (`POST /api/projects/:name/rename`
// phase 2). The server has already moved the project; this moves the
// checkout's refs, branch, remote and binding key to the new name, and a
// course item's `_projects/<old>` directory to `_projects/<new>`, then
// registers the binding again. Each part reads the checkout first, so the
// server re-sends the same request after any stop.
async function rpcRenameProjectName({ project, newName, expectedSourceDir, bindingId, checkOnly = false }) {
  if (!project || !newName || !expectedSourceDir || !bindingId) throw new Error('project, newName, expectedSourceDir and bindingId are required')
  const binding = sourceSync.bindingRecords().find(item => item.project === project)
    || sourceSync.bindingRecords().find(item => item.project === newName)
  // A course item's directory carries its name; a re-run after the directory
  // moved finds it at `_projects/<new>`.
  const courseItem = path.basename(path.dirname(expectedSourceDir)) === '_projects' && path.basename(expectedSourceDir) === project
  const movedDir = courseItem ? path.join(path.dirname(expectedSourceDir), newName) : null
  if (!binding || binding.bindingId !== bindingId || (binding.sourceDir !== expectedSourceDir && binding.sourceDir !== movedDir)) {
    throw new Error(`${project} → ${newName} refused, nothing changed: expected binding ${bindingId} at ${expectedSourceDir}; this machine has ${binding ? `${binding.project} → ${binding.sourceDir} (binding ${binding.bindingId})` : `no binding for ${project} or ${newName}`}`)
  }
  if (checkOnly) {
    if (courseItem && binding.sourceDir === expectedSourceDir && fs.existsSync(movedDir)) throw new Error(`${project} → ${newName} refused, nothing changed: ${movedDir} already exists`)
    return sourceSync.renameProjectName(project, newName, { bookItem: courseItem, checkOnly })
  }
  const result = await sourceSync.renameProjectName(project, newName, { bookItem: courseItem })
  let directory = null
  if (courseItem && sourceSync.getSourceDir(newName) === expectedSourceDir) {
    const onMoved = await daemon.ask('agents', 'prepareDirectoryMove', {
      sourceDir: expectedSourceDir, directoryName: newName, destinationDir: null,
    })
    try { directory = await sourceSync.renameDirectory(newName, newName, { onMoved }) }
    catch (error) { throw new Error(`${project} → ${newName}: the checkout's refs and binding carry ${newName}, but its directory ${expectedSourceDir} was not moved to ${movedDir}: ${error.message}`, { cause: error }) }
  }
  try {
    const registration = await sendMsgWithReply({ type: 'source-bindings-set', source_bindings: sourceSync.bindingRecords() })
    if (!registration?.ok) throw new Error(`the server answered ${JSON.stringify(registration)}`)
  } catch (error) {
    throw new Error(`${project} → ${newName}: the checkout is renamed${directory ? ` and at ${directory.sourceDir}` : ''}, but the server did not confirm the binding: ${error.message}`, { cause: error })
  }
  return { ...result, sourceDir: sourceSync.getSourceDir(newName), directory }
}

async function rpcRebuildProject({ project, teaching = {} }) {
  await daemonQuietWindowPrecheck('rebuild', project, teaching)
  return rebuildLinkedProject(sourceSync, project, teaching)
}

// Republish a revision the project's repository already holds. `project-rebuild`
// publishes the working tree, so it cannot be used on a checkout somebody else
// is editing; this one reads the commit from the object database and leaves the
// tree, the branch and the binding alone.
async function rpcPublishProjectRevision({ project, revision, teaching = {} }) {
  await daemonQuietWindowPrecheck('base-propagation', project, teaching)
  if (!project) throw new Error('project is required')
  if (!revision) throw new Error('revision is required')
  return sourceSync.publishRevision(project, revision, teaching)
}

fs.watchFile(PROJECT_WORLDS_FILE, { interval: 500 }, () => applyProjectWorldOwnership('registry-change'))

const leanBuilds = createLeanBuilds({ appRoot: DAEMON_ROOT, sourceSync, api: daemonApi })
// One course item posted to the class site from the app (daemon/course-site-post.mjs).
const courseSitePost = createCourseSitePost({ appRoot: DAEMON_ROOT, hasCheckout: project => Boolean(sourceSync.getSourceDir(project)) })
const shadowMirror = createShadowMirror({
  getSourceDir: project => sourceSync.getSourceDir(project),
  log,
})

machineRpc.register({
  'mirror-shadow-ref': shadowMirror.mirrorShadowRef,
  'project-git-remote': ({ project, operation, ...params }) => sourceSync.remoteOperation(project, operation, params),
  'source-sync-states': () => sourceSync.syncStates(),
  'project-source-directory': ({ project }) => {
    const sourceDir = sourceSync.getSourceDir(project)
    if (!sourceDir) throw new Error(`${project}: no linked checkout on this machine`)
    const binding = sourceSync.bindingRecords().find(item => item.project === project)
    return { sourceDir, directoryName: path.basename(sourceDir), bindingId: binding.bindingId }
  },
  'project-course-location': ({ project, courseProject }) => courseSourceLocation(
    sourceSync.getSourceDir(project), sourceSync.getSourceDir(courseProject)),
  'project-book-completion': ({ project, book, acceptedRevision, mergeIntoMain = true, preflightClose }) =>
    sourceSync.runInteractive(mergeIntoMain ? [project, book] : [project], () =>
      inspectCompletedBookItem({ project, book, acceptedRevision, sourceSync, mergeIntoMain, preflightClose })),
  'project-book-completion-close': ({ project, completedBook }) =>
    sourceSync.runInteractive([project], () =>
      closeCompletedBookItem({ project, completedBook, sourceSync, unlinkSource: rpcUnlinkProjectSource })),
  'project-book-edit': ({ itemProject, completedBook, projectMetadata }) =>
    sourceSync.runInteractive([itemProject], () =>
      editCompletedBookItem({ project: itemProject, completedBook, projectMetadata, sourceSync, linkSource: rpcLinkProjectSource })),
  'project-source-trash': ({ project, createdAt }) => sourceSync.runInteractive([project], () =>
    trashProjectFolder({ project, createdAt, sourceSync, unlinkSource: rpcUnlinkProjectSource })),
  'project-source-rename-directory': ({ outer: _, ...params }) => rpcRenameProjectDirectory(params),
  // Its own operation, so that a daemon without it cannot rename the checkout
  // itself instead of the directory it sits in.
  'project-source-rename-outer-directory': params => rpcRenameProjectDirectory({ ...params, destinationDir: null, outer: true }),
  'project-document-roots': params => sourceSync.runInteractive([params.project], () => rpcFollowDocumentRoots(params)),
  'project-source-rename-name': rpcRenameProjectName,
  // Every refusal of the rename above, changing nothing. Its own operation, so
  // that a daemon without it cannot take the question for the rename.
  'project-source-rename-check': params => rpcRenameProjectName({ ...params, checkOnly: true }),
  'course-site-post': params => courseSitePost.start(params),
  'course-site-post-status': params => courseSitePost.status(params),
  'lean-build': params => leanBuilds.start(params),
  'lean-build-status': params => leanBuilds.status(params),
})

// ---------- what arrives ----------
let welcomeLoadingDepth = 0
const welcomeHeads = new Map()

async function handleServerMessage(msg) {
  if (msg.type === 'source-proposal-refused') return sourceSync.proposalRefused(msg)
  if (msg.type === 'head-changed' || msg.type === 'HeadChanged') {
    const revision = msg.revision || msg.sourceRevision || null
    if (welcomeLoadingDepth > 0 && msg.project && revision) {
      // The server sends one head-changed frame per project immediately after
      // daemon-welcome while bound project metadata is still loading. Hand them
      // to sourceSync.sync() so Phase 1 watcher registration runs first in
      // priority order and Phase 2 skips redundant fetches when already current.
      welcomeHeads.set(msg.project, revision)
      return
    }
    try {
      await sourceSync.headChanged(msg.project, revision)
    } catch (error) {
      // Interrupted by the daemon stopping, which is not a Git failure to report.
      if (part.stopping && error?.code === 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE' && error.reason === 'closed') return
      throw error
    }
    return
  }
  if (msg.type === 'project-metadata-changed') {
    if (!sourceSync.boundProjectNames().includes(msg.project)) return
    serverProjects = await loadLocallyBoundProjects()
    if (part.stopping) return
    applyProjectWorldOwnership('project-metadata-changed')
    return
  }
  if (msg.type === 'daemon-welcome') {
    serverReady = true
    welcomeLoadingDepth++
    try {
      const [metadata, viewing] = await Promise.all([
        loadLocallyBoundProjects(),
        fetchSourceViewing(AbortSignal.timeout(750)).catch(() => null),
      ])
      if (part.stopping) return
      serverProjects = metadata
      for (const project of msg.projects || msg.project_heads || []) {
        const name = project.name || project.project
        const revision = project.sourceRevision || project.revision || project.head || null
        if (name && revision && !welcomeHeads.has(name)) welcomeHeads.set(name, revision)
      }
      const heads = new Map(welcomeHeads)
      welcomeHeads.clear()
      applyProjectWorldOwnership('daemon-welcome', viewing, heads)
      log.info(`papers-ready pid=${process.pid} projects=${projects.length}`)
    } finally {
      welcomeLoadingDepth--
    }
  }
}

daemon = part.serve({
  rpc: machineRpc,
  local: {
    'project-source-link': params => params?.project && !params?.preflightOnly
      ? sourceSync.runInteractive([params.project], () => rpcLinkProjectSource(params))
      : rpcLinkProjectSource(params),
    'project-source-unlink': params => params?.project
      ? sourceSync.runInteractive([params.project], () => rpcUnlinkProjectSource(params))
      : rpcUnlinkProjectSource(params),
    'project-source-status': () => sourceSync.watchedProjects(),
    'project-rebuild': rpcRebuildProject,
    'project-publish-revision': rpcPublishProjectRevision,
    'project-git-remote': ({ project, operation, ...params }) => sourceSync.remoteOperation(project, operation, params),
    'project-overleaf-push': ({ project, ...params }) =>
      sourceSync.pushOverleaf(project, params, eventId => readFleetEvent(daemonApi, eventId)),
    'project-source-reline': rpcRelineProjectSource,
  },
  operations: {
    linkProjectSource: rpcLinkProjectSource,
    bindingRecords: () => sourceSync.bindingRecords(),
    runInteractive: (projects, operation) => sourceSync.runInteractive(projects, operation),
  },
  onConnection: ({ connected }) => { if (!connected) serverReady = false },
  onFrame: handleServerMessage,
  onStop: async reason => {
    http2Recovery.close()
    boundProjectRetry.stop()
    fs.unwatchFile(PROJECT_WORLDS_FILE)
    const closed = sourceSync.closeAll()
    void gitExecutor.close(reason)
    setProgramRunner(null)
    await closed
  },
})
