import { execFile as execFileCb, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { isCompanionPath, isLeanReadingFile } from '../shared/tex-deps.mjs'
import {
  BUILD_TREE_SCOPE_CLOSURE_TRAILER,
  buildTreeMessageBody,
  documentRootsMessageBody,
  isClosureBuildTreeMessage,
  parseBuildTreeTrailer,
  parseDocumentRootsTrailer,
  parseSourceCommitTrailer,
  sameDocumentRoots,
  sourceCommitMessageBody,
} from '../shared/build-tree-trailers.mjs'
import { formatRestoredProseTrailer } from '../shared/restored-prose-trailer.mjs'
import { documentRootsIn } from '../shared/document-roots.mjs'
import { redactProcessError, redactUrlCredentials } from '../shared/redact-url-credentials.mjs'
import { isGeneratedSourceHistoryPath, isQuartoRenderOutput, isSourceFilePath } from '../shared/source-manifest.mjs'
import { DocClosureBuilder, scanQuartoConfigInputs } from '../shared/qmd-doc-closure.mjs'
import { belongsToCourse, deriveCourseBookSpec } from '../shared/course-book-spec.mjs'
import { DECK_PROFILE, SUPPLEMENTAL_PROFILE, qmdChunkSourcedFiles, qmdDeckRenderRoots } from '../shared/qmd-deck-roots.mjs'
import { BOOK_NAMES, QUARTO_NAMES, bookRootsFrom, findQuartoProjectConfigSync, isAnyProjectConfig, isBookProjectType } from '../shared/quarto-project-config.mjs'
import { parseGitPointerFile } from '../shared/checkout-dependency-check.mjs'
import { readClosureConfig } from '../shared/closure-config.mjs'
import { DOCUMENT_FILE, isBookLevelPath, settledTreeWalks, walkDiskSourceMembers, walkMarkdownDependencyClosure } from './disk-source-members.mjs'
import { isLocalGuidancePath } from '../shared/dropped-documents.mjs'
import { renamedToIn } from '../shared/project-renamed.mjs'

import { formatActorTrailers, parseActorTrailers } from '../shared/revision-actor-trailers.mjs'
import { formatGuardedSourcePinTrailer, parseGuardedSourcePinTrailer } from '../shared/guarded-source-pin-trailers.mjs'
import { atomicWrite } from '../shared/atomic-write.mjs'
import { gitHttpInvocation, sourceOperationGitOptions } from '../shared/git-http-credentials.mjs'
import { createSourceTimingLog } from '../shared/source-timing-log.mjs'

const execFile = promisify(execFileCb)
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
// The source operations the server admits (requireSourceOperation in
// shared/teaching-guard.mjs), recorded on the revision commit that carries one.
const SOURCE_OPERATIONS = new Set(['edit', 'rebuild', 'relink', 'base-propagation', 'reline'])
const SOURCE_OPERATION_TRAILER = 'Tlda-Source-Operation'

function recordedSourceOperation(message) {
  const recorded = String(message || '').split('\n')
    .map(line => line.match(/^Tlda-Source-Operation:\s*(\S+)\s*$/)?.[1])
    .filter(Boolean)
  return recorded.length === 1 && SOURCE_OPERATIONS.has(recorded[0]) ? recorded[0] : null
}
// The subject `filteredProjectCommit` writes on every revision-chain commit.
// Named once because it is also how a work branch that is REALLY the chain is
// recognised during migration — see adoptWorkBranch. Two copies of this string
// would drift and the migration would silently stop working.
const REVISION_COMMIT_SUBJECT = 'tlda project revision'
const CLOSURE_BUILD_TREE_SUBJECT = 'tlda closure build tree'
const ADOPTED_REVISION_TRAILER = 'Tlda-Adopted-Revision'
const ADOPTED_REVISION_RE = /^Tlda-Adopted-Revision:\s*([0-9a-f]{40})\s*$/im

function parseAdoptedRevisionTrailer(message) {
  const match = String(message || '').match(ADOPTED_REVISION_RE)
  return match ? match[1].toLowerCase() : null
}

function sourceCommitOf(message) {
  return parseSourceCommitTrailer(message) || parseBuildTreeTrailer(message)
}
// The proposal-ref push either completes in ~2s or hangs 76s+ with the server
// never seeing the request (measured 2026-10-01: hangs of 76–153s, kills at
// the 120s helper default). It carries its own bound rather than that default.
// A retry re-pushes the same immutable content-keyed ref, which the server
// treats as a no-op when the first attempt landed (git-proposals.mjs) and
// admission dedups by (project, revision) (build-queue.mjs admitBuild).
// 60 s, not 10 s: measured on the deck over 2026-10-20/21, completed pushes
// took p50 2.2 s, p90 6.2 s, p99 9.6 s, and 11 were killed at 10 s while the
// server was finishing a build; each kill reported a save as failed that the
// server then admitted anyway. The bound is for a server that never sees the
// request, and a server that answers in 12 s has seen it.
// TLDA_PROPOSAL_PUSH_TIMEOUT_MS overrides it; the timeout test uses 10 s so a
// forced kill does not take a minute per case.
const PROPOSAL_PUSH_TIMEOUT_MS = Number(process.env.TLDA_PROPOSAL_PUSH_TIMEOUT_MS) > 0 ? Number(process.env.TLDA_PROPOSAL_PUSH_TIMEOUT_MS) : 60000
const PROPOSAL_PUSH_ATTEMPTS = 2

function isTransientPushFailure(error, elapsedMs) {
  if (!error || typeof error !== 'object') return false
  if (error.killed === true || error.signal != null) return true
  if (elapsedMs >= PROPOSAL_PUSH_TIMEOUT_MS) return true
  const output = `${error.stdout || ''}\n${error.stderr || ''}\n${error.message || ''}`
  return /timed out|ETIMEDOUT|ECONNRESET|EPIPE|EAI_AGAIN|socket hang up|RPC failed; HTTP (502|503|504)/i.test(output)
}

// What a killed proposal push reports. The bound exists for the hang where
// the server never sees the request, but the same kill also destroys a slow
// server answer — including a refusal — and replaces it with nothing. The
// message states which was observed, with the evidence inline: elapsed time,
// the bound by name, the project and ref, and whatever client output arrived
// before the kill, with when it was observed. No imperative: it states what
// happened. Only "remote:" lines, a WrongHead verdict, or an HTTP status
// count as a server response; local progress does not.
export function describeProposalPushTimeout({ project, revision, proposalRef, elapsedMs, timeoutMs, stdout, stderr, stdoutBytes, stderrBytes, incremental, firstOutputAtMs, lastOutputAtMs, truncated }) {
  const redactedStdout = redactUrlCredentials(String(stdout || ''))
  const redactedStderr = redactUrlCredentials(String(stderr || ''))
  const combined = `${redactedStdout}\n${redactedStderr}`.trim()
  const remoteLineCount = combined ? combined.split('\n').filter(line => /^\s*remote:/i.test(line)).length : 0
  const hasWrongHead = /WrongHead\s+[0-9a-f]{40}/i.test(combined)
  const hasHttp = /RPC failed; HTTP \d{3}/i.test(combined)
  const serverResponded = remoteLineCount > 0 || hasWrongHead || hasHttp
  const shortRev = String(revision || '').slice(0, 12)
  const base = `${project}: proposal push for ${shortRev} to ${proposalRef} timed out after ${elapsedMs}ms (bound PROPOSAL_PUSH_TIMEOUT_MS=${timeoutMs}ms) and the client was killed (SIGTERM)`
  const outBytes = Number.isFinite(stdoutBytes) ? stdoutBytes : Buffer.byteLength(String(stdout || ''), 'utf8')
  const errBytes = Number.isFinite(stderrBytes) ? stderrBytes : Buffer.byteLength(String(stderr || ''), 'utf8')
  const timing = firstOutputAtMs == null ? null : `first byte ${firstOutputAtMs}ms after start, last ${lastOutputAtMs}ms`
  const truncNote = truncated ? ', output truncated at 64MB' : ''
  if (incremental && serverResponded) {
    return `${base}: the server responded and the response was not handled. Server output observed incrementally before the kill (${remoteLineCount} "remote:" line${remoteLineCount === 1 ? '' : 's'}, ${outBytes} bytes stdout, ${errBytes} bytes stderr, ${timing}${truncNote}):\n${combined}`
  }
  if (incremental && !serverResponded) {
    const observed = timing
      ? `${outBytes} bytes stdout, ${errBytes} bytes stderr, ${timing}`
      : `${outBytes} bytes stdout, ${errBytes} bytes stderr, no bytes`
    const tail = combined
      ? `:\n${combined}`
      : '.'
    return `${base}: no server response was seen. Client output observed incrementally before the kill (${observed}; no "remote:" lines, no WrongHead, no HTTP status${truncNote})${tail}`
  }
  if (!incremental && serverResponded) {
    return `${base}: the server responded and the response was not handled. Server output in post-exit capture (${outBytes} bytes stdout, ${errBytes} bytes stderr; incremental capture unavailable under test runner):\n${combined}`
  }
  const tail = combined ? ` Post-exit output:\n${combined}` : ''
  return `${base}: could not determine whether the server responded because incremental capture was unavailable (push ran under a test runner; post-exit stdout ${outBytes} bytes, stderr ${errBytes} bytes, no "remote:" lines). Post-exit output does not prove the server was silent because a killed client's buffered output is discarded before it is reported.${tail}`
}

export function proposalNeedsRebase(reply) {
  return reply?.state === 'killed' && reply.startedOnce === false && reply.terminalReason === 'needs-rebase'
}

export function safeRefPart(value) {
  const part = String(value || '').replace(/[^A-Za-z0-9._-]+/g, '-')
  if (!part || part.startsWith('.') || part.endsWith('.')) throw new Error(`invalid ref component: ${value}`)
  return part
}

// Ordinary projects and item worktrees each have a project branch.
// The primary book checkout uses the course's existing main branch.
export function projectBranchRef(project) {
  return `refs/heads/tlda/${safeRefPart(project)}`
}

// Item worktrees have the same Quarto config as their book. Only the primary
// checkout owns main, including a primary checkout with a separate Git dir.
function isPrimaryBookCheckout(sourceDir, log) {
  if (!QUARTO_NAMES.some(name => fs.existsSync(path.join(sourceDir, name)))) return false
  const root = fs.realpathSync(sourceDir)
  if (root.split(path.sep).includes('_projects')) return false
  const pointer = parseGitPointerFile(root)
  if (pointer.dotGit !== path.join(root, '.git') || pointer.commonDirError
    || (pointer.kind === 'file' && !pointer.gitDirExists)
    || (pointer.commonDir && pointer.gitDir !== pointer.commonDir)) return false
  try {
    const config = findQuartoProjectConfigSync(root, { eligible: isAnyProjectConfig })
    return QUARTO_NAMES.includes(config?.rel) && isBookProjectType(config.parsed.project?.type)
  } catch (error) {
    // A malformed config must still be editable. It cannot establish that
    // this project may write to main.
    log.warn?.(`Cannot identify a book owner in ${root}. Keeping the project branch. ${error.message}`)
    return false
  }
}

// A Quarto page finds its Lean by reading what is under checks/, so a tree that holds
// only what was asked for has to hold that first, with the modules it may import.
function leanSeeds(candidates, treeEntries) {
  if (!candidates.some(file => /\.qmd$/i.test(file))) return []
  const files = [...treeEntries].filter(([file, entry]) => entry.type !== 'tree' && isLeanReadingFile(file)).map(([file]) => file)
  return files.some(isCompanionPath) ? files : []
}

export function createGitProjectSync({
  sourceDir,
  project,
  daemonId,
  bindingId,
  remote = 'tlda',
  branch = 'main',
  documentRoots = [],
  declaredOnlyRoots = [],
  log = console,
  onSubmitted = null,
  onMirrorArrived = () => {},
  runGit = null,
  execFileImpl = execFile,
  // The closure walk, off the main thread by default; a test can run it inline.
  walkDiskSourceMembersImpl = walkDiskSourceMembers,
  resolveActor = null,
  preserveAcceptedBuildTree = false,
} = {}) {
  if (!sourceDir || !project || !daemonId || !bindingId) throw new Error('sourceDir, project, daemonId, and bindingId are required')
  const recordSourceTiming = createSourceTimingLog(log)
  const projectPart = safeRefPart(project)
  const daemonPart = safeRefPart(daemonId)
  const branchPart = safeRefPart(branch)
  const bindingPart = safeRefPart(bindingId)
  // TWO refs, because there are two objects. Conflating them is what broke this.
  //
  // A tracking branch exists so that your work is on a branch.
  //
  // That was answered by RENAMING the revision chain into `refs/heads/`, which
  // gave it a branch's name without making it a branch. The chain is the
  // publishing projection: `filteredProjectCommit` keeps the document roots and
  // their dependency closure and drops everything else, so the "branch" held a
  // SUBSET of the person's tracked files. Measured 2026-08-25 on a checkout with
  // `demo.md` and `notes.txt` committed: the branch contained `demo.md` alone.
  //
  // A branch you cannot stand on without losing files is one nobody stands on,
  // so the daemon committed to a branch the person was not on, their own branch
  // never moved, and their working tree was dirty against it from the first edit
  // — which is why `git checkout` and `tlda project remote pull` both refused
  // forever. With a daemon-managed branch checked out the daemon commits and
  // pushes; otherwise it does not.
  //
  //   revisionRef   the chain. Filtered, internal, never a branch. It is the
  //                 parent of the next revision, what recover() re-pushes after
  //                 a restart, and what members() lists. Nothing about it
  //                 changes here except that it keeps its own name.
  //   workBranchRef the person's branch. The real settled tree, standable,
  //                 advanced under them on every settle.
  const revisionRef = `refs/tlda/project/${projectPart}`
  const bookOwner = !preserveAcceptedBuildTree && isPrimaryBookCheckout(sourceDir, log)
  const workBranchRef = bookOwner ? 'refs/heads/main' : projectBranchRef(project)
  const shortBranch = workBranchRef.slice('refs/heads/'.length)
  const localRef = revisionRef
  const appliedRef = `refs/tlda/applied/${bindingPart}`
  const sharedRef = `refs/tlda/source/${projectPart}`
  const fetchedRef = `refs/tlda/fetched/${projectPart}`
  let chain = Promise.resolve()
  // One object per operation, for what its parts share: several commits of one
  // save ask who made the edit, and share the time they may wait for it.
  let operationUnderWay = {}
  // The settled revision settle() last submitted. A watch settle and a
  // recovery settle can both be queued for one save and both run through this
  // chain; the second yields the same revision and must not push it again.
  let lastSubmittedRevision = null
  // At most the current proposal can still be refused before its build starts.
  let pendingProposal = null
  let pendingRevisionAttribution = null
  // Phase marks of the room submit in flight (see the submitRoomFiles export).
  let roomSubmitPhases = null
  const markRoomSubmit = name => { roomSubmitPhases?.marks.push([name, Date.now()]) }
  // Diagnostic counter so consecutive settle outcomes for this project can
  // be grouped in the log (a settle that keeps returning without pushing
  // is otherwise indistinguishable from progress there).
  let settleCycle = 0
  let configuredRoots = []
  // A project's documents are exactly its declared roots, and all of them are
  // equal; `mainFile` is only the document opened by default and adds nothing
  // here. It used to add a TeX primary when the declarations held none, and
  // only when this runtime had been told it: a runtime started from the
  // bindings file was not, and eiv-paper published 3 of its 118 files. The
  // server declares main files as roots (project-store declareMainFileRoots),
  // so nothing here depends on which start path ran.
  function setDocumentRoots(values = []) {
    configuredRoots = [...new Set(values
      .map(value => typeof value?.path === 'string' && value.path ? value.path : value)
      .map(value => String(value || '').replace(/\\/g, '/').replace(/^\/+/, ''))
      .filter(Boolean))]
  }
  setDocumentRoots(documentRoots)
  // Roots the project declares with a format no extension infers (a filed
  // Lean document). Inference never yields them, so a binding that infers its
  // roots from the branch -- a source room -- would leave them out of every
  // revision. They join the inferred roots, and only there: a binding with
  // configured roots already names what it publishes.
  let addedRoots = []
  function setDeclaredOnlyRoots(values = []) {
    addedRoots = [...new Set(values
      .map(value => typeof value?.path === 'string' ? value.path : value)
      .map(value => String(value || '').replace(/\\/g, '/').replace(/^\/+/, ''))
      .filter(Boolean))]
  }
  setDeclaredOnlyRoots(declaredOnlyRoots)

  // The manager's internal target may carry credentials. Both child-process
  // seams strip URL userinfo and pass the header in this invocation's env.
  // Retain error redaction for legacy configuration and server output.
  function checkoutGitInvocation(args, options) {
    // If the checkout's .git goes away while its watcher is alive, Git must
    // fail here instead of finding a different repository above it.
    const env = { ...process.env, ...options.env, GIT_DIR: path.resolve(sourceDir, '.git'), GIT_WORK_TREE: path.resolve(sourceDir) }
    delete env.GIT_COMMON_DIR
    return gitHttpInvocation(args, { ...options, cwd: sourceDir, env })
  }

  async function git(args, options = {}) {
    try {
      const invocation = checkoutGitInvocation(args, { encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024, ...options })
      if (runGit) return await runGit(invocation.args, invocation.options)
      return await execFileImpl('git', invocation.args, invocation.options)
    } catch (error) {
      throw redactProcessError(error)
    }
  }

  // The proposal push with incremental capture. A SIGTERMed client's buffered
  // output is what a post-exit read throws away, so this keeps every chunk as
  // it arrives and reports it when the bound fires. Under a test runner there
  // is no child to watch, so a timeout there reports post-exit output with
  // the capture gap named rather than guessed.
  async function runProposalPush(args, { revision, proposalRef, timeoutMs, target, sourceOperation, teaching }) {
    const sourceOptions = sourceOperationGitOptions(target, sourceOperation, teaching)
    const startedAt = Date.now()
    if (runGit) {
      try {
        return await git(args, { ...sourceOptions, timeout: timeoutMs })
      } catch (error) {
        const elapsedMs = Date.now() - startedAt
        if (error && typeof error === 'object' && elapsedMs >= timeoutMs && (error.killed === true || error.signal != null)) {
          const stdout = String(error.stdout || '')
          const stderr = String(error.stderr || '')
          const message = describeProposalPushTimeout({
            project, revision, proposalRef, elapsedMs, timeoutMs, stdout, stderr,
            stdoutBytes: Buffer.byteLength(stdout, 'utf8'), stderrBytes: Buffer.byteLength(stderr, 'utf8'),
            incremental: false, firstOutputAtMs: null, lastOutputAtMs: null, truncated: false,
          })
          const previous = String(error.message || '')
          error.message = message
          if (typeof error.stack === 'string' && previous && error.stack.startsWith('Error: ')) {
            error.stack = `Error: ${message}${error.stack.slice(`Error: ${previous}`.length)}`
          }
        }
        throw error
      }
    }
    return await new Promise((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      let stdoutBytes = 0
      let stderrBytes = 0
      let firstOutputAtMs = null
      let lastOutputAtMs = null
      let truncated = false
      const MAX_OUTPUT = 64 * 1024 * 1024
      const noteOutput = () => {
        const atMs = Date.now() - startedAt
        if (firstOutputAtMs === null) firstOutputAtMs = atMs
        lastOutputAtMs = atMs
      }
      let child
      try {
        const invocation = checkoutGitInvocation(args, sourceOptions)
        child = spawn('git', invocation.args, invocation.options)
      } catch (spawnError) {
        reject(redactProcessError(spawnError))
        return
      }
      let settled = false
      const timer = setTimeout(() => {
        // Report on the bound, not on the grandchildren: a hook holding the
        // pipes open keeps `close` back past the kill (measured 20.7s on a
        // 10s bound), while execFile reports in 3.0s on a 3s bound. The chunks
        // so far are the evidence; nothing further from this client matters.
        if (settled) return
        settled = true
        try { child.kill('SIGTERM') } catch {
          // Already exited; the kill is best-effort.
        }
        try { child.stdout.destroy() } catch {
          // Already closed; releasing the pipe is best-effort.
        }
        try { child.stderr.destroy() } catch {
          // Already closed; releasing the pipe is best-effort.
        }
        const elapsedMs = Date.now() - startedAt
        const message = describeProposalPushTimeout({
          project, revision, proposalRef, elapsedMs, timeoutMs, stdout, stderr,
          stdoutBytes, stderrBytes, incremental: true, firstOutputAtMs, lastOutputAtMs, truncated,
        })
        const timeoutError = new Error(message)
        timeoutError.killed = true
        timeoutError.signal = 'SIGTERM'
        timeoutError.code = null
        timeoutError.stdout = stdout
        timeoutError.stderr = stderr
        timeoutError.cmd = redactUrlCredentials(`git ${args.join(' ')}`)
        reject(redactProcessError(timeoutError))
      }, timeoutMs)
      child.stdout.on('data', chunk => {
        noteOutput()
        stdoutBytes += chunk.length
        if (stdoutBytes + stderrBytes <= MAX_OUTPUT) stdout += chunk.toString('utf8')
        else truncated = true
      })
      child.stderr.on('data', chunk => {
        noteOutput()
        stderrBytes += chunk.length
        if (stdoutBytes + stderrBytes <= MAX_OUTPUT) stderr += chunk.toString('utf8')
        else truncated = true
      })
      child.on('error', spawnError => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(redactProcessError(spawnError))
      })
      child.on('close', (code, signal) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code === 0) {
          resolve({ stdout, stderr })
          return
        }
        const cmdText = redactUrlCredentials(`git ${args.join(' ')}`)
        const failure = new Error(`Command failed: ${cmdText}\n${redactUrlCredentials(String(stderr || ''))}`)
        failure.code = code
        failure.signal = signal ?? null
        failure.stdout = stdout
        failure.stderr = stderr
        failure.cmd = cmdText
        reject(redactProcessError(failure))
      })
    })
  }

  async function rev(ref) {
    try { return (await git(['rev-parse', '--verify', `${ref}^{commit}`])).stdout.trim() } catch { return null }
  }

  function normalizeSha(value) {
    return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value.trim()) ? value.trim().toLowerCase() : null
  }

  async function readRefs(names, { withSubject = false } = {}) {
    const format = withSubject ? '%(refname)%00%(objectname)%00%(subject)' : '%(refname)%00%(objectname)'
    const wanted = new Set(names)
    const { stdout } = await git(['for-each-ref', `--format=${format}`, ...names])
    const found = new Map()
    for (const line of stdout.split('\n')) {
      if (!line) continue
      const [name, sha, ...rest] = line.split('\0')
      if (!wanted.has(name) || !sha) continue
      found.set(name, withSubject ? { sha, subject: rest.join('\0').trim() } : sha)
    }
    return found
  }

  // The act, stamped on the commit that carries it. `resolveActor` answers
  // from what the owning process already observed — the daemon's edit records
  // — and the commit is the only channel that reaches the server with the
  // revision itself, so the stamp is written here rather than sent alongside.
  // One actor per revision is lossy by construction: a revision carries a
  // whole tree and its files can have different authors. This answers "whose
  // push", never "whose line".
  //
  // Never throws and never blocks the commit: a lookup that failed must cost
  // the name, not the revision. The fallback is an explicit marked unknown,
  // not a blank — absence means the commit predates recording.
  //
  // `treeish` is what this commit carries, so the resolver can match a record
  // to content the commit actually holds rather than to the file's name.
  function committedReader(treeish) {
    return async member => {
      try { return (await git(['cat-file', 'blob', `${treeish}:${member}`])).stdout } catch { return null }
    }
  }
  async function resolveAttribution(members, treeish, revisionActor = null, fallbackActor = null) {
    try {
      const resolved = revisionActor || (typeof resolveActor === 'function'
        ? await resolveActor(Array.isArray(members) ? members : [], committedReader(treeish), operationUnderWay)
        : { unknown: 'actor-unresolved' })
      // A pending admission consumed the original observations. On a late
      // refusal, credit any newer edit first, then fall back to that saver.
      const actor = resolved?.actor || (resolved?.unknown === 'no-observed-edit' && fallbackActor)
      const body = actor
        ? formatActorTrailers({ actor, daemon: daemonId })
        : formatActorTrailers({ daemon: daemonId, unknown: resolved?.unknown || 'no-observed-edit' })
      return { body, consume: revisionActor ? null : resolved?.consume ?? null }
    } catch (error) {
      log.warn?.(`${project}: revision actor lookup failed: ${error?.message || error}`)
      return { body: formatActorTrailers({ daemon: daemonId, unknown: 'record-failed' }), consume: null }
    }
  }

  // Consume the observations selected when the revision was stamped, after
  // admission or after proving that the same inputs are already accepted.
  async function settleActorRecords(revision) {
    if (pendingRevisionAttribution?.revision !== revision) return
    const { consume } = pendingRevisionAttribution
    pendingRevisionAttribution = null
    try {
      await consume?.(revision)
    } catch (error) {
      log.warn?.(`${project}: revision actor settle failed for ${String(revision).slice(0, 12)}: ${error?.message || error}`)
    }
  }

  /** The full ref HEAD is on, or null when HEAD is detached. */
  async function currentBranchRef({ strict = false } = {}) {
    try { return (await git(['symbolic-ref', '-q', 'HEAD'])).stdout.trim() || null } catch (error) {
      if (strict && error.code !== 1) throw error
      return null
    }
  }

  // TWO ways a work branch turns out to be the revision chain wearing a
  // branch's name, and a project falls into one or the other depending on
  // when it was created.
  //
  // Both refs present and related: promotion created the branch AT the old
  // ref and left the old ref in place, so a repository that lived through
  // the rename has both.
  //
  // Or the branch's own tip is a chain commit. A project created AFTER the
  // rename never had the old ref at all — the branch was made directly, so
  // there is nothing to compare it against. Measured on such a project: the
  // branch held `tlda project revision` commits and `refs/tlda/project/<p>`
  // did not exist, so requiring both refs refused to migrate it and
  // relinking could not fix it. That is most projects created recently.
  //
  // The subject is the discriminator because this file writes it: a chain
  // commit says REVISION_COMMIT_SUBJECT, a settled one says `tlda settled
  // edit cluster`. It is not a heuristic about someone else's commits.
  //
  // What is NOT adopted is a branch holding real settled work, which is
  // what standOnWorkBranch creates at HEAD on a new link. Adopting that
  // made `recover()` push it as an outstanding revision that had never been
  // sent — one extra admission in the readmit test.
  //
  // FORWARD ONLY, and never on a guess. The branch ahead of the chain (or no
  // chain yet, with a chain-subject tip) is the migration and moves it. The
  // chain ahead of the branch is left alone: a clean checkout settles to HEAD,
  // so a chain-subject tip stays put while the chain advances, and re-adopting
  // it in every new process moved the chain BACK and minted a revision of an
  // unchanged checkout at each restart (testing, 22-25 October: 17 projects,
  // 510 of 581 failed builds). DIVERGENT refs are left alone too and said so:
  // the chain is the record of what was submitted, and the branch's commits
  // stay reachable through the branch.
  async function adoptionTarget(branchTip, chainTip, knownSubject = null) {
    if (!branchTip || branchTip === chainTip) return null
    const tipSubject = knownSubject ?? (await git(['log', '-1', '--format=%s', branchTip])).stdout.trim()
    if (!chainTip) return tipSubject === REVISION_COMMIT_SUBJECT ? branchTip : null
    if (await isAncestorStrict(chainTip, branchTip)) return branchTip
    if (await isAncestorStrict(branchTip, chainTip)) return null
    if (tipSubject === REVISION_COMMIT_SUBJECT) {
      log.warn?.(`${project}: ${workBranchRef} (${branchTip.slice(0, 12)}) and ${revisionRef} (${chainTip.slice(0, 12)}) have diverged; the chain is left where it is`)
    }
    return null
  }

  // Ancestry where a wrong answer moves a ref. `merge-base --is-ancestor` exits
  // 1 for "no"; a timeout, a missing object or a broken repository is an error,
  // and answering false for it is how adoption would decide on a failure.
  async function isAncestorStrict(older, newer) {
    try {
      await git(['merge-base', '--is-ancestor', older, newer])
      return true
    } catch (error) {
      if (error?.code === 1 && !error.killed && error.signal == null) return false
      throw new Error(`could not tell whether ${older.slice(0, 12)} is an ancestor of ${newer.slice(0, 12)}: ${error?.message || error}`)
    }
  }

  /**
   * Hand the branch name over to the person's real work, once per process.
   *
   * The rename that created this mess left `revisionRef` frozen at the moment of
   * promotion while the branch kept advancing, so the newer projection commits
   * are reachable ONLY through the branch. This carries the chain forward onto
   * its own name FIRST, so that when the branch starts holding real settled
   * trees nothing that was ever committed becomes unreachable. Nothing is
   * deleted; a ref is moved forward along its own history.
   *
   * `refs/heads/tlda` and `refs/heads/tlda/<p>` cannot coexist, because git
   * stores heads as paths and a file cannot also be a directory. A repository
   * that already has a branch literally named `tlda` keeps syncing — the
   * revision chain does not depend on the branch existing — and is told why its
   * work branch is missing. Deleting somebody's branch to make room is not ours
   * to do.
   *
   * Memoized so a blocked repository says it once rather than on every settle.
   */
  let workBranchAdoption = null
  function adoptWorkBranch() {
    // Only tlda/<project> ever doubled as a revision chain. Main can contain
    // an old revision without being that chain.
    if (bookOwner) return { ok: true }
    workBranchAdoption ||= (async () => {
      try {
        // One decision per read of the two refs, retried once when the chain
        // ref moved between the read and the write (the expected-old value on
        // `update-ref` refuses that). These refs live in a common `.git` that
        // every item worktree of a course shares, so a concurrent writer is real.
        for (let attempt = 1; ; attempt += 1) {
          const refs = await readRefs(['refs/heads/tlda', workBranchRef, revisionRef], { withSubject: true })
          if (refs.has('refs/heads/tlda')) {
            log.warn?.(`${project}: this checkout has a branch named "tlda", which blocks the branch tlda/${projectPart}. Syncing continues; rename that branch to get your work branch.`)
            return { ok: false, reason: 'blocked-by-tlda-branch' }
          }
          const branchEntry = refs.get(workBranchRef)
          const branchTip = branchEntry?.sha || null
          const chainTip = refs.get(revisionRef)?.sha || null
          const target = await adoptionTarget(branchTip, chainTip, branchEntry?.subject ?? null)
          if (!target) return { ok: true }
          try {
            await git(['update-ref', revisionRef, target, chainTip || ''])
            return { ok: true }
          } catch (error) {
            if (attempt >= 2) throw new Error(`${revisionRef} moved again while adopting ${workBranchRef}: ${error.message}`)
          }
        }
      } catch (error) {
        log.warn?.(`${project}: could not adopt the work branch ${workBranchRef}: ${error.message}`)
        return { ok: false, reason: error.message }
      }
    })()
    return workBranchAdoption
  }

  async function isAncestor(older, newer) {
    if (!older || !newer) return false
    try { await git(['merge-base', '--is-ancestor', older, newer]); return true } catch { /* not an ancestor or missing object */ return false }
  }

  async function commitExists(commit) {
    if (!commit || !/^[0-9a-f]{40}$/i.test(commit)) return false
    try { await git(['cat-file', '-e', `${commit}^{commit}`]); return true } catch { /* commit not present in this repo */ return false }
  }

  async function isClosureBuildTree(commit) {
    if (!commit) return false
    try {
      const message = (await git(['log', '-1', '--format=%B', commit])).stdout
      return isClosureBuildTreeMessage(message)
    } catch {
      /* commit unreadable or missing */
      return false
    }
  }

  async function fileEntriesOf(commit) {
    const entries = new Map()
    const stdout = (await git(['ls-tree', '-r', '-z', commit])).stdout
    for (const record of stdout.split('\0').filter(Boolean)) {
      const tab = record.indexOf('\t')
      if (tab < 0) continue
      const [mode, type, sha] = record.slice(0, tab).split(/\s+/)
      if (type !== 'tree') entries.set(record.slice(tab + 1), { mode, type, sha })
    }
    return entries
  }

  async function headMatchesClosureBuildTree(head, buildTree) {
    const [headEntries, buildEntries] = await Promise.all([fileEntriesOf(head), fileEntriesOf(buildTree)])
    for (const [file, expected] of buildEntries) {
      const actual = headEntries.get(file)
      if (!actual || actual.mode !== expected.mode || actual.sha !== expected.sha) return false
    }
    return true
  }

  // Compute the closure path set of this project at an immutable commit
  // `sourceCommit` (read-only, touching no checkout refs or working tree).
  // Used on legacy-to-closure transitions so a legacy full-repo `shadow-mirror`
  // seed (which carried all ~742 course files) never puts non-closure files
  // into the synthetic 3-way merge base.
  async function closurePathsAt(sourceCommit) {
    const selectiveEligible = configuredRoots.length > 0
      && configuredRoots.every(file => /\.(?:qmd|html?|md|markdown)$/i.test(file))
    const archiveDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tlda-closure-paths-'))
    const archive = path.join(archiveDir, 'tree.tar')
    const extracted = path.join(archiveDir, 'tree')
    await fs.promises.mkdir(extracted)
    const walks = settledTreeWalks(extracted)
    try {
      if (!selectiveEligible) {
        await git(['archive', '--format=tar', `--output=${archive}`, sourceCommit])
        await execFileImpl('tar', ['-xf', archive, '-C', extracted], { timeout: 30000 })
      }
      const treeEntries = new Map()
      for (const record of (await git(['ls-tree', '-r', '-t', '-z', sourceCommit])).stdout.split('\0').filter(Boolean)) {
        const tab = record.indexOf('\t')
        if (tab < 0) continue
        const [mode, type, sha] = record.slice(0, tab).split(/\s+/)
        treeEntries.set(record.slice(tab + 1), { mode, type, sha })
      }
      const paths = [...treeEntries.entries()]
        .filter(([, entry]) => entry.type !== 'tree')
        .map(([file]) => file)
      const inferredRoots = configuredRoots.length
        ? configuredRoots.filter(root => treeEntries.has(root))
        : (await documentRootsIn(paths, async file => {
            try { return await fs.promises.readFile(path.join(extracted, file), 'utf8') } catch { /* unreadable candidate root */ return null }
          })).map(root => root.path)
      const regularFile = entry => entry?.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755')
      const computedRoots = configuredRoots.length
        ? inferredRoots
        : [...inferredRoots, ...addedRoots.filter(root => regularFile(treeEntries.get(root)) && !inferredRoots.includes(root))]
      if (!computedRoots.length) return new Set()
      const qmdRoots = computedRoots.filter(file => /\.qmd$/i.test(file))
      const candidates = computedRoots.filter(file => configuredRoots.includes(file)
        || !(/\.html?$/i.test(file) && qmdRoots.some(root => isQuartoRenderOutput(file, root))))
      const htmlRoots = candidates.filter(file => /\.html?$/i.test(file))
      const htmlFiles = htmlRoots.length
        ? paths.filter(file => isSourceFilePath(file, { format: 'html', mainFile: htmlRoots[0] }))
        : []
      const qmdClosureDeps = { deriveCourseBookSpec, qmdDeckRenderRoots, qmdChunkSourcedFiles }
      if (selectiveEligible) {
        const materialized = new Set()
        const materializePaths = async wanted => {
          const fresh = [...new Set(wanted)].filter(p => treeEntries.has(p) && !materialized.has(p))
          if (!fresh.length) return
          await git(['archive', '--format=tar', `--output=${archive}`, sourceCommit, '--', ...fresh])
          await execFileImpl('tar', ['-xf', archive, '-C', extracted], { timeout: 30000 })
          for (const p of fresh) {
            materialized.add(p)
            if (treeEntries.get(p)?.type !== 'tree') continue
            for (const key of treeEntries.keys()) {
              if (key === p || key.startsWith(`${p}/`)) materialized.add(key)
            }
          }
        }
        const resolveForMaterialization = rel => {
          const seen = new Set()
          let current = rel
          for (;;) {
            if (!current || seen.has(current)) return null
            seen.add(current)
            if (treeEntries.has(current)) return materialized.has(current) ? null : current
            const parts = current.split('/')
            let linkPrefix = null
            for (let index = parts.length - 1; index >= 1; index--) {
              const prefix = parts.slice(0, index).join('/')
              const entry = treeEntries.get(prefix)
              if (!entry) continue
              if (entry.mode !== '120000') return null
              linkPrefix = prefix
              break
            }
            if (!linkPrefix) return null
            if (!materialized.has(linkPrefix)) return linkPrefix
            let text
            try { text = fs.readlinkSync(path.join(extracted, linkPrefix)) } catch { /* unreadable materialized symlink */ return null }
            const rest = parts.slice(linkPrefix.split('/').length).join('/')
            const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(linkPrefix), text, rest))
            if (resolved.startsWith('..') || path.posix.isAbsolute(resolved)) return null
            current = resolved
          }
        }
        const metadataSeeds = []
        for (const candidate of candidates) {
          let dir = path.posix.dirname(candidate)
          for (;;) {
            const prefix = dir === '.' ? '' : `${dir}/`
            metadataSeeds.push(`${prefix}_metadata.yml`, `${prefix}_metadata.yaml`)
            if (dir === '.' || dir === '/') break
            dir = path.posix.dirname(dir)
          }
        }
        await materializePaths([
          ...leanSeeds(candidates, treeEntries),
          ...QUARTO_NAMES,
          ...BOOK_NAMES,
          `_quarto-${DECK_PROFILE}.yml`,
          `_quarto-${DECK_PROFILE}.yaml`,
          `_quarto-${SUPPLEMENTAL_PROFILE}.yml`,
          `_quarto-${SUPPLEMENTAL_PROFILE}.yaml`,
          '_quarto-reader.yml',
          '_quarto-reader.yaml',
          '_quarto.yml.local',
          '_quarto.yaml.local',
          '.closure',
          ...metadataSeeds,
        ])
        const considerExtensionPath = (consider, rawPath) => {
          consider(rawPath)
          if (rawPath && rawPath.startsWith('_extensions/')) {
            const tail = rawPath.slice('_extensions/'.length)
            for (const key of treeEntries.keys()) {
              if (key.startsWith('_extensions/') && (key === rawPath || key.endsWith(`/${tail}`))) consider(key)
            }
          }
        }
        for (;;) {
          const need = new Set()
          const consider = rel => {
            const next = resolveForMaterialization(rel)
            if (next) need.add(next)
          }
          const roundClosureConfig = readClosureConfig(extracted)
          const roundManifestConfig = findQuartoProjectConfigSync(extracted, { eligible: isAnyProjectConfig, fallback: true })
          const roundManifestItems = roundManifestConfig ? bookRootsFrom(roundManifestConfig.parsed) : []
          for (const candidate of candidates) consider(candidate)
          for (const declared of roundClosureConfig.includes) consider(declared)
          for (const candidate of candidates) {
            if (/\.qmd$/i.test(candidate)) {
              const dead = roundManifestItems.filter(item => item !== candidate)
              const walk = await walkMarkdownDependencyClosure(candidate, extracted, {
                exclude: [...roundClosureConfig.excludes, ...dead],
              })
              for (const item of walk.missing) consider(item.path)
              try {
                const configScan = scanQuartoConfigInputs(extracted, candidate, qmdClosureDeps)
                for (const item of configScan.missing || []) considerExtensionPath(consider, item.path)
                for (const probed of configScan.probed || []) consider(probed)
              } catch {
                /* partial extracted tree during selective population */
              }
              try {
                const docClosure = await new DocClosureBuilder(extracted, candidate, qmdClosureDeps, {
                  requireComplete: false,
                  allowUnlisted: true,
                }).build()
                for (const item of docClosure.missing || []) considerExtensionPath(consider, item.path)
                for (const probed of docClosure.probed || []) consider(probed)
              } catch {
                /* partial extracted tree during selective population */
              }
            } else if (/\.(?:md|markdown)$/i.test(candidate)) {
              const walk = await walks.document(candidate, { markdownOnly: true })
              for (const item of walk.missing) consider(item.path)
            }
          }
          for (const file of materialized) {
            if (treeEntries.get(file)?.mode !== '120000') continue
            try {
              const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), fs.readlinkSync(path.join(extracted, file))))
              if (!target.startsWith('..') && !path.posix.isAbsolute(target)) consider(target)
            } catch {
              /* unreadable materialized symlink during selective population */
            }
          }
          if (!need.size) break
          await materializePaths([...need])
        }
      }
      const closureConfig = readClosureConfig(extracted)
      const manifestConfig = findQuartoProjectConfigSync(extracted, { eligible: isAnyProjectConfig, fallback: true })
      const manifestItems = manifestConfig ? bookRootsFrom(manifestConfig.parsed) : []
      const excludedByConfig = file => closureConfig.excludes.some(prefix => file === prefix || file.startsWith(`${prefix}/`))
      const rawPaths = new Set()
      if (treeEntries.has('.closure')) rawPaths.add('.closure')
      for (const localConfig of ['_quarto.yml.local', '_quarto.yaml.local']) {
        if (treeEntries.has(localConfig)) rawPaths.add(localConfig)
      }
      for (const declared of closureConfig.includes) {
        if (treeEntries.get(declared)?.type === 'tree') {
          for (const [file, entry] of treeEntries) {
            if (entry.type !== 'tree' && file.startsWith(`${declared}/`) && !excludedByConfig(file)) rawPaths.add(file)
          }
        } else {
          rawPaths.add(declared)
        }
      }
      for (const candidate of candidates) {
        if (/\.qmd$/i.test(candidate)) {
          const deadItems = manifestItems.filter(item => item !== candidate)
          const walk = await walkMarkdownDependencyClosure(candidate, extracted, {
            exclude: [...closureConfig.excludes, ...deadItems],
          })
          for (const file of walk.files || []) rawPaths.add(file)
          try {
            const configScan = scanQuartoConfigInputs(extracted, candidate, qmdClosureDeps)
            for (const file of configScan.files || []) rawPaths.add(file)
          } catch {
            /* best-effort config scan on legacy commit */
          }
          try {
            const docClosure = await new DocClosureBuilder(extracted, candidate, qmdClosureDeps, {
              requireComplete: false,
              allowUnlisted: true,
            }).build()
            for (const file of docClosure.files || []) rawPaths.add(file)
          } catch {
            /* best-effort doc closure scan on legacy commit */
          }
        } else if (/\.html?$/i.test(candidate)) {
          for (const file of htmlFiles) rawPaths.add(file)
        } else {
          const walked = await walks.document(candidate, { documentRoots: candidates })
          for (const file of walked.files || []) rawPaths.add(file)
        }
      }
      // Resolve symlink chains to canonical tree entries plus symlink prefixes.
      const resolved = new Set()
      const resolveThrough = async (member, links, seen = new Set()) => {
        if (treeEntries.has(member)) return member
        const parts = member.split('/')
        for (let index = parts.length - 1; index >= 1; index--) {
          const prefix = parts.slice(0, index).join('/')
          const entry = treeEntries.get(prefix)
          if (!entry) continue
          if (entry.mode !== '120000') return null
          const target = (await git(['cat-file', 'blob', entry.sha])).stdout.trim()
          const next = path.posix.normalize(path.posix.join(path.posix.dirname(prefix), target, parts.slice(index).join('/')))
          if (next.startsWith('..') || next.startsWith('/') || seen.has(next)) return null
          seen.add(next)
          links.add(prefix)
          return resolveThrough(next, links, seen)
        }
        return null
      }
      for (const rawPath of rawPaths) {
        const rel = String(rawPath || '').replace(/^\.\//, '').replace(/\\/g, '/')
        if (!rel || rel === '.') continue
        const direct = treeEntries.get(rel)
        if (direct) {
          if (direct.type === 'tree') {
            for (const [file, entry] of treeEntries) {
              if (entry.type !== 'tree' && file.startsWith(`${rel}/`)) resolved.add(file)
            }
          } else {
            resolved.add(rel)
          }
          continue
        }
        const links = new Set()
        const canonical = await resolveThrough(rel, links)
        if (canonical && treeEntries.get(canonical)?.type !== 'tree') resolved.add(canonical)
        for (const link of links) if (treeEntries.get(link)?.type !== 'tree') resolved.add(link)
      }
      const followed = new Set()
      for (;;) {
        const pending = [...resolved].filter(file => treeEntries.get(file)?.mode === '120000' && !followed.has(file))
        if (!pending.length) break
        for (const linkPath of pending) {
          followed.add(linkPath)
          const entry = treeEntries.get(linkPath)
          const targetText = (await git(['cat-file', 'blob', entry.sha])).stdout.trim()
          const next = path.posix.normalize(path.posix.join(path.posix.dirname(linkPath), targetText))
          if (!next || next.startsWith('..') || next.startsWith('/')) continue
          const targetEntry = treeEntries.get(next)
          if (targetEntry?.type === 'tree') continue
          if (targetEntry) {
            resolved.add(next)
            continue
          }
          const links = new Set()
          const canonical = await resolveThrough(next, links)
          if (canonical && treeEntries.get(canonical)?.type !== 'tree') resolved.add(canonical)
          for (const link of links) if (treeEntries.get(link)?.type !== 'tree') resolved.add(link)
        }
      }
      return resolved
    } finally {
      await walks.close()
      await fs.promises.rm(archiveDir, { recursive: true, force: true })
    }
  }

  // Construct a closure-scoped merge base commit from `sourceCommit` restricted
  // strictly to `allowedPaths` (`paths(B_new) ∪ (paths(R_common) ∩ closurePathsAt(sourceCommit))`).
  // Used during legacy-to-closure transitions so non-closure files in HEAD are
  // absent from both the base and B_new and are never treated as deleted by `merge-tree`.
  async function buildSyntheticClosureBase(sourceCommit, allowedPaths) {
    const sourceEntries = await fileEntriesOf(sourceCommit)
    // No filtering is needed when the base already contains only allowed files.
    if ([...sourceEntries.keys()].every(file => allowedPaths.has(file))) return sourceCommit
    const tmpIndex = path.join(os.tmpdir(), `tlda-closure-base-${projectPart}-${process.pid}-${randomUUID()}.index`)
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
    try {
      await git(['read-tree', '--empty'], { env })
      const picked = [...allowedPaths].filter(p => sourceEntries.has(p)).sort()
      // Never write a path beneath a symlink or file entry in the same tree.
      const nonDir = new Set(picked.filter(p => sourceEntries.get(p).mode === '120000' || sourceEntries.get(p).type === 'blob'))
      const safe = picked.filter(p => {
        for (let slash = p.indexOf('/'); slash > 0; slash = p.indexOf('/', slash + 1)) {
          if (nonDir.has(p.slice(0, slash))) return false
        }
        return true
      })
      if (safe.length) {
        const indexArgs = ['update-index', '--add']
        for (const p of safe) {
          const entry = sourceEntries.get(p)
          indexArgs.push('--cacheinfo', `${entry.mode},${entry.sha},${p}`)
        }
        await git(indexArgs, { env })
      }
      const tree = (await git(['write-tree'], { env })).stdout.trim()
      return (await git(['commit-tree', tree, '-m', 'tlda closure merge base'])).stdout.trim()
    } finally {
      await fs.promises.rm(tmpIndex, { force: true })
    }
  }

  async function unresolved() {
    return (await git(['diff', '--name-only', '--diff-filter=U', '-z'])).stdout.split('\0').filter(Boolean)
  }

  // Whether `_quarto.yml`, `bin/`, `shared/` and `_extensions/` are this project's
  // own. In a course they are the book's. A source room stands on a revision and not
  // in the checkout, so it cannot tell, and keeps what was accepted.
  let ownsBookPathsPromise = null
  function ownsBookPaths() {
    if (preserveAcceptedBuildTree || belongsToCourse(sourceDir)) return Promise.resolve(false)
    ownsBookPathsPromise ||= (async () => {
      const listing = (await git(['worktree', 'list', '--porcelain'])).stdout
      return !belongsToCourse(sourceDir, listing.match(/^worktree (.+)$/m)?.[1] ?? null)
    })().catch(error => { ownsBookPathsPromise = null; throw error })
    return ownsBookPathsPromise
  }

  async function filteredProjectCommit(workingCommit, { acceptedParent = null, namesBuildTree = false, extraTrailers = null, buildTreeCommit = null, baseTreeCommit = null, sourceOperation = null, acceptedOverlayPaths = null, revisionActor = null, fallbackActor = null, requireSourceCommit = false, markPhase } = {}) {
    // A pinned overlay changes files within the accepted project. Reuse its
    // recorded roots so a dependency on disk cannot become a new document.
    const pinnedRoots = acceptedOverlayPaths
      ? parseDocumentRootsTrailer((await git(['log', '-1', '--format=%B', acceptedParent])).stdout)
      : null
    const projectionRoots = pinnedRoots ?? configuredRoots
    // Selective population is eligible when every configured root is qmd, html
    // or Markdown: the qmd branch runs only the markdown walker over fixed
    // config files, the html branch reads no bytes at all, and a Markdown root
    // takes the generic branch, whose walk the fixpoint below repeats. That walk
    // never reaches a TeX document (the markdown walker's allowlist has no
    // .tex), so only a TeX root keeps bulk extraction and TeX resolution is
    // unchanged.
    // Checked on projectionRoots rather than post-filter candidates: the filter
    // only removes html render-outputs, so the two predicates are equivalent,
    // and projectionRoots is known before anything is extracted.
    const selectiveEligible = projectionRoots.length > 0
      && projectionRoots.every(file => /\.(?:qmd|html?|md|markdown)$/i.test(file))
    const archiveDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tlda-project-tree-'))
    const archive = path.join(archiveDir, 'tree.tar')
    const extracted = path.join(archiveDir, 'tree')
    await fs.promises.mkdir(extracted)
    // Selective population below adds files to the tree between its rounds, but
    // only Markdown walks run there, and they keep no memo; every TeX walk runs
    // once the tree is whole.
    const walks = settledTreeWalks(extracted)
    try {
      if (!selectiveEligible) {
        await git(['archive', '--format=tar', `--output=${archive}`, workingCommit])
        await execFileImpl('tar', ['-xf', archive, '-C', extracted], { timeout: 30000 })
      }
      // Read the immutable tree once. The projection used to spawn `git
      // ls-tree <commit> -- <path>` twice per member below. A book-sized tree
      // therefore turned one settle into thousands of sequential Git processes
      // before its proposal could even be submitted.
      //
      // `-t` includes directory and symlink entries needed by
      // resolveThroughSymlinks; `-z` keeps path parsing independent of quoting.
      const treeEntries = new Map()
      for (const record of (await git(['ls-tree', '-r', '-t', '-z', workingCommit])).stdout.split('\0').filter(Boolean)) {
        const tab = record.indexOf('\t')
        if (tab < 0) throw new Error(`${project}: could not parse immutable tree entry`)
        const [mode, type, sha] = record.slice(0, tab).split(/\s+/)
        treeEntries.set(record.slice(tab + 1), { mode, type, sha })
      }
      // Item worktrees receive book-level files from their accepted base by
      // rebase. A settle is not allowed to add or edit those files, even when
      // the room tree omits them or carries a local edit. Room submissions
      // pass their pre-request build tree; an ordinary settle carries them
      // from its project's accepted revision.
      //
      // The accepted revision, not the settled commit's first parent. The
      // parent is only the previous commit of this branch, so a project that
      // is not a book item could never edit its own `_quarto.yml`: the edit
      // was replaced by the version before it, and that version is what the
      // server refused (chapter-why-randomization-works, 2026-12-05, invalid
      // YAML the tip had already fixed). And not the accepted build tree: for
      // a source room that is the full input tree, whose build-only files would
      // become revision members. The accepted revision holds exactly the
      // book-level files that were accepted. A project with nothing accepted
      // has no base to carry from, so its own files are its book-level files.
      const carryBase = baseTreeCommit || await rev(fetchedRef)
      const baseTreeEntries = new Map(carryBase ? [] : treeEntries)
      if (carryBase) {
        for (const record of (await git(['ls-tree', '-r', '-t', '-z', carryBase])).stdout.split('\0').filter(Boolean)) {
          const tab = record.indexOf('\t')
          if (tab < 0) throw new Error(`${project}: could not parse base tree entry`)
          const [mode, type, sha] = record.slice(0, tab).split(/\s+/)
          baseTreeEntries.set(record.slice(tab + 1), { mode, type, sha })
        }
      }
      // A project outside any book has no base that could give it newer files: what
      // it has is what it means, and an accepted copy would only undo its edits.
      const bookLevelEntries = carryBase && !(await ownsBookPaths()) ? baseTreeEntries : treeEntries
      const paths = [...treeEntries.entries()]
        .filter(([, entry]) => entry.type !== 'tree')
        .map(([file]) => file)
      // A project that declares roots publishes those roots and their build
      // dependencies. Discovering every root in a course checkout on each save
      // made a one-page project scan the entire course before it could submit.
      // Projects without declared roots retain branch-derived discovery.
      // A configured root the branch no longer holds is not a document of this
      // revision: it is dropped from this settle, and the rest keep syncing.
      // Refusing the whole settle over it stopped every later save of the
      // project from reaching the server.
      const absentRoots = projectionRoots.filter(root => !treeEntries.has(root))
      if (pinnedRoots && absentRoots.length) throw new Error(`${project}: accepted overlay removes pinned document roots ${absentRoots.join(', ')}`)
      const inferredRoots = projectionRoots.length
        ? projectionRoots.filter(root => treeEntries.has(root))
        : (await documentRootsIn(paths, async file => {
            try { return await fs.promises.readFile(path.join(extracted, file), 'utf8') } catch { return null }
          })).map(root => root.path)
      // A declared-only root counts when this tree holds it as a regular file.
      const regularFile = entry => entry?.type === 'blob' && (entry.mode === '100644' || entry.mode === '100755')
      const computedRoots = projectionRoots.length
        ? inferredRoots
        : [...inferredRoots, ...addedRoots.filter(root => regularFile(treeEntries.get(root)) && !inferredRoots.includes(root))]
      if (absentRoots.length) log.warn?.(`${project}: configured document roots not in the settled tree, left out of this revision: ${absentRoots.join(', ')}`)
      if (!computedRoots.length) {
        throw new Error(absentRoots.length
          ? `${project}: none of its documents is on the branch (${absentRoots.join(', ')} not found); restore one of them or commit the project's document`
          : `${project}: no document roots in settled tree`)
      }
      const qmdRoots = computedRoots.filter(file => /\.qmd$/i.test(file))
      // `talk.html` beside `talk.qmd` is that root's render output, not a document.
      // Nothing includes it, so the graph returns it as a root of its own, and an
      // html root carries its whole sibling tree — which is right for an html
      // project and is how a stale local render gets published by a qmd one.
      // `isQuartoRenderOutput` already keeps it out of the qmd closure; this is the
      // same rule applied one step earlier, to roothood. A project with no qmd root
      // has an empty `qmdRoots` and is untouched.
      const candidates = computedRoots.filter(file => projectionRoots.includes(file)
        || !(/\.html?$/i.test(file) && qmdRoots.some(root => isQuartoRenderOutput(file, root))))
      const htmlRoots = candidates.filter(file => /\.html?$/i.test(file))
      const htmlFiles = htmlRoots.length
        ? paths.filter(file => isSourceFilePath(file, { format: 'html', mainFile: htmlRoots[0] }))
        : []
      const qmdClosureDeps = { deriveCourseBookSpec, qmdDeckRenderRoots, qmdChunkSourcedFiles }
      markPhase?.('revision-dependencies')
      // SELECTIVE POPULATION (eligible roots only): the bulk archive above is
      // skipped, so populate the scratch tree demand-first. Every byte placed
      // here comes from the same immutable commit the bulk path extracts, so
      // the computation below observes identical inputs. The existing
      // missing-dependency notes stay where they are and run once, on the
      // fully populated tree — intermediate unpopulated files are never
      // reported as absent or untracked.
      if (selectiveEligible) {
        const materialized = new Set()
        const materializePaths = async wanted => {
          const fresh = [...new Set(wanted)].filter(p => treeEntries.has(p) && !materialized.has(p))
          // An empty pathspec would archive the whole tree: never run git
          // archive without at least one path inside the selective path.
          if (!fresh.length) return
          await git(['archive', '--format=tar', `--output=${archive}`, workingCommit, '--', ...fresh])
          await execFileImpl('tar', ['-xf', archive, '-C', extracted], { timeout: 30000 })
          // A requested directory archives recursively: record every
          // descendant the extraction places, so the set — and the log count
          // below — stays exact instead of claiming only the directory.
          const placed = new Set(fresh)
          for (const p of fresh) {
            if (treeEntries.get(p)?.type !== 'tree') continue
            for (const key of treeEntries.keys()) {
              if (key === p || key.startsWith(`${p}/`)) placed.add(key)
            }
          }
          for (const p of placed) {
            materialized.add(p)
            // lstat, not existsSync: a materialized symlink is present as a
            // link even while its target is not yet materialized, and the
            // existence check must not follow the link into that state.
            try {
              fs.lstatSync(path.join(extracted, p))
            } catch {
              throw new Error(`${project}: selective population did not materialize ${p}`)
            }
          }
        }
        // Resolve a referenced path to the next tree entry to materialize,
        // traversing committed symlinks the way resolveThroughSymlinks does
        // below: a reference through an unmaterialized directory link reports
        // the through-path as missing, and only the link prefix is in the
        // tree. Returns null when nothing further can materialize (genuinely
        // missing, or a real file/directory boundary the reference crosses).
        const resolveForMaterialization = rel => {
          const seen = new Set()
          let current = rel
          for (;;) {
            if (!current || seen.has(current)) return null
            seen.add(current)
            if (treeEntries.has(current)) return materialized.has(current) ? null : current
            const parts = current.split('/')
            let linkPrefix = null
            for (let index = parts.length - 1; index >= 1; index--) {
              const prefix = parts.slice(0, index).join('/')
              const entry = treeEntries.get(prefix)
              if (!entry) continue
              if (entry.mode !== '120000') return null
              linkPrefix = prefix
              break
            }
            if (!linkPrefix) return null
            if (!materialized.has(linkPrefix)) return linkPrefix
            let text
            try {
              text = fs.readlinkSync(path.join(extracted, linkPrefix))
            } catch (error) {
              throw new Error(`${project}: selective population cannot read materialized link ${linkPrefix}: ${error?.message || error}`)
            }
            const rest = parts.slice(linkPrefix.split('/').length).join('/')
            const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(linkPrefix), text, rest))
            if (resolved.startsWith('..') || path.posix.isAbsolute(resolved)) return null
            current = resolved
          }
        }
        // Phase 1: every fixed config name this tree carries. The config scan
        // stops at the first eligible file and a malformed later file throws,
        // so a partial seed would change which config wins. Seeding the full
        // fixed list preserves scan order, fallback, and throw behavior.
        const metadataSeeds = []
        for (const candidate of candidates) {
          let dir = path.posix.dirname(candidate)
          for (;;) {
            const prefix = dir === '.' ? '' : `${dir}/`
            metadataSeeds.push(`${prefix}_metadata.yml`, `${prefix}_metadata.yaml`)
            if (dir === '.' || dir === '/') break
            dir = path.posix.dirname(dir)
          }
        }
        await materializePaths([
          ...leanSeeds(candidates, treeEntries),
          ...QUARTO_NAMES,
          ...BOOK_NAMES,
          `_quarto-${DECK_PROFILE}.yml`,
          `_quarto-${DECK_PROFILE}.yaml`,
          `_quarto-${SUPPLEMENTAL_PROFILE}.yml`,
          `_quarto-${SUPPLEMENTAL_PROFILE}.yaml`,
          '_quarto-reader.yml',
          '_quarto-reader.yaml',
          '_quarto.yml.local',
          '_quarto.yaml.local',
          '.closure',
          ...metadataSeeds,
        ])
        // Fixpoint: parse, walk, and resolve references against the growing
        // tree. Config parsing repeats per round because each round observes
        // more of the tree; every reader is guarded (absent reads report
        // missing or fall back), so intermediate rounds only ever add paths.
        // Materialized-but-unreferenced files are unread — nothing lists this
        // directory — so converging toward the bulk state cannot diverge from
        // it. The set grows strictly and is bounded by the tree: no iteration
        // cap, and anything unresolvable at the fixed point takes the existing
        // genuinely-missing path in the final pass below.
        const considerExtensionPath = (consider, rawPath) => {
          consider(rawPath)
          if (rawPath && rawPath.startsWith('_extensions/')) {
            const tail = rawPath.slice('_extensions/'.length)
            for (const key of treeEntries.keys()) {
              if (key.startsWith('_extensions/') && (key === rawPath || key.endsWith(`/${tail}`))) {
                consider(key)
              }
            }
          }
        }
        for (;;) {
          const need = new Set()
          const consider = rel => {
            const next = resolveForMaterialization(rel)
            if (next) need.add(next)
          }
          const roundClosureConfig = readClosureConfig(extracted)
          const roundManifestConfig = findQuartoProjectConfigSync(extracted, { eligible: isAnyProjectConfig, fallback: true })
          const roundManifestItems = roundManifestConfig ? bookRootsFrom(roundManifestConfig.parsed) : []
          for (const candidate of candidates) consider(candidate)
          for (const declared of roundClosureConfig.includes) consider(declared)
          for (const candidate of candidates) {
            if (!/\.qmd$/i.test(candidate)) continue
            const dead = roundManifestItems.filter(item => item !== candidate)
            const walk = await walkMarkdownDependencyClosure(candidate, extracted, {
              exclude: [...roundClosureConfig.excludes, ...dead],
            })
            for (const item of walk.missing) consider(item.path)
            if (namesBuildTree && !buildTreeCommit) {
              try {
                const configScan = scanQuartoConfigInputs(extracted, candidate, qmdClosureDeps)
                for (const item of configScan.missing || []) considerExtensionPath(consider, item.path)
                for (const probed of configScan.probed || []) consider(probed)
              } catch {
                /* partial extracted tree during selective population */
              }
              try {
                const docClosure = await new DocClosureBuilder(extracted, candidate, qmdClosureDeps, {
                  requireComplete: false,
                  allowUnlisted: true,
                }).build()
                for (const item of docClosure.missing || []) considerExtensionPath(consider, item.path)
                for (const probed of docClosure.probed || []) consider(probed)
              } catch {
                /* partial extracted tree during selective population */
              }
            }
          }
          // A Markdown root's walk, as the generic branch below runs it: each
          // reached document is walked in turn.
          for (const candidate of candidates) {
            if (!/\.(?:md|markdown)$/i.test(candidate)) continue
            const walk = await walks.document(candidate, { markdownOnly: true })
            for (const item of walk.missing) consider(item.path)
          }
          // Symlink targets of everything materialized: a target the walker
          // would admit (or read through) must be present before the final
          // pass. Read from the link itself, which never needs its target.
          for (const file of materialized) {
            if (treeEntries.get(file)?.mode !== '120000') continue
            try {
              const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), fs.readlinkSync(path.join(extracted, file))))
              if (!target.startsWith('..') && !path.posix.isAbsolute(target)) consider(target)
            } catch (error) {
              throw new Error(`${project}: selective population cannot read materialized link ${file}: ${error?.message || error}`)
            }
          }
          if (!need.size) break
          await materializePaths([...need])
        }
        log.info?.(`${project}: selective population materialized ${materialized.size} of ${treeEntries.size} tree entries`)
      }
      // WHICH BRANCH A QMD CANDIDATE TAKES IS A FACT ABOUT THE PROJECT, asked before
      // the adapter is called rather than discovered by catching its refusal. A book
      // config that declares this document means the qmd adapter can answer; anything
      // else is an ordinary markdown project and gets the ordinary walk, the same one
      // `.md` has always had. The old rule gave BOTH cases one answer — the whole
      // format — which was wrong for a book (every chapter got the entire course) and
      // wrong for a standalone paper (a one-document project got its neighbours).
      // WHAT THIS PROJECT SAYS ABOUT ITS OWN CLOSURE. `.closure` is the project's
      // file, in the project's repository: excludes for material a walk reaches that
      // nobody authored, includes for content no walk can find. The app reads it and
      // holds no opinion about any particular project's layout.
      const closureConfig = readClosureConfig(extracted)
      // THE BOOK'S MANIFEST ITEMS, which are the other half of the dead boundary. A
      // reference from the live root into ANOTHER manifest item is dead (SPEC §3), and
      // §5 is explicit that this is active suppression rather than a missing edge: the
      // item stays a book root with its own retained artifact, it just does not join
      // this live project.
      //
      // Keyed on MANIFEST MEMBERSHIP, never on "is a qmd" or "is a chapter", because
      // §12 makes additional roots outside the manifest ordinary and live. Deadness
      // comes only from the manifest and the library.
      const manifestConfig = findQuartoProjectConfigSync(extracted, { eligible: isAnyProjectConfig, fallback: true })
      const manifestItems = manifestConfig ? bookRootsFrom(manifestConfig.parsed) : []
      const bookConfig = qmdRoots.length
        ? findQuartoProjectConfigSync(extracted, { eligible: isAnyProjectConfig, fallback: true })
        : null
      const declaredBookItems = bookConfig
        ? new Set([...bookRootsFrom(bookConfig.parsed), ...qmdDeckRenderRoots(extracted, () => {})])
        : new Set()

      const closures = new Map()
      const requiredButNotMember = new Set()
      // A path below a symlink or a file in this tree is reached through that
      // entry, never carried from the base: a base that held the prefix as a
      // directory (a standalone layout turned into a course's symlinked one)
      // would put a file beneath a non-directory, which no index can hold.
      const belowNonDirectory = file => {
        for (let slash = file.indexOf('/'); slash > 0; slash = file.indexOf('/', slash + 1)) {
          const entry = treeEntries.get(file.slice(0, slash))
          if (entry && entry.type !== 'tree') return true
        }
        return false
      }
      const missingDependencyMessage = (candidate, item) => {
        const baseEntry = baseTreeEntries.get(item.path)
        const baseFile = baseEntry && baseEntry.type !== 'tree' && !belowNonDirectory(item.path)
        if (fs.existsSync(path.join(sourceDir, item.path))) {
          return baseFile
            ? `${project}: ${candidate} references ${item.path}, which is present but untracked — carrying the base version until it is staged`
            : `${project}: ${candidate} references ${item.path}, which is present but untracked — it joins the revision once it is staged`
        }
        return baseFile
          ? `${project}: ${candidate} references ${item.path}, which is absent from the room tree — carrying the base version in the revision`
          : `${project}: ${candidate} references ${item.path}, which is absent from the room tree and its base — leaving it out of the revision`
      }
      for (const candidate of candidates) {
        if (/\.qmd$/i.test(candidate)) {
          // A QMD DOCUMENT GETS THE ORDINARY WALK, the same one `.md` has always had.
          // A member is a file the content refers to, not one only the spec files
          // refer to. A file named only by `_quarto.yml` or a `_metadata.yml` — the
          // theme, the katex bundle, lua filters — is a REQUIREMENT the build
          // satisfies, not content the author wrote, so it is not a project member.
          // That is why this does not use the extraction closure: that closure
          // deliberately follows spec references, because materializing a standalone
          // project needs them.
          //
          // Checked on a real course: no `.qmd` mentions `katex-assets` at
          // all. Its only referrers are `_quarto_book.yml`, `_quarto-linear.yml`,
          // `decks/_metadata.yml` and two `bin/` checkers. The exclude is the
          // walker's, not a filter on its result: an excluded file's own references
          // must not enter the closure either. SUPPRESSED IN THE WALK, not filtered
          // from its result, which is what §5 means by "active suppression": the walk
          // does not traverse across the edge, so neither the other item NOR anything
          // only it reaches joins this project. Filtering the result afterwards would
          // leave a sibling chapter's own dependencies behind in the closure.
          //
          // The candidate itself is never excluded — it is this project's live root,
          // and it is a manifest item too.
          const deadItems = manifestItems.filter(item => item !== candidate)
          const closure = await walkMarkdownDependencyClosure(candidate, extracted, {
            exclude: [...closureConfig.excludes, ...deadItems],
          })
          for (const item of closure.missing || []) {
            requiredButNotMember.add(item.path)
            log.info?.(missingDependencyMessage(candidate, item))
          }
          // LIBRARY IS PRESENT AND DEAD, NOT ABSENT. Cutting it from the closure broke a
          // real render — one chapter does `{{< include shared/shared-code.qmd >}}` on line
          // 6, and the build failed with `could not find file …/shared/shared-code.qmd`
          // because the file was no longer a member. Present so the include resolves.
          //
          // THE DEAD HALF NEEDS NOTHING HERE, because it already exists at invalidation.
          // `selectLiveRootsToCompile` (bin/build-worker.mjs:180) compiles a live root
          // only when THE ROOT ITSELF is in the change set:
          //
          //     return row.liveRoots.filter(root => changed.has(normalize(root)))
          //
          // A library file is not a root, so editing one already triggers no
          // compile. SPEC §8, which says a library change does not trigger a rebuild, is
          // enforced where invalidation happens, and membership was never the place for it.
          // The cross-item cut above is different: it keeps a sibling chapter's whole
          // subtree out of this project, and nothing includes a manifest item, so it cannot
          // break a render the way this did.
          const live = new Set(closure.files)
          // Declared members: content no walk can find, because nothing in the text
          // refers to it. Reported when a declaration names something absent, rather
          // than silently adding a path that is not there.
          // A declared directory contributes the files under it, read from the
          // immutable tree, minus whatever `.closure` excludes inside it. A
          // revision holds files; the directory itself is never a member.
          const excludedByConfig = file => closureConfig.excludes.some(prefix => file === prefix || file.startsWith(prefix + '/'))
          for (const declared of closureConfig.includes) {
            const declaredFiles = treeEntries.get(declared)?.type === 'tree'
              ? [...treeEntries].filter(([file, entry]) => entry.type !== 'tree' && file.startsWith(declared + '/') && !excludedByConfig(file)).map(([file]) => file)
              : fs.existsSync(path.join(extracted, declared)) ? [declared] : []
            for (const file of declaredFiles) live.add(file)
            if (!declaredFiles.length) log.info?.(`${project}: .closure declares ${declared} a member, but it is not in the settled tree — leaving it out`)
          }
          if (deadItems.length) {
            log.info?.(`${project}: ${candidate} is the live root; ${deadItems.length} other manifest item(s) are dead for it and are not traversed`)
          }
          closures.set(candidate, live)
          continue
        }
        if (/\.html?$/i.test(candidate)) {
          closures.set(candidate, new Set(htmlFiles))
          continue
        }
        const walked = await walks.document(candidate, { documentRoots: candidates })
        const files = new Set(walked.files)
        const missing = walked.missing
        // A missing dependency does not abort the checkpoint. shadow-mirror.mjs:148
        // makes this exact call in this repository already, and the reasoning is
        // written out there: "Throwing there aborts the whole checkpoint, so every
        // OTHER file in the build loses its preservation commit too, permanently
        // and on every build. … Skipping is strictly safer than throwing."
        //
        // The same shape reaches here by a different route. Under tracked-only
        // staging, a file the author has written and not yet staged is absent from
        // the settled tree and therefore missing — so throwing would stop the whole
        // project submitting anything, on this settle and on every settle after,
        // because nothing ever stages it. The catch at git-sync-manager.mjs:97
        // logs at warn, so a person would get no other trace.
        //
        // The closure is scanned against `extracted`, a materialisation of the
        // settled tree, so existence is checked against `sourceDir` — the real
        // working tree — which is the only thing that tells the two cases apart.
        // Both skip. They are logged differently because they send a reader
        // looking in different places.
        //
        // A path that is not there is simply not in the closure. There is no
        // deletion to record: this function computes a closure, where
        // shadow-mirror was building a commit over a known path set.
        for (const item of missing) {
          requiredButNotMember.add(item.path)
          log.info?.(missingDependencyMessage(candidate, item))
        }
        closures.set(candidate, files)
      }
      // Every document of this revision brings its own closure, also one that another
      // reaches. What the other reaches is its text and figures. The Lean companions
      // are attached only for the document itself, so leaving it out lost them: a
      // letter and a supplement that both include main.tex took its checks/ with it.
      const members = new Set(candidates.flatMap(root => [...closures.get(root)]))
      // A tracked document no root reaches is not in the closure, so it is not in
      // the revision. That is the design and this does not change it — what it
      // changes is that the settle now says which documents it left behind.
      //
      // The person has already staged the file, so from where they stand they have
      // done everything the app asks and the push answers SubmittedToBuildQueue,
      // ok=true. Their only other evidence is the document never appearing.
      //
      // Distinct from the missing-dependency notes above: those are a root asking
      // for a path that is not in the settled tree. This is a path that IS in the
      // settled tree that no root asks for. Callers carry it out to a person.
      // A closure member may point through a committed symlink, which git will
      // not traverse in a tree: `scratch/book/figs -> ../../lectures/figs` makes
      // the walk record `scratch/book/figs/plot.png`, and only
      // `lectures/figs/plot.png` is a tree entry. Resolve the member to its
      // canonical committed path, and carry the link itself so the built
      // document can still find its figures. The check below is unchanged: a
      // member that resolves to nothing still stops the revision.
      const committedEntry = candidatePath => treeEntries.get(candidatePath) || null
      const resolveThroughSymlinks = async (member, links, seen = new Set()) => {
        if (committedEntry(member)) return member
        const parts = member.split('/')
        // Longest prefix first: the nearest enclosing entry is the one that
        // decides. A shorter prefix that happens to exist says nothing about
        // whether the rest of the path does.
        for (let index = parts.length - 1; index >= 1; index--) {
          const prefix = parts.slice(0, index).join('/')
          const entry = committedEntry(prefix)
          if (!entry) continue
          // A real directory here means the remainder genuinely is not in the
          // tree. That is an absent file, and it belongs to the check below.
          if (entry.mode !== '120000') return null
          const target = (await git(['cat-file', 'blob', entry.sha])).stdout.trim()
          const resolved = path.posix.normalize(
            path.posix.join(path.posix.dirname(prefix), target, parts.slice(index).join('/')))
          // A link pointing outside the repository, or a cycle, resolves to
          // nothing rather than to something outside the project.
          if (resolved.startsWith('..') || resolved.startsWith('/') || seen.has(resolved)) return null
          seen.add(resolved)
          links.add(prefix)
          return resolveThroughSymlinks(resolved, links, seen)
        }
        return null
      }
      const symlinkMembers = new Set()
      for (const member of [...members]) {
        if (committedEntry(member)) continue
        const canonical = await resolveThroughSymlinks(member, symlinkMembers)
        if (!canonical) continue
        members.delete(member)
        members.add(canonical)
      }
      for (const link of symlinkMembers) members.add(link)

      // A file under a book-owned path that has no base entry was authored by
      // this item room, so it cannot enter the item revision through closure.
      for (const member of [...members]) {
        if (isBookLevelPath(member) && !bookLevelEntries.has(member)) members.delete(member)
      }
      // The revision is the document closure plus unchanged build inputs. Keep
      // these inputs in the tree without treating paths that are only build
      // requirements as document members or actor-edited files.
      const revisionEntries = new Map()
      for (const member of members) {
        if (isBookLevelPath(member)) continue
        const entry = committedEntry(member)
        if (!entry) throw new Error(`${project}: immutable closure member is absent: ${member}`)
        // Git expands a directory entry written without its trailing slash by
        // joining names with no separator (`pkg` + `A.lean` = `pkgA.lean`).
        if (entry.type === 'tree') throw new Error(`${project}: closure member ${member} is a directory, and a revision holds only files; refusing rather than writing it as one tree entry`)
        revisionEntries.set(member, entry)
      }
      for (const [file, entry] of bookLevelEntries) {
        if (entry.type !== 'tree' && isBookLevelPath(file)) revisionEntries.set(file, entry)
      }
      for (const file of requiredButNotMember) {
        if (treeEntries.has(file) || belowNonDirectory(file)) continue
        const entry = baseTreeEntries.get(file)
        if (entry && entry.type !== 'tree') revisionEntries.set(file, entry)
      }
      // Report every path the revision does not carry as the room has it. A
      // book-owned file of any type (a generator script, `_quarto.yml`) is
      // dropped when it is new to the item or differs from its base; only
      // documents are reported for other paths, since a stray data file is not
      // something a person expected to sync.
      const dropped = paths.filter(file => {
        if (isBookLevelPath(file)) {
          const kept = revisionEntries.get(file)
          return !kept || kept.sha !== treeEntries.get(file).sha
        }
        return DOCUMENT_FILE.test(file) && !isLocalGuidancePath(file) && !revisionEntries.has(file)
      })
      markPhase?.('revision-tree-write')
      const index = path.join(archiveDir, 'index')
      const env = { ...process.env, GIT_INDEX_FILE: index }
      await git(['read-tree', '--empty'], { env })
      const indexArgs = ['update-index', '--add']
      for (const member of [...revisionEntries.keys()].sort()) {
        const entry = revisionEntries.get(member)
        indexArgs.push('--cacheinfo', `${entry.mode},${entry.sha},${member}`)
      }
      await git(indexArgs, { env })
      await discardGeneratedOutputs(env, computedRoots)
      const tree = (await git(['write-tree'], { env })).stdout.trim()
      // Fetched server history is never proposal ancestry. This chain used to
      // fall through to the fetched and applied refs, so on a FIRST sync — when
      // localRef does not exist yet — the app's own project commit was parented
      // on the server's revision, with no merge involved anywhere. A first
      // revision with no local ancestor is a root commit instead; the person's
      // own workingCommit is already a parent candidate below.
      const parent = acceptedOverlayPaths ? acceptedParent : await rev(localRef)
      const parentMessage = parent ? (await git(['log', '-1', '--format=%B', parent])).stdout : null
      const parentBuildTree = parent ? parseBuildTreeTrailer(parentMessage) : null
      // A parent formed for other document roots is not this revision, even over
      // the same tree: a relink that only changes the main file must still reach
      // a build. A parent that predates the roots trailer is judged by its tree
      // alone, as before.
      let parentRoots = null
      try { parentRoots = parent ? parseDocumentRootsTrailer(parentMessage) : null } catch { /* legacy or malformed roots trailer */ parentRoots = [] }

      // THE BUILD TREE THIS REVISION NAMES.
      // When the caller supplies a buildTreeCommit (a room overlay on the
      // accepted build tree), keep it. Otherwise, construct a closure-only
      // build tree commit B containing every file the document roots need to
      // render (content closure + Quarto config/extension/pre-render inputs +
      // .closure includes + symlink entries and their canonical targets),
      // tagged with `Tlda-Build-Tree-Scope: closure` and parented ONLY on a
      // prior closure-scoped build tree — never on `workingCommit`. That keeps
      // `.source-lifecycle/git` and `source/` bounded to the project's closure
      // instead of transferring the entire surrounding repository.
      let namedBuildTree = null
      let sameBuildInputs = false
      let closureBuildTreeOid = null
      let parentBuildIsClosure = false
      let parentBuildTreeOid = null
      let acceptedBuildTree = null
      let acceptedBuildIsClosure = false
      let acceptedBuildTreeOid = null

      if (namesBuildTree && buildTreeCommit) {
        namedBuildTree = /^[0-9a-f]{40}$/i.test(buildTreeCommit) ? buildTreeCommit.toLowerCase() : null
        sameBuildInputs = parentBuildTree === namedBuildTree
        if (!sameBuildInputs && parentBuildTree && namedBuildTree) {
          const [previous, next] = await Promise.all([
            git(['rev-parse', `${parentBuildTree}^{tree}`]),
            git(['rev-parse', `${namedBuildTree}^{tree}`]),
          ])
          sameBuildInputs = previous.stdout.trim() === next.stdout.trim()
        }
      } else if (namesBuildTree) {
        const buildPaths = new Set(revisionEntries.keys())
        if (treeEntries.has('.closure')) buildPaths.add('.closure')
        for (const declared of closureConfig.includes) buildPaths.add(declared)
        for (const root of qmdRoots) {
          try {
            const configScan = scanQuartoConfigInputs(extracted, root, qmdClosureDeps)
            for (const file of configScan.files || []) buildPaths.add(file)
          } catch (error) {
            log.warn?.(`${project}: config input scan for ${root} failed while forming closure build tree: ${error?.message || error}`)
          }
          try {
            const docClosure = await new DocClosureBuilder(extracted, root, qmdClosureDeps, {
              requireComplete: false,
              allowUnlisted: true,
            }).build()
            for (const file of docClosure.files || []) buildPaths.add(file)
          } catch (error) {
            log.warn?.(`${project}: document closure scan for ${root} failed while forming closure build tree: ${error?.message || error}`)
          }
        }
        for (const localConfig of ['_quarto.yml.local', '_quarto.yaml.local']) {
          if (treeEntries.has(localConfig)) buildPaths.add(localConfig)
        }
        const buildTreeEntries = new Map()
        const addBuildPath = async rawPath => {
          const rel = String(rawPath || '').replace(/^\.\//, '').replace(/\\/g, '/')
          if (!rel || rel === '.') return
          const direct = committedEntry(rel)
          if (direct) {
            if (direct.type === 'tree') {
              for (const [file, entry] of treeEntries) {
                if (entry.type !== 'tree' && file.startsWith(`${rel}/`)) buildTreeEntries.set(file, entry)
              }
              return
            }
            buildTreeEntries.set(rel, direct)
            return
          }
          const links = new Set()
          const canonical = await resolveThroughSymlinks(rel, links)
          if (canonical) {
            const entry = committedEntry(canonical)
            if (entry && entry.type !== 'tree') buildTreeEntries.set(canonical, entry)
            for (const link of links) {
              const linkEntry = committedEntry(link)
              if (linkEntry && linkEntry.type !== 'tree') buildTreeEntries.set(link, linkEntry)
            }
            return
          }
          const carried = revisionEntries.get(rel)
          if (carried && carried.type !== 'tree' && !belowNonDirectory(rel)) {
            buildTreeEntries.set(rel, carried)
          }
        }
        for (const member of buildPaths) await addBuildPath(member)
        // Follow committed file symlinks (`mode === '120000'`) to their
        // canonical targets so file symlinks never dangle in the closure build
        // tree; directory symlinks stay links without sweeping their target dir.
        const followedLinks = new Set()
        for (;;) {
          const pending = [...buildTreeEntries.entries()]
            .filter(([file, entry]) => entry.mode === '120000' && !followedLinks.has(file))
          if (!pending.length) break
          for (const [linkPath, entry] of pending) {
            followedLinks.add(linkPath)
            const targetText = (await git(['cat-file', 'blob', entry.sha])).stdout.trim()
            const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(linkPath), targetText))
            if (!resolved || resolved.startsWith('..') || resolved.startsWith('/')) continue
            const targetEntry = committedEntry(resolved)
            if (targetEntry?.type === 'tree') continue
            if (targetEntry) {
              buildTreeEntries.set(resolved, targetEntry)
              continue
            }
            const links = new Set()
            const canonical = await resolveThroughSymlinks(resolved, links)
            if (canonical) {
              const canonicalEntry = committedEntry(canonical)
              if (canonicalEntry && canonicalEntry.type !== 'tree') buildTreeEntries.set(canonical, canonicalEntry)
              for (const link of links) {
                const linkEntry = committedEntry(link)
                if (linkEntry && linkEntry.type !== 'tree') buildTreeEntries.set(link, linkEntry)
              }
            }
          }
        }
        // Never write a path strictly beneath a symlink or file entry.
        const nonDirBuildPaths = new Set(buildTreeEntries.keys())
        for (const file of [...buildTreeEntries.keys()]) {
          for (let slash = file.indexOf('/'); slash > 0; slash = file.indexOf('/', slash + 1)) {
            if (nonDirBuildPaths.has(file.slice(0, slash))) {
              buildTreeEntries.delete(file)
              break
            }
          }
        }
        const buildIndex = path.join(archiveDir, 'build-index')
        const buildEnv = { ...process.env, GIT_INDEX_FILE: buildIndex }
        await git(['read-tree', '--empty'], { env: buildEnv })
        if (buildTreeEntries.size) {
          const buildIndexArgs = ['update-index', '--add']
          for (const member of [...buildTreeEntries.keys()].sort()) {
            const entry = buildTreeEntries.get(member)
            buildIndexArgs.push('--cacheinfo', `${entry.mode},${entry.sha},${member}`)
          }
          await git(buildIndexArgs, { env: buildEnv })
          await discardGeneratedOutputs(buildEnv, computedRoots)
        }
        closureBuildTreeOid = (await git(['write-tree'], { env: buildEnv })).stdout.trim()
        parentBuildIsClosure = Boolean(parentBuildTree && await isClosureBuildTree(parentBuildTree))
        if (parentBuildIsClosure) {
          parentBuildTreeOid = (await git(['rev-parse', `${parentBuildTree}^{tree}`])).stdout.trim()
        }
        if (acceptedParent) {
          const acceptedMsg = (await git(['log', '-1', '--format=%B', acceptedParent])).stdout
          acceptedBuildTree = parseBuildTreeTrailer(acceptedMsg)
          acceptedBuildIsClosure = Boolean(acceptedBuildTree && await isClosureBuildTree(acceptedBuildTree))
          if (acceptedBuildIsClosure) {
            acceptedBuildTreeOid = (await git(['rev-parse', `${acceptedBuildTree}^{tree}`])).stdout.trim()
          }
        }
        sameBuildInputs = parentBuildIsClosure && parentBuildTreeOid === closureBuildTreeOid
      } else {
        sameBuildInputs = !parentBuildTree
      }

      // Edit may advance an item solely over unrelated course changes.
      // Its next completion still needs proof of the new checkout commit.
      if (!extraTrailers && parent && sameBuildInputs
          && (!requireSourceCommit || parseSourceCommitTrailer(parentMessage) === workingCommit)
          && (!parentRoots || sameDocumentRoots(parentRoots, candidates))
          && (!acceptedParent || await isAncestor(acceptedParent, parent))
          && (await git(['rev-parse', `${parent}^{tree}`])).stdout.trim() === tree) {
        return { commit: parent, tree, buildTree: parentBuildTree, roots: candidates, members: [...members], dropped, changed: false }
      }

      if (namesBuildTree && !buildTreeCommit) {
        if (parentBuildIsClosure && parentBuildTreeOid === closureBuildTreeOid) {
          namedBuildTree = parentBuildTree
        } else if (acceptedBuildIsClosure && acceptedBuildTreeOid === closureBuildTreeOid) {
          namedBuildTree = acceptedBuildTree
        } else {
          const buildParents = []
          for (const candidate of [parentBuildIsClosure ? parentBuildTree : null, acceptedBuildIsClosure ? acceptedBuildTree : null]) {
            if (!candidate || buildParents.includes(candidate)) continue
            let redundant = false
            for (let index = buildParents.length - 1; index >= 0; index--) {
              if (await isAncestor(candidate, buildParents[index])) {
                redundant = true
                break
              }
              if (await isAncestor(buildParents[index], candidate)) buildParents.splice(index, 1)
            }
            if (!redundant) buildParents.push(candidate)
          }
          const buildCommitArgs = ['commit-tree', closureBuildTreeOid, '-m', CLOSURE_BUILD_TREE_SUBJECT, '-m', BUILD_TREE_SCOPE_CLOSURE_TRAILER]
          for (const bp of buildParents) buildCommitArgs.push('-p', bp)
          namedBuildTree = (await git(buildCommitArgs)).stdout.trim()
        }
      }

      const buildTreeTrailer = namedBuildTree ? buildTreeMessageBody(namedBuildTree) : null
      const sourceCommitTrailer = namesBuildTree && !buildTreeCommit && !preserveAcceptedBuildTree && /^[0-9a-f]{40}$/i.test(workingCommit)
        ? sourceCommitMessageBody(workingCommit)
        : null
      // ONE TRAILER BLOCK, the message's final paragraph. Git reads trailers from the last
      // paragraph only (`%(trailers)`, `interpret-trailers`), so a revision whose actor sat in a
      // paragraph of its own above the operation read to git as carrying only
      // `Tlda-Source-Operation`, and no actor or unknown at all. The parsers here are line-wise
      // and read either layout.
      // Match against the change in the published inputs, including build-only
      // dependencies and deletions. A pending observation on an unchanged
      // member neither credits this revision nor gets consumed by it.
      const actorTree = namedBuildTree || tree
      let actorMembers = []
      let attribution = revisionActor
      markPhase?.('revision-attribution')
      if (!attribution && typeof resolveActor === 'function') {
        try {
          const { stdout } = await git(['diff-tree', '-r', '--no-renames', '--name-only', '-z', parentBuildTree || parent || EMPTY_TREE, actorTree])
          actorMembers = stdout.split('\0').filter(Boolean)
        } catch (error) {
          log.warn?.(`${project}: revision actor path lookup failed: ${error?.message || error}`)
          attribution = { unknown: 'record-failed' }
        }
      }
      const { body, consume } = await resolveAttribution(actorMembers, actorTree, attribution, fallbackActor)
      markPhase?.('revision-commit')
      const trailers = [body]
      if (buildTreeTrailer) trailers.push(buildTreeTrailer)
      if (sourceCommitTrailer) trailers.push(sourceCommitTrailer)
      // The document roots this revision was formed for, beside the build tree
      // it names, so a build can tell a change of declared roots from a change
      // confined to files no previous render read (shared/build-tree-trailers.mjs).
      const rootsTrailer = documentRootsMessageBody(candidates)
      if (rootsTrailer) trailers.push(rootsTrailer)
      // CARRIED THROUGH THE FILTER. A revision derived from a commit that carried a guarded
      // source pin must still carry it: filtering writes this message from scratch, so a trailer
      // the caller put on the source commit is dropped unless it is handed over. `exact: true` on
      // the push does not carry it — that is the client's expectation, not the server's pin.
      if (extraTrailers) trailers.push(extraTrailers)
      // THE OPERATION THAT MADE THIS REVISION, on the revision itself, so a push
      // that fails (a deploy stopping the server at that second) can be sent
      // again after a restart as what it was. Not an extraTrailer: an unchanged
      // proposal is still reused above rather than rewritten with a new stamp.
      if (SOURCE_OPERATIONS.has(sourceOperation)) trailers.push(`${SOURCE_OPERATION_TRAILER}: ${sourceOperation}`)
      const args = ['commit-tree', tree, '-m', REVISION_COMMIT_SUBJECT, '-m', trailers.join('\n')]
      const remoteParent = acceptedOverlayPaths ? null : await rev('refs/tlda/remote/observed')
      const parents = []
      // When naming a build tree, parent the revision on `namedBuildTree` (the
      // closure-only build tree or room overlay) and NEVER on `workingCommit`,
      // so proposal pushes transfer only closure objects instead of the full
      // repository history.
      // History and prose review follow the first parent. Prefer the accepted
      // source over a stale proposal or a build tree with the same text and no actor.
      const parentCandidates = namesBuildTree
        ? [acceptedParent, parent, namedBuildTree, remoteParent]
        : [parent, workingCommit, buildTreeCommit, remoteParent, acceptedParent]
      for (const candidate of parentCandidates) {
        if (!candidate || parents.includes(candidate)) continue
        let redundant = false
        for (let index = parents.length - 1; index >= 0; index--) {
          if (await isAncestor(candidate, parents[index])) {
            redundant = true
            break
          }
          if (await isAncestor(parents[index], candidate)) parents.splice(index, 1)
        }
        if (!redundant) parents.push(candidate)
      }
      for (const commit of parents) args.push('-p', commit)
      const commit = (await git(args)).stdout.trim()
      return { commit, tree, buildTree: namedBuildTree, roots: candidates, members: [...members], consumeAttribution: consume, dropped, changed: true }
    } finally {
      markPhase?.('revision-cleanup')
      await walks.close()
      await fs.promises.rm(archiveDir, { recursive: true, force: true })
    }
  }

  // `git commit -a` names WHICH FILES, not where the commit goes. It selects
  // tracked modifications and deletions plus whatever is already staged — and it
  // also moves HEAD and the branch, which is the person's to move.
  //
  // So we compose that same selection in a temporary GIT_INDEX_FILE and write a
  // commit object with `commit-tree`. Their real index is never written, their
  // branch never advances, and their tree stays dirty until they commit it
  // themselves. This is the shape `filteredProjectCommit` above already uses.
  //
  // The person's index is the starting point rather than HEAD, so paths they have
  // already staged are carried exactly as `commit -a` would carry them.
  async function discardGeneratedOutputs(env, roots = configuredRoots) {
    const paths = (await git(['ls-files', '-z'], { env })).stdout.split('\0').filter(Boolean)
    const sourcePaths = new Set(paths)
    const documentRoots = new Set(roots)
    const generatedRoots = roots.filter(root => isGeneratedSourceHistoryPath(root, sourcePaths))
    if (generatedRoots.length) {
      // A declared input can itself live in an output-named directory. Keep
      // the inputs its existing dependency walker needs as well as the root.
      // This rare exception reads the immutable index, never a dirty checkout.
      const scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tlda-declared-inputs-'))
      const extracted = path.join(scratch, 'source')
      const walks = settledTreeWalks(extracted)
      try {
        const archive = path.join(scratch, 'tree.tar')
        await fs.promises.mkdir(extracted)
        const tree = (await git(['write-tree'], { env })).stdout.trim()
        await git(['archive', '--format=tar', `--output=${archive}`, tree])
        await execFileImpl('tar', ['-xf', archive, '-C', extracted], { timeout: 30000 })
        for (const root of generatedRoots) {
          if (/\.pdf$/i.test(root)) continue
          const closure = /\.tex$/i.test(root)
            ? await walks.tex(root, { documentRoots: configuredRoots })
            : await walkMarkdownDependencyClosure(root, extracted)
          for (const file of closure.files) documentRoots.add(file)
        }
      } finally {
        await walks.close()
        await fs.promises.rm(scratch, { recursive: true, force: true })
      }
    }
    const generated = paths.filter(file => isGeneratedSourceHistoryPath(file, sourcePaths, documentRoots))
    if (generated.length) await git(['update-index', '--force-remove', '--', ...generated], { env })
  }

  // A copy of an index keeps the original's mtime. Git trusts an entry's stat
  // data only when the entry is older than the index file that holds it; a copy
  // stamped "now" makes an entry recorded in the same second as a later
  // same-size edit look current, and `git add -u` then commits without the edit.
  async function copyIndex(bytes, mtime, destination) {
    await fs.promises.writeFile(destination, bytes)
    await fs.promises.utimes(destination, mtime, mtime)
  }

  async function settledCommit({ extraAdd = [], keepAbsent = false, deletions = [] } = {}) {
    const previousHead = await rev(workBranchRef)
    const head = await rev('HEAD')
    const indexPath = path.resolve(sourceDir, (await git(['rev-parse', '--git-path', 'index'])).stdout.trim())
    const previousIndex = fs.existsSync(indexPath) ? await fs.promises.readFile(indexPath) : null
    const previousIndexMtime = previousIndex && (await fs.promises.stat(indexPath)).mtime
    const tmpIndex = path.join(os.tmpdir(), `tlda-settle-${projectPart}-${process.pid}-${Date.now()}.index`)
    try {
      if (previousIndex) await copyIndex(previousIndex, previousIndexMtime, tmpIndex)
      const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
      // `-u` is the untracked exclusion: `add -A -- .` swept every untracked file
      // in the checkout — scratch files, editor droppings, anything they had not
      // chosen to track — into the commit and into their index besides. The cost
      // is limited to unrelated files: newly referenced Markdown dependencies
      // are named by the current root walk and passed as extraAdd below.
      // No `-- .` pathspec. In a repository with nothing tracked, `git add -u -- .`
      // fails the pathspec outright — "did not match any file(s) known to git",
      // exit 128 — while bare `git add -u` exits 0 and stages nothing, which is
      // what lets the EMPTY_TREE guard below produce an honest refusal.
      //
      // That matters because settle's throw is caught at git-sync-manager.mjs:97
      // and logged at warn, so the crash is silent. And a repository with no
      // commits is an ordinary state here, not an error: it is what ensureRepo()
      // leaves behind, and what a person's freshly `git init`ed checkout is.
      // In a working tree the app owns there is no author to stage anything, so
      // `-A`. Getting this wrong in the direction of `-u` everywhere loses a
      // document created in the browser: nothing there is ever tracked, so the
      // settle produces no commit and the document reaches the store never.
      //
      // `-A` here is not a hole in the territory rule. That rule is about a
      // repository someone else owns; this branch only runs where the app is the
      // only writer.
      // Prewrite capture stages caller-named untracked paths into the COPY,
      // never the author's index: a refusal after this leaves the real index
      // identical. Attribution below reads the copy, so captured paths ride
      // along exactly as `commit -a` would carry staged ones.
      if (extraAdd.length) await git(['--literal-pathspecs', 'add', '--', ...extraAdd], { env })
      await git(['add', '-u'], { env })
      // A source room's tree holds the files it has written, not the whole
      // project: accepted files it never materialized are tracked at HEAD and
      // absent on disk, and `add -u` records each as deleted. Every browser
      // save's baseline deleted nsw-precision-nov05's data/georgia_county_info.csv
      // that way (2026-11-10), in history pushed under the revision, and a
      // merge of that baseline against the accepted head drops the file. A
      // room deletes only what its request names.
      if (keepAbsent && head) {
        const named = new Set(deletions)
        const absent = (await git(['diff', '--cached', '--name-only', '-z', '--diff-filter=D', head], { env })).stdout
          .split('\0').filter(filePath => filePath && !named.has(filePath))
        if (absent.length) await git(['--literal-pathspecs', 'reset', '-q', head, '--', ...absent], { env })
      }
      // Generated files are filtered from the proposal separately. Linking a
      // book must not remove anything the course already tracks on main.
      if (!bookOwner) await discardGeneratedOutputs(env)
      // Attribution needs the paths in THIS edit, not every member of the
      // project. The temporary index already contains exactly the settle Git is
      // about to commit, so compare it with HEAD while it is available. Listing
      // the completed commit afterwards walked the whole project on every save
      // and recomputed information link/add had already fixed in the branch.
      const members = head
        ? (await git(['diff', '--cached', '--name-only', '-z', head], { env })).stdout.split('\0').filter(Boolean)
        : (await git(['ls-files', '-z'], { env })).stdout.split('\0').filter(Boolean)
      const tree = (await git(['write-tree'], { env })).stdout.trim()
      // An empty answer is not a tree, and passing it on produces `git
      // commit-tree  -m ...` with the argument silently missing — which is what
      // reached the log as `proposal failed: Command failed: git commit-tree  -m
      // tlda settled edit cluster`, a message that names the wrapper and hides
      // that its input was blank. `write-tree` returns nothing when the index it
      // was pointed at is unreadable, which happens when something else is
      // rewriting the real index as this copies it.
      if (!/^[0-9a-f]{40}$/.test(tree)) {
        throw new Error(`${project}: write-tree produced no tree id (${JSON.stringify(tree)}) — the staged index was unreadable, so nothing was committed`)
      }
      if (head && (await git(['rev-parse', `${head}^{tree}`])).stdout.trim() === tree) return { commit: head, members, previousHead, indexPath, previousIndex }
      if (!head && tree === EMPTY_TREE) return null
      const { body: attribution } = await resolveAttribution(members, tree)
      const args = ['commit-tree', tree, '-m', 'tlda settled edit cluster', '-m', attribution]
      if (head) args.push('-p', head)
      return { commit: (await git(args)).stdout.trim(), members, previousHead, indexPath, previousIndex }
    } finally {
      await fs.promises.rm(tmpIndex, { force: true })
    }
  }

  // The newest commit on `inputs`' history, after its merge base with `head`,
  // whose tree is already on `head`'s history: inputs this checkout holds
  // under a different checkpoint commit. Null when there is none.
  async function heldCheckpoint(head, inputs) {
    let common
    try { common = (await git(['merge-base', inputs, head])).stdout.trim() }
    catch (error) { if (error.code === 1) return null; throw error }
    const heldTrees = new Set((await git(['log', '--format=%T', `${common}..${head}`])).stdout.trim().split('\n').filter(Boolean))
    for (const line of (await git(['log', '--format=%H %T', `${common}..${inputs}`])).stdout.trim().split('\n').filter(Boolean)) {
      const [commit, tree] = line.split(' ')
      if (heldTrees.has(tree)) return commit
    }
    return null
  }

  async function containsBuildInputs(settled, inputs) {
    if (await isAncestor(inputs, settled)) return true
    // Independent room checkpoints can name distinct commits of identical
    // inputs. Prove equivalence on the author's history after their common
    // ancestor; never attach an unseen, different incoming input tree.
    let common
    try { common = (await git(['merge-base', inputs, settled])).stdout.trim() }
    catch (error) { if (error.code === 1) return false; throw error }
    const tree = (await git(['rev-parse', `${inputs}^{tree}`])).stdout.trim()
    const trees = (await git(['log', '--format=%T', `${common}..${settled}`])).stdout.trim().split('\n')
    return trees.includes(tree)
  }

  // The dropped files this settle's edit touched: those that differ from the
  // working tree the previous proposal was settled from (its build-tree
  // trailer). A drop is news when the edit that left it out changed it; the
  // rest were said when they last changed. Derived from refs that survive a
  // restart, so a daemon start does not say them all again (it held "already
  // reported" in memory, and after the 2026-11-11 07:53 deploy about 20
  // projects re-announced their scratch notes). With no previous proposal,
  // everything dropped is new.
  async function droppedByThisEdit(dropped, previousProposal, settled) {
    if (!dropped.length || !previousProposal) return dropped
    const previousMsg = (await git(['log', '-1', '--format=%B', previousProposal])).stdout
    const previousTree = sourceCommitOf(previousMsg)
    if (!previousTree || !(await commitExists(previousTree))) return dropped
    if (previousTree === settled) return []
    const changed = new Set((await git(['diff', '--name-only', '-z', previousTree, settled, '--', ...dropped])).stdout.split('\0').filter(Boolean))
    return dropped.filter(file => changed.has(file))
  }

  async function commitSettledTree({ sourceOperation = null, requireSourceCommit = false, markPhase, fallbackActor = null } = {}) {
    const conflicts = await unresolved()
    if (conflicts.length) return { ok: false, status: 'conflicted', conflicted: conflicts }
    // A merge the PERSON started is theirs to finish, and MERGE_HEAD is theirs too.
    if (await rev('MERGE_HEAD')) return { ok: false, status: 'merge-in-progress' }
    markPhase?.('disk-closure')
    const diskMembers = (await diskSourceMembers()).captureFiles
    markPhase?.('working-tree-capture')
    const untracked = diskMembers.length
      ? new Set((await git(['ls-files', '--others', '--exclude-standard', '-z'])).stdout.split('\0').filter(Boolean))
      : new Set()
    const settledState = await settledCommit({ extraAdd: diskMembers.filter(file => untracked.has(file)) })
    if (!settledState) return { ok: false, status: 'empty-checkout' }
    const { commit: settled, members, previousHead, indexPath, previousIndex } = settledState
    markPhase?.('accepted-base')
    let buildTreeCommit = null
    let acceptedParent = null
    if (preserveAcceptedBuildTree) {
      const accepted = await rev(fetchedRef)
      // Falling through with no accepted commit would hand back `settled` as the
      // build tree — the very value this option exists to stop using — and would
      // report ok. The neighbouring failure (ref present, names no build tree)
      // already refuses, so this one refuses too rather than silently differing.
      if (!accepted) {
        throw new Error(`${project}: ${fetchedRef} resolves to no commit, so there is no accepted build tree to preserve; refusing rather than building native edits from the room branch ${settled}`)
      }
      // A native room contains source, not the complete build inputs. Apply
      // its accumulated source delta to the immutable accepted build tree;
      // keep both the room branch and revision membership as they were.
      // The accepted projection can carry dependencies never tracked by this
      // room. Absence there is not a deletion by its writer. Compare against
      // the shared room history, so only authored changes overlay the inputs.
      const roomBase = (await git(['merge-base', accepted, settled])).stdout.trim()
      const records = (await git([
        'diff-tree', '-r', '--no-commit-id', '--raw', '--no-renames', '--abbrev=40', '-z', roomBase, settled,
      ])).stdout.split('\0').filter(Boolean)
      const entries = []
      const deletedFiles = []
      for (let index = 0; index < records.length; index += 2) {
        const [, mode, , sha] = records[index].split(/\s+/)
        const file = records[index + 1]
        if (mode === '000000') deletedFiles.push(file)
        else entries.push({ mode, sha, path: file })
      }
      const overlaid = await overlayOnBuildTree(accepted, [], deletedFiles, entries)
      if (!overlaid.commit) {
        throw new Error(`${project}: accepted source ${accepted} names no build tree; native edits cannot preserve its build inputs`)
      }
      // A room can retain unpublished work while a native writer advances
      // authority. Its full-input overlay descends from the accepted BUILD
      // tree, which need not contain the accepted SOURCE revision. Keep that
      // revision as ancestry too, or every later room save is WrongHead.
      acceptedParent = accepted
      buildTreeCommit = overlaid.commit
    } else {
      const accepted = await rev(fetchedRef)
      if (accepted) {
        const acceptedMsg = (await git(['log', '-1', '--format=%B', accepted])).stdout
        const acceptedSource = parseSourceCommitTrailer(acceptedMsg)
        const acceptedBuild = parseBuildTreeTrailer(acceptedMsg)
        // A native author may already have committed a follow-up when another
        // source revision of the same inputs arrives. Their branch must stay
        // put. Proven input ancestry lets the proposal acknowledge that source
        // revision without merging a filtered projection into their checkout.
        if (acceptedSource && await commitExists(acceptedSource) && await containsBuildInputs(settled, acceptedSource)) {
          acceptedParent = accepted
        } else if (acceptedBuild && !(await isClosureBuildTree(acceptedBuild)) && await commitExists(acceptedBuild) && await containsBuildInputs(settled, acceptedBuild)) {
          acceptedParent = accepted
        } else if (await isAncestor(accepted, await rev(localRef))) {
          acceptedParent = accepted
        }
      }
    }
    // THE BRANCH AND THE REVISION ARE TWO DIFFERENT TREES, and keeping them apart is the
    // whole point of this function now.
    //
    // The comment that stood here said the settled commit "already is the project revision",
    // and that was true only because a link had filtered the BRANCH down to the project's
    // closure first. That filtering is gone — a branch is the repository's history and must
    // stay a full branch, or `chapter-1 -> main -> chapter-2` cannot merge — so the closure
    // is computed here instead of inherited from a rewritten branch.
    //
    // WHY THE REVISION MUST STAY THE CLOSURE. Its manifest is read as the VERSIONED set by
    // `shadow-repo.mjs`'s `versionedFiles` — "a file is versioned here if it is versioned in
    // the revision being built, and nothing else decides" — and as the TRIGGER set by
    // `build-worker.mjs`'s scope read. A full-tree revision would version `_extensions` and
    // the library, and would make one library edit trigger rebuilds across every book root,
    // which the spec forbids by name.
    markPhase?.('revision-tree-read')
    const filtered = await filteredProjectCommit(settled, { namesBuildTree: true, buildTreeCommit, acceptedParent, sourceOperation, requireSourceCommit, markPhase, fallbackActor })
    markPhase?.('local-ref-and-index')
    // The branch CAS also needs Git's index lock through index publication.
    // Otherwise a merge can start after the CAS and lose its staged result to
    // our later reset. Compare the captured index after taking the lock so a
    // person's intervening staging is preserved too.
    // Only a settle that moves the branch has an index to publish. One that
    // committed nothing (its tree is HEAD's, so nothing the person staged
    // differs from HEAD) takes no lock: holding theirs for nothing is what made
    // a `git add` right after a save fail on index.lock, since 97b014d31 made
    // writing a watched include settle on its own.
    if (bookOwner) {
      const status = await workBranchStatus()
      if (!status.ok) return status
      if (previousHead && settled !== previousHead && !(await isAncestorStrict(previousHead, settled))) {
        return { ok: false, status: 'checkout-head-changed', previousHead,
          reason: `${project}: the settled tree at ${settled} does not continue course main at ${previousHead}. Main was preserved.` }
      }
    }
    const updatesAuthorIndex = settled !== previousHead && (bookOwner || await currentBranchRef() === workBranchRef)
    const indexLockPath = `${indexPath}.lock`
    const publicationIndex = path.join(os.tmpdir(), `tlda-publish-${projectPart}-${process.pid}-${Date.now()}.index`)
    let indexLock = null
    let indexPublished = false
    try {
      if (updatesAuthorIndex) {
        try {
          indexLock = await fs.promises.open(indexLockPath, 'wx')
        } catch (error) {
          if (error.code !== 'EEXIST') throw error
          const evidence = await indexLockEvidence(indexLockPath)
          return { ok: false, status: 'checkout-index-locked',
            reason: `${evidence?.reason || `${project}: Git already holds ${indexLockPath}`}; the source branch and author index were not changed.` }
        }
        if (await rev('MERGE_HEAD')) return { ok: false, status: 'merge-in-progress' }
        const currentHead = await rev(workBranchRef)
        if (currentHead !== previousHead) {
          return { ok: false, status: 'checkout-head-changed', previousHead, currentHead,
            reason: `${project}: its branch moved from ${previousHead || 'unborn'} to ${currentHead || 'unborn'} while source was settling; the newer branch and index were preserved.` }
        }
        const currentIndex = fs.existsSync(indexPath) ? await fs.promises.readFile(indexPath) : null
        if (await currentBranchRef() !== workBranchRef
          || (previousIndex === null ? currentIndex !== null : !currentIndex?.equals(previousIndex))) {
          return { ok: false, status: 'checkout-index-changed',
            reason: `${project}: the checkout branch or index changed while source was settling; the newer branch and author index were preserved.` }
        }
        // A one-tree `read-tree -m` over the person's own index keeps the stat
        // data of every entry the settled tree leaves unchanged. A bare
        // `read-tree` drops all of it, and the next `git diff`, `git add -u` or
        // `git status` re-hashes the whole tracked tree: 2-3.5 s of every deck
        // settle on a 477 MB course checkout.
        if (currentIndex) await copyIndex(currentIndex, (await fs.promises.stat(indexPath)).mtime, publicationIndex)
        await git(['read-tree', ...(currentIndex ? ['-m', '-i'] : []), settled], { env: { ...process.env, GIT_INDEX_FILE: publicationIndex } })
        await indexLock.writeFile(await fs.promises.readFile(publicationIndex))
      }
      try {
        await git(['update-ref', workBranchRef, settled, previousHead || '0'.repeat(40)])
      } catch (error) {
        const currentHead = await rev(workBranchRef)
        if (currentHead !== previousHead) {
          return { ok: false, status: 'checkout-head-changed', previousHead, currentHead,
            reason: `${project}: its branch moved from ${previousHead || 'unborn'} to ${currentHead || 'unborn'} while source was settling; the newer branch and index were preserved. The next edit will settle that branch.` }
        }
        throw error
      }
      if (indexLock) {
        await fs.promises.rename(indexLockPath, indexPath)
        indexPublished = true
      }
      await git(['update-ref', localRef, filtered.commit])
      if (filtered.changed) pendingRevisionAttribution = { revision: filtered.commit, consume: filtered.consumeAttribution }
    } finally {
      if (indexLock) {
        await indexLock.close()
        if (!indexPublished) await fs.promises.rm(indexLockPath, { force: true })
      }
      await fs.promises.rm(publicationIndex, { force: true })
    }
    // A normal checkout builds its branch. A native room builds the accepted
    // inputs with its source delta. Neither is the revision's identity.
    return {
      ok: true,
      revision: filtered.commit,
      buildTree: filtered.buildTree || buildTreeCommit || settled,
      changed: true,
      roots: filtered.roots || configuredRoots,
      members: filtered.members || members,
      dropped: filtered.dropped || [],
      settled,
    }
  }

  // `members` rides along so the caller can say WHO edited. The daemon knows --
  // jsonl-ingestor records every agent Edit/Write/MultiEdit and `resolveEditor`
  // answers "who touched these paths recently" -- but the answer needs the paths,
  // and this is the only place that has both the revision and its file list.
  //
  // Optional because `recover()` also pushes, and a revision recovered at startup
  // has no edit cluster behind it to attribute.
  /**
   * Combine the accepted head with our revision WITHOUT touching this
   * repository's checkout, index, or branches.
   *
   * `merge-tree --write-tree` merges two commits entirely in the object
   * database: it writes a tree and prints its id, and it reads nothing from the
   * working tree and writes nothing to it or to the index. That is what makes
   * it usable here at all -- `af6e7e196` removed five mutations of a repository
   * the app does not own, and none of them may come back.
   *
   * Exit 0 means a clean merge; exit 1 means a real conflict, and the stdout
   * carries the conflicted paths. That distinction is why this uses the
   * `--write-tree` form and not the legacy one, which prints `changed in both`
   * for any file both sides touched -- a report that is not about conflicts at
   * all and reads as one.
   */
  async function combineWithAcceptedHead(accepted, revision, { mergeBase = null } = {}) {
    try {
      const result = await git(['merge-tree', '--write-tree', ...(mergeBase ? [`--merge-base=${mergeBase}`] : []), accepted, revision])
      const tree = String(result.stdout || '').trim().split('\n')[0]
      // THROWN, never returned as a conflict. Exit 0 means git merged the two
      // cleanly, so output that is not a tree id is this code being wrong --
      // a bad invocation, a git that does not support `--write-tree`, a stubbed
      // runner. Returning it as `ok: false` let `pushRevision` label it
      // `conflict-held`, which tells the person their collaborator's edit
      // conflicts with theirs when nothing of the kind happened. An
      // implementation failure must never be reported as a fact about two
      // authors, and that is the same rule as the exit-code check below.
      if (!/^[0-9a-f]{40}$/.test(tree)) {
        throw new Error(`merge-tree reported success but wrote no tree for ${accepted.slice(0, 7)}+${revision.slice(0, 7)}: ${JSON.stringify(tree.slice(0, 80))}`)
      }
      return { ok: true, tree }
    } catch (error) {
      // Exit 1 is the answer "these genuinely conflict", not a failure to run.
      // Anything else is a broken invocation and must not be reported as a
      // conflict -- that would turn a bug in this code into a story about the
      // two authors.
      //
      // One fatal is a STATE, not a crash: exit 128 refusing unrelated
      // histories means the accepted head and this revision share no merge
      // base (a relink preserved server history the checkout never descended
      // from), so no merge can exist and none will exist on retry. Name it so
      // the refusal channel carries it with its recovery; throwing here
      // stalls every auto-settle identically forever. Any other fatal still
      // throws as itself, with the code and the fatal line attached.
      if (error?.code === 128 && /unrelated histor/i.test(String(error.stderr || ''))) {
        return { ok: false, status: 'unrelated-histories' }
      }
      if (error?.code !== 1) {
        if (error && error.code !== undefined) {
          throw new Error(`merge-tree failed (${error.code}): ${String(error.stderr || error.message || '').split('\n')[0]}`)
        }
        throw error
      }
      const lines = String(error.stdout || '').split('\n')
      const conflicted = [...new Set(lines
        .map(line => line.match(/^\d{6} [0-9a-f]{40} [123]\t(.+)$/))
        .filter(Boolean)
        .map(match => match[1]))]
      return { ok: false, conflicted }
    }
  }

  /**
   * `exact` publishes one named commit or nothing.
   *
   * The recovery below exists for a person whose edit raced the server: their
   * work must not be lost, so it is combined with the accepted head and the
   * combination is published. That is right for an edit and wrong for a
   * republication, where the whole point is that a SPECIFIC commit becomes the
   * published one. Combining would publish a commit that nobody named and that
   * did not exist a moment earlier -- authored, because `commit-tree` uses the
   * repository's identity, as the person who owns the checkout.
   *
   * So `exact` returns the rejection and stops: no `headChanged`, no merge, no
   * `commit-tree`, no recursion. The caller learns the named revision is not
   * publishable and decides what to do, which is not this function's call.
   */
  async function pushRevision(revision, { forceRebuild = false, members = null, exact = false, pushTarget = null, buildTree = null, afterHead = false, explicitOperation = undefined, teaching = undefined } = {}) {
    // A per-call push target is one-shot: the proposal push carries it as the
    // remote argument, never as a stored remote. The boundary is that the
    // sync's `remote` is fixed at `initialize` from the daemon's values, so
    // a classroom link whose caller named a different server and credential
    // must hand the proposal push a per-call target or the push goes to the
    // daemon's URL. Null means the caller named none — the ordinary
    // daemon-owned push through `remote`, unchanged.
    const target = pushTarget || remote
    const proposalRef = `refs/tlda/proposals/${daemonPart}/${branchPart}/${revision}`
    async function pushProposalRef() {
      let error = null
      for (let attempt = 1; attempt <= PROPOSAL_PUSH_ATTEMPTS; attempt += 1) {
        const startedAt = Date.now()
        log.info?.(`${project}: proposal push binding ${bindingPart} revision ${revision} attempt ${attempt}/${PROPOSAL_PUSH_ATTEMPTS} started`)
        try {
          const result = await runProposalPush(['push', '--porcelain', target, `${revision}:${proposalRef}`], { revision, proposalRef, timeoutMs: PROPOSAL_PUSH_TIMEOUT_MS, target, sourceOperation: explicitOperation || (forceRebuild ? 'rebuild' : 'unknown'), teaching })
          log.info?.(`${project}: proposal push binding ${bindingPart} revision ${revision} attempt ${attempt}/${PROPOSAL_PUSH_ATTEMPTS} completed in ${Date.now() - startedAt}ms`)
          return result
        } catch (attemptError) {
          error = attemptError
          const durationMs = Date.now() - startedAt
          const output = `${error.stdout || ''}\n${error.stderr || ''}\n${error.message || ''}`
          const wrongHead = /WrongHead\s+[0-9a-f]{40}/i.test(output)
          const retry = !wrongHead && attempt < PROPOSAL_PUSH_ATTEMPTS && isTransientPushFailure(error, durationMs)
          // `error.code` is the child's exit status when numeric, or a spawn
          // error code when a string — never an HTTP status; whatever status
          // Git printed stays where it printed it, in stderr.
          const redactedStderr = redactUrlCredentials(String(error.stderr || '')).trim()
          log.warn?.(`${project}: proposal push binding ${bindingPart} revision ${revision} attempt ${attempt}/${PROPOSAL_PUSH_ATTEMPTS} failed in ${durationMs}ms (${wrongHead ? 'wrong-head' : retry ? 'transient, retrying' : 'terminal'}) code=${error.code ?? '-'} signal=${error.signal ?? '-'} stderr=${redactedStderr || '-'}`)
          if (!retry) break
        }
      }
      throw error
    }
    // Guarded revisions carry their pin in the commit message. Read it once so
    // WrongHead handling — and recovery, which calls here without flags —
    // cannot combine a guarded candidate with a newly observed head and strip
    // its pin. A message that cannot be read fails loudly instead of pushing:
    // unreadable must never become unguarded.
    let commitMessage = null
    try {
      commitMessage = (await git(['log', '-1', '--format=%B', revision])).stdout
    } catch (error) {
      throw new Error(`${project}: cannot read proposal ${revision.slice(0, 12)} to judge its guarded pin: ${error?.message || error}`)
    }
    const pinInCommit = parseGuardedSourcePinTrailer(commitMessage)
    if (pinInCommit.error) throw new Error(`${project}: proposal ${revision.slice(0, 12)} carries ${pinInCommit.error}`)
    const hasGuardedPin = pinInCommit.present
    const actor = parseActorTrailers(commitMessage).actor
    async function confirm(submitted) {
      const admitted = await onSubmitted({ ...submitted, forceRebuild, members, actor, ...(explicitOperation ? { explicitOperation, teaching } : {}) })
      pendingProposal = admitted?.state === 'pending' ? { revision, submissionId: admitted.submissionId, wrongHead: () => wrongHead(null, actor) } : null
      if (proposalNeedsRebase(admitted)) return false
      await settleActorRecords(revision)
      return true
    }
    try {
      const result = await pushProposalRef()
      // THE BUILD TREE NEEDS NO PUSH OF ITS OWN. `filteredProjectCommit` parents this
      // revision on the branch commit, so the build tree is an ANCESTOR and the proposal push
      // carries it. Measured: a clean bare repo given only `<revision>:refs/tlda/proposals/…`
      // has the build-tree commit and can read its tree, and a cold executor fetching the
      // revision by sha has it too. A sha-keyed ref beside it added a second transport for an
      // object git already delivered — and `git-proposals.mjs` would have rejected it, because
      // a proposal push may only write the authenticated daemon namespace.
      const submitted = { status: 'SubmittedToBuildQueue', revision, proposalRef, buildTree, output: `${result.stdout || ''}${result.stderr || ''}` }
      if (onSubmitted && !await confirm(submitted)) return wrongHead()
      return { ok: true, ...submitted }
    } catch (error) {
      const output = `${error.stdout || ''}\n${error.stderr || ''}\n${error.message || ''}`
      // The project was renamed on the server: nothing under this name is
      // admitted, so there is no admission to confirm and nothing to merge.
      // The revision stays committed on the work branch.
      const renamedTo = renamedToIn(output)
      if (renamedTo) return { ok: false, status: 'renamed', renamedTo, revision }
      const match = output.match(/WrongHead\s+([0-9a-f]{40})/i)
      if (!match) {
        // No authoritative head verdict: the ref may or may not have
        // persisted, and HTTP status alone cannot say which. Confirm the
        // exact revision through the admission callback before reporting —
        // a queued revision is success however the push read. Without a
        // callback there is no confirmation, and a resolving no-op is not
        // one either: failure stays failure rather than becoming an
        // unproven queued success.
        try {
          if (!onSubmitted) throw new Error(`${project}: proposal push failed and no admission confirmation callback is wired`)
          if (!await confirm({ status: 'SubmittedToBuildQueue', revision, proposalRef, output })) return wrongHead()
          log.warn?.(`${project}: proposal push reported failure but revision ${revision.slice(0, 12)} is admitted; continuing`)
          return { ok: true, status: 'SubmittedToBuildQueue', revision, proposalRef, output }
        } catch (reconcileError) {
          // Both facts survive: this branch runs whenever confirmation throws,
          // including a caller timeout, so it must not assert server refusal —
          // the admission is unconfirmed, and the transport failure is the
          // evidence of what the push itself did. The transport error stays
          // on `cause` with its stdout/stderr for any output scraper.
          const combined = new Error(
            `${project}: proposal ${revision.slice(0, 12)} admission unconfirmed: ${reconcileError?.message || reconcileError} (proposal push also failed: ${error?.message || error})`
          )
          combined.cause = error
          throw combined
        }
      }

      return wrongHead(match[1])
    }

    async function wrongHead(head = null, fallbackActor = null) {
      // Before anything else, because `exact` must leave no trace: parking the
      // accepted head is a ref write, and a call that published nothing should
      // not have moved a ref either. Guarded behaves like exact: the pin is
      // fixed, and merging with a newly observed head would publish bytes the
      // caller never reviewed while discarding the condition it reviewed.
      if (exact || hasGuardedPin) {
        return { ok: false, status: 'WrongHead', head, revision, ...(exact ? { exact: true } : { guarded: true }) }
      }

      // Bring the accepted head in: fetched to fetchedRef, and fast-forwarded
      // or MERGED into the checkout when this is a native checkout whose tree
      // is clean (it is, right after a settle). A conflict comes back named.
      const brought = await headChanged(head)
      if (brought?.ok === false) return { ...brought, revision, proposal: revision }
      head = brought.revision || head
      if ((brought?.status === 'advanced' || brought?.status === 'merged') && !afterHead) {
        // The checkout now descends from the accepted head, so the edit that
        // was just refused can go through NOW, as a fresh settle of the merged
        // tree: one more attempt, flagged so a second WrongHead is returned as
        // such rather than looped on. Without this the person waits for their
        // own next save, which on 2026-10-20 was two and a half hours of
        // refusals on a deck.
        const resettled = await commitSettledTree({ sourceOperation: explicitOperation, fallbackActor })
        if (resettled.ok) {
          return pushRevision(resettled.revision, { forceRebuild, members: resettled.members, pushTarget, buildTree: resettled.buildTree, afterHead: true, explicitOperation, teaching })
        }
        return { ...resettled, head, revision }
      }

      // ONE attempt, never a loop. If a proposal built on the accepted head is
      // ALSO rejected, the head moved again while we were working, and the next
      // edit cluster will settle it. Retrying here would spin against a project
      // somebody else is actively pushing to.
      // WRONGHEAD IS RETURNED, NEVER COMBINED HERE.
      //
      // This built a combined revision — a merge of the accepted head with this one — and pushed
      // it. That is a NEW revision commit, and a new revision must name the build tree it was
      // formed against. It cannot: the merged tree belongs to neither side's branch commit, and
      // carrying the incoming trailer forward would associate it with a tree it was not built
      // from — the substitution this whole field exists to prevent.
      //
      // Pushing it and refusing later in assembly is not the same outcome: the submission exists,
      // the queue admits it, and the failure arrives under the wrong subject. Returning WrongHead
      // leaves the caller to settle again against the accepted head, which is what the person's
      // own next save does anyway.
      return { ok: false, status: 'WrongHead', head, revision }
    }
  }

  async function workBranchStatus() {
    const head = await currentBranchRef({ strict: true })
    if (head === workBranchRef) return { ok: true }
    return {
      ok: false,
      status: 'not-on-work-branch',
      head,
      workBranch: workBranchRef,
      reason: notOnWorkBranchReason(head),
    }
  }

  function notOnWorkBranchReason(head) {
    return `${project} is not syncing because this checkout is on ${head || 'a detached HEAD'} rather than its work branch ${shortBranch}. Run \`git checkout ${shortBranch}\` to sync.`
  }

  async function settle({ explicitOperation = 'unknown', refusal = null } = {}, queuedAt = performance.now()) {
    // Serialized with the push, even if the notice raced its admission reply.
    // A newer edit or a previous merge may already have replaced this proposal.
    if (refusal) {
      if (pendingProposal?.revision !== refusal.revision || pendingProposal.submissionId !== refusal.submissionId
        || await rev(localRef) !== refusal.revision) return
      const { wrongHead } = pendingProposal
      pendingProposal = null
      lastSubmittedRevision = null
      const result = await wrongHead()
      if (result.ok) lastSubmittedRevision = result.revision
      return result
    }
    const cycle = ++settleCycle
    const settleT0 = Date.now()
    const startedAt = performance.now()
    let phaseStartedAt = startedAt
    let phase = 'branch'
    const phaseMs = {}
    const markPhase = next => {
      const now = performance.now()
      phaseMs[phase] = Math.round(now - phaseStartedAt)
      phaseStartedAt = now
      phase = next
    }
    const outcome = (status, revision = null) => log.info?.(`${project}: settle cycle ${cycle} (${explicitOperation}) outcome=${status} revision=${revision ? revision.slice(0, 12) : '-'} in ${Date.now() - settleT0}ms`)
    // With a daemon-managed branch checked out, it commits and pushes. Otherwise
    // it does not.
    //
    // It used to commit and push regardless, to a branch the author was not
    // standing on. That is what left every checkout permanently dirty against
    // its own HEAD, and it is not a smaller version of the right behaviour — it
    // is the thing that made the branch useless.
    //
    // Declined LOUDLY and by name. A sync that quietly stops is the failure this
    // whole area is made of, so the reason travels back to the caller instead of
    // being a silent no-op.
    // The rule is about a PERSON's checkout — "if you have a daemon-managed
    // branch checked out". `.source-room/working` is the app's own tree, created
    // by ensureRepo with nobody standing in it, so there is no author to commit
    // under and nothing to be dirty against. Gating it would stop the browser
    // source editor's path outright, which is the opposite of the repair.
    let previousProposal, committed
    try {
      await adoptWorkBranch()
      const branchStatus = await workBranchStatus()
      if (!branchStatus.ok) { outcome(`branch:${branchStatus.status || 'refused'}`); return branchStatus }
      previousProposal = await rev(localRef)
      markPhase('conflicts')
      const settledTree = await commitSettledTree({ sourceOperation: explicitOperation, markPhase })
      if (!settledTree.ok) { outcome(`commit:${settledTree.status || 'failed'}`); return settledTree }
      // A settle says only the dropped files its own edit touched.
      markPhase('dropped-files')
      committed = { ...settledTree, dropped: await droppedByThisEdit(settledTree.dropped, previousProposal, settledTree.settled) }
    } finally {
      markPhase(null)
      const durationMs = Math.round(phaseStartedAt - startedAt)
      const checkoutWaitMs = Math.round(startedAt - queuedAt)
      if (durationMs + checkoutWaitMs >= 1000) recordSourceTiming('source-local-settle', {
        project, cycle, operation: explicitOperation, checkoutWaitMs, durationMs, phaseMs, revision: committed?.revision ?? null,
      })
    }
    outcome(`committed members=${committed.members?.length ?? '-'} dropped=${committed.dropped?.length ?? 0} prevProposal=${previousProposal ? previousProposal.slice(0, 12) : '-'}`, committed.revision)
    // Revision-level submit idempotency: one save submits once. This runs
    // inside the serialized chain, so a recovery settle queued behind a watch
    // settle reaches here only after the watch settle has committed — and
    // settledCommit then returns HEAD, the revision just submitted. Skipping
    // the second push is what makes the race a no-op in either order; the
    // equal-tree check below cannot do it, because the fetched head is stale
    // until headChanged runs. Recorded only on ok, so a failed push (throw)
    // or a WrongHead-derived refusal still retries on the next settle.
    if (committed.revision === lastSubmittedRevision) {
      outcome('already-submitted', committed.revision)
      return { ok: true, status: 'already-submitted', revision: committed.revision, dropped: committed.dropped }
    }
    const shared = await rev(fetchedRef) || await rev(appliedRef)
    if (shared) {
      const [oursTree, sharedTree] = await Promise.all([
        git(['rev-parse', `${committed.revision}^{tree}`]),
        git(['rev-parse', `${shared}^{tree}`]),
      ])
      if (oursTree.stdout.trim() === sharedTree.stdout.trim()) {
        // Equal CLOSURE trees are not yet a no-op: a change confined to files
        // the closure carries from the base (book-owned paths) reaches a build
        // only through the build tree the revision names, and
        // filteredProjectCommit creates a fresh revision exactly when that
        // build tree moves. Suppressing its push here discarded the revision
        // it made — measured 2026-10-31, an edit to shared/shared-style.qmd
        // settled locally and never reached the server, and every later
        // settle repeated the full closure scan to the same end. A revision
        // naming no build tree builds from its own tree.
        const [oursBuild, sharedBuild] = await Promise.all([
          effectiveBuildTree(committed.revision),
          effectiveBuildTree(shared),
        ])
        if (oursBuild === sharedBuild) {
          const previousTree = previousProposal && (await git(['rev-parse', `${previousProposal}^{tree}`])).stdout.trim()
          // Restoring accepted bytes supersedes a different local proposal too.
          // Only an unchanged proposal is a no-op; an undo must reach the queue.
          if (!previousTree || previousTree === oursTree.stdout.trim()) {
            outcome('equal-tree', committed.revision)
            await settleActorRecords(committed.revision)
            return { ok: true, status: 'equal-tree', revision: committed.revision, dropped: committed.dropped }
          }
        }
      }
    }
    // A push that reports success has to report what it left out in the same
    // breath, so `dropped` rides every settle result a caller can reach.
    // A revision reused unchanged keeps the operation it records: a settle of
    // an unchanged checkout can land on a refused rebuild or relink, and
    // sending that as an edit would carry it past the teaching guard.
    const recorded = recordedSourceOperation((await git(['log', '-1', '--format=%B', committed.revision])).stdout)
    const submitted = await pushRevision(committed.revision, { members: committed.members, buildTree: committed.buildTree, explicitOperation: recorded || explicitOperation })
    // The revision that was PUSHED. Normally the settled one; on the WrongHead
    // path it is the re-settle of the merged tree, and that is also what the
    // next settle of this unchanged checkout yields (filteredProjectCommit
    // hands back the chain tip when the tree is the same), so it is the value
    // that makes that next settle 'already-submitted' instead of a duplicate.
    if (submitted?.ok) lastSubmittedRevision = submitted.revision || committed.revision
    outcome(submitted?.ok ? 'pushed' : `push:${submitted?.status || 'failed'}`, submitted?.revision || committed.revision)
    return { ...submitted, dropped: committed.dropped }
  }

  // Blob id of in-memory bytes, without a subprocess per file. `git
  // hash-object` reads stdin or paths and this helper has neither, so the
  // unchanged check hashes here: `blob <len>\0<bytes>` sha1 is the whole
  // format, and the pin side comes from one `ls-tree`.
  function blobShaFor(content) {
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''))
    return createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex')
  }

  /**
   * Submit explicit room files as one atomic transaction.
   *
   * The caller (source-room POST) holds the publication serialization across
   * its pin check and this call. Inside the sync's existing serialization this
   * captures the current tree as a local-only baseline, builds the candidate
   * from the fixed base plus the exact requested bytes in a scratch index, and
   * pushes it — one transaction owner, no second. The working tree is not
   * touched until the candidate object exists and the refs point at it, so a
   * crash before then leaves HEAD where it was with the originals on disk, and
   * recovery can never publish the baseline: no ref ever points at it alone.
   *
   * A guarded SHA merges the caller's FIXED pin with the preserved baseline
   * through the existing `combineWithAcceptedHead` judgment — never a newly
   * observed head — with the baseline as the preservation parent; the request
   * resolves its own paths from the request alone, conflicts on other paths
   * refuse, and anything else chains on the baseline. Guarded candidates push
   * exact and refuse WrongHead; unguarded candidates keep the existing
   * combine path.
   */
  // THE BUILD TREE OF A ROOM SUBMISSION. The room checkout stands on a revision, and a
  // revision is its document closure, which deliberately leaves out what the render needs and no
  // document names -- `_extensions/`, a theme, filters. Naming the room's own commit as the build
  // tree therefore built every browser edit and every opened markdown chip without them. Measured
  // 2026-10-11 on the practice final: the accepted revision's build tree held 541 files including
  // `_extensions/tlda`; a chip's submission named a 7-file tree, and Quarto refused it with
  // "Unsupported project type tlda". So a submission builds from the revision it stands on: that
  // revision's build tree with the request laid over it. Null when the base names no build tree,
  // and the caller keeps its own commit, as before.
  async function overlayOnBuildTree(baseRevision, files, deletedFiles, entries = []) {
    if (!baseRevision) return { commit: null, base: null }
    const base = parseBuildTreeTrailer((await git(['log', '-1', '--format=%B', baseRevision])).stdout)
    if (!base) return { commit: null, base: null }
    return overlayRoomTree(base, files, deletedFiles, { entries, buildInputs: true })
  }

  async function overlayRoomTree(base, files, deletedFiles, { entries = [], buildInputs = false } = {}) {
    const tmpIndex = path.join(os.tmpdir(), `tlda-room-build-tree-${projectPart}-${process.pid}-${Date.now()}.index`)
    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex }
    try {
      await git(['read-tree', base], { env })
      // Queue settles already have immutable blobs. Carry their exact modes
      // and bytes without decoding binary content or flattening symlinks.
      for (const entry of entries) {
        await git(['update-index', '--add', '--cacheinfo', `${entry.mode},${entry.sha},${entry.path}`], { env })
      }
      for (const file of files) {
        const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content ?? ''))
        const blobPath = path.join(os.tmpdir(), `tlda-room-blob-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
        await fs.promises.writeFile(blobPath, content)
        try {
          const sha = (await git(['hash-object', '-w', blobPath])).stdout.trim()
          await git(['update-index', '--add', '--cacheinfo', `${file.mode === '100755' ? '100755' : '100644'},${sha},${file.path}`], { env })
        } finally {
          await fs.promises.rm(blobPath, { force: true })
        }
      }
      for (const filePath of deletedFiles) await git(['update-index', '--force-remove', '--', filePath], { env })
      if (buildInputs) await discardGeneratedOutputs(env)
      const tree = (await git(['write-tree'], { env })).stdout.trim()
      if (tree === (await git(['rev-parse', `${base}^{tree}`])).stdout.trim()) return { commit: base, base, tree }
      const subject = buildInputs ? 'tlda build tree for a room submission' : 'tlda accepted files for a room replacement'
      const commitArgs = ['commit-tree', tree, '-p', base, '-m', subject]
      if (buildInputs && await isClosureBuildTree(base)) commitArgs.push('-m', BUILD_TREE_SCOPE_CLOSURE_TRAILER)
      return {
        commit: (await git(commitArgs)).stdout.trim(),
        base,
        tree,
      }
    } finally {
      await fs.promises.rm(tmpIndex, { force: true })
    }
  }

  /**
   * The room's last save, when it was sent on top of `pin` and has not been
   * accepted yet. A guarded write the server refused also leaves its revision
   * at `localRef`, and is never carried into anybody else's save.
   */
  async function pendingRoomSave(pin) {
    const last = await rev(localRef)
    if (!last || !pin || last === pin || !await isAncestor(pin, last)) return null
    if (last === lastSubmittedRevision) return last
    const message = (await git(['log', '-1', '--format=%B', last])).stdout
    return parseGuardedSourcePinTrailer(message).present ? null : last
  }

  async function submitRoomFiles({ files = [], deletedFiles = [], expectedRevision = undefined, hasExpectedRevision = false, canMaterialize = null, onMaterialized = null, materialize: materializeRoom = true, acceptedOnly = false, restoredProse = null, revisionActor = { unknown: 'browser-actor-unwired' } } = {}) {
    if (acceptedOnly && (!hasExpectedRevision || !/^[0-9a-f]{40}$/i.test(expectedRevision || ''))) {
      throw new Error('an accepted-only submission requires a fixed accepted revision')
    }
    const materialize = materializeRoom && !acceptedOnly
    const guarded = hasExpectedRevision && (materialize || acceptedOnly)
    if (!materialize && !hasExpectedRevision) throw new Error('a room snapshot requires a fixed accepted revision')
    if (canMaterialize !== null && typeof canMaterialize !== 'function') throw new Error('canMaterialize must be a synchronous function')
    if (onMaterialized !== null && typeof onMaterialized !== 'function') throw new Error('onMaterialized must be a synchronous function')
    const mayMaterialize = change => {
      if (!canMaterialize) return true
      const result = canMaterialize(change)
      if (typeof result !== 'boolean') throw new Error('canMaterialize must return a synchronous boolean')
      return result
    }
    const materialized = change => {
      const result = onMaterialized?.(change)
      if (result && typeof result.then === 'function') throw new Error('onMaterialized must not return a promise')
    }
    markRoomSubmit('entered')
    if (!acceptedOnly) {
      await adoptWorkBranch()
      // The room tree stands on its work branch like any other checkout. The
      // internal stand runs directly because this function already holds the
      // serialization — the public wrapper would deadlock on it.
      if (await currentBranchRef() !== workBranchRef) {
        const stood = await standOnWorkBranch({})
        if (!stood?.ok) return { ok: false, status: stood.status || 'not-on-work-branch', reason: stood.reason || `could not stand on ${workBranchRef}` }
      }
      if (await rev('MERGE_HEAD')) return { ok: false, status: 'merge-in-progress' }
      const conflicts = await unresolved()
      if (conflicts.length) return { ok: false, status: 'conflicted', conflicted: conflicts }
    }
    let pin = undefined
    if (hasExpectedRevision) {
      if (expectedRevision !== null && !/^[0-9a-f]{40}$/i.test(expectedRevision || '')) {
        return { ok: false, status: 'invalid-expected-revision', reason: 'expectedRevision must be a 40-character Git SHA, explicit null, or omitted' }
      }
      pin = expectedRevision === null ? null : String(expectedRevision).toLowerCase()
    }
    // The accepted head for guarded decisions. Absence is a value here (the
    // explicit-null case, returned as null), not an error — but a failed fetch
    // refuses loudly instead of submitting against a head that was never read.
    let fetched
    try {
      fetched = await fetchHead()
      markRoomSubmit('fetched')
    } catch (error) {
      return { ok: false, status: 'fetch-failed', reason: `cannot fetch the accepted head: ${error?.message || error}` }
    }
    const firstRoomSubmission = preserveAcceptedBuildTree && guarded && materialize && pin === null
    if ((acceptedOnly || firstRoomSubmission) && fetched !== pin) return { ok: false, status: 'WrongHead', head: fetched }
    let adoptingAccepted = false
    let publishReplacement = false
    const acceptedEntries = new Map()
    const requestedWorkingAligned = () => {
      for (const file of files) {
        try {
          const target = path.join(sourceDir, file.path)
          const stat = fs.lstatSync(target)
          const wanted = Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content ?? ''))
          if (!stat.isFile() || !fs.readFileSync(target).equals(wanted)) return false
          if (acceptedEntries.has(file.path) && (stat.mode & 0o111 ? '100755' : '100644') !== acceptedEntries.get(file.path).mode) return false
        } catch { return false }
      }
      for (const filePath of deletedFiles) {
        try { fs.lstatSync(path.join(sourceDir, filePath)); return false } catch (error) {
          if (error.code !== 'ENOENT') return false
        }
      }
      return true
    }
    // Already-accepted bytes need no publication. When the active tree differs,
    // preserve it below before adopting only the requested accepted files.
    // Equality on the accepted side alone never proves the room is aligned.
    if (materialize && hasExpectedRevision && pin !== null) {
      try {
        const entries = new Map()
        for (const record of (await git(['ls-tree', '-r', '-z', pin])).stdout.split('\0').filter(Boolean)) {
          const tab = record.indexOf('\t')
          if (tab < 0) continue
          const [mode, type, sha] = record.slice(0, tab).split(/\s+/)
          entries.set(record.slice(tab + 1), { mode, type, sha })
        }
        publishReplacement = preserveAcceptedBuildTree && files.length > 0 && deletedFiles.length === 0
          && files.every(file => {
            const entry = entries.get(file.path)
            return entry?.type === 'blob' && ['100644', '100755'].includes(entry.mode)
          })
        if (publishReplacement && fetched !== pin) return { ok: false, status: 'WrongHead', head: fetched }
        let pinMatches = true
        for (const file of files) {
          const entry = entries.get(file.path)
          if (!entry || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || entry.sha !== blobShaFor(file.content)) { pinMatches = false; break }
        }
        if (pinMatches) {
          for (const filePath of deletedFiles) {
            if (entries.has(filePath)) { pinMatches = false; break }
          }
        }
        if (pinMatches) {
          const accepted = await rev(fetchedRef)
          if (accepted !== pin) return { ok: false, status: 'WrongHead', head: accepted }
          for (const [filePath, entry] of entries) acceptedEntries.set(filePath, entry)
          const activeMatches = requestedWorkingAligned()
          if (activeMatches) {
            for (const file of files) materialized({ path: file.path, present: true, mode: entries.get(file.path).mode, acceptedRevision: pin, revision: pin, requested: true })
            for (const filePath of deletedFiles) materialized({ path: filePath, present: false, acceptedRevision: pin, revision: pin, requested: true })
            if (!requestedWorkingAligned()) return { ok: false, status: 'materialization-held', reason: 'the live room retained text that differs from the requested accepted source' }
            return { ok: true, status: 'unchanged', revision: null, dropped: [] }
          }
          adoptingAccepted = files.length === 1 && deletedFiles.length === 0
        }
      } catch (error) {
        return { ok: false, status: 'pin-unavailable', reason: `the pinned revision ${pin} cannot be read in this checkout: ${error?.message || error}` }
      }
    }
    // Requested paths must be files-or-absent on disk before anything is
    // captured: a directory standing where a requested file goes — or where a
    // requested delete lands — would fail mid-materialization, after the refs
    // moved. Refusing here leaves HEAD, index, and workdir as the stand left
    // them.
    for (const file of acceptedOnly ? [] : files) {
      let stat = null
      try { stat = fs.lstatSync(path.join(sourceDir, file.path)) } catch { stat = null }
      if (stat?.isDirectory()) {
        return { ok: false, status: 'conflicted', reason: `requested file ${file.path} collides structurally with a directory on disk; rebase the request onto the current head explicitly` }
      }
    }
    for (const filePath of acceptedOnly ? [] : deletedFiles) {
      let stat = null
      try { stat = fs.lstatSync(path.join(sourceDir, filePath)) } catch { stat = null }
      if (stat?.isDirectory()) {
        return { ok: false, status: 'conflicted', reason: `requested delete ${filePath} names a directory on disk; rebase the request onto the current head explicitly` }
      }
    }
    // Baseline: capture the current tree — including any untracked path this
    // operation will overwrite or delete — as a local commit that is never
    // pushed on its own. The capture stages into `settledCommit`'s copied
    // index only: no ref moves and no real-index writes here, so a refusal or
    // crash before the candidate leaves HEAD, the index, and the workdir as
    // the stand left them (the stand's and migration's own effects persist),
    // plus unreachable baseline objects, and recovery can never push this
    // baseline as an unguarded revision.
    const requestedPaths = [...files.map(file => file.path), ...deletedFiles]
    const preserve = (acceptedOnly ? [] : requestedPaths)
      .filter(filePath => {
        try { fs.lstatSync(path.join(sourceDir, filePath)); return true } catch (error) {
          if (error.code === 'ENOENT') return false
          throw error
        }
      })
    const baselineState = acceptedOnly ? null : await settledCommit({ extraAdd: preserve, keepAbsent: true, deletions: deletedFiles })
    markRoomSubmit('baseline')
    const baseline = baselineState ? baselineState.commit : null
    // Candidate base. A guarded SHA reuses the existing fixed-pin merge
    // judgment: `combineWithAcceptedHead` merges entirely in the object
    // database and content-automerges disjoint same-file edits — the conflict
    // semantics every caller already lives under, not broadened here. The
    // request resolves its own paths from the request alone: conflicts the
    // request covers are carried through the request overlay, and anything
    // else refuses. Anything unguarded chains on the baseline.
    const requested = new Set(requestedPaths)
    const needMerge = Boolean(!adoptingAccepted && materialize && hasExpectedRevision && pin !== null && baseline && baseline !== pin)
    let seed = baseline
    let seedTree = null
    const parents = []
    if (hasExpectedRevision && pin !== null && !adoptingAccepted) {
      parents.push(pin)
      if (!baseline || baseline === pin) seed = pin
      else parents.push(baseline)
    } else if (baseline) {
      seed = baseline
      parents.push(baseline)
    }
    // An ordinary snapshot publishes only its approved paths over the fixed
    // accepted head. Other durable room drafts remain preservation history,
    // never implicit resolutions or part of this proposal's source tree.
    // A save of another file that is still building is neither: this revision
    // descends from it, so without its text this one would undo it.
    const pending = !materialize && !acceptedOnly ? await pendingRoomSave(pin) : null
    if (!materialize) seed = pending || pin
    // Adopting bytes that are already accepted is a local choice, not a
    // publication or a merge of other drafts. Keep every non-requested HEAD
    // entry and index entry as it was; the baseline parent retains the replaced
    // working text, including the selected draft. The pin is not a parent:
    // adopting one file does not claim its unrelated conflicts were merged.
    if (adoptingAccepted) seed = baselineState?.previousHead || pin
    if (!needMerge) {
      if (seed) seedTree = (await git(['rev-parse', `${seed}^{tree}`])).stdout.trim()
      else seedTree = EMPTY_TREE
    } else {
      const merge = await combineWithAcceptedHead(pin, baseline)
      if (!merge.ok) {
        if (merge.status === 'unrelated-histories') {
          return { ok: false, status: 'unrelated-histories', reason: `guarded pin ${pin} shares no history with the preserved baseline; adopting one lineage is an operator act` }
        }
        const foreign = (merge.conflicted || []).filter(filePath => !requested.has(filePath))
        if (foreign.length) {
          const paths = foreign.slice(0, 10)
          return { ok: false, status: 'conflicted', reason: `guarded pin ${pin} conflicts with preserved non-requested changes (${paths.join(', ')}${foreign.length > paths.length ? ', …' : ''}); rebase the request onto the current head explicitly` }
        }
        // Every conflict is request-covered: carry the conflict tree. The
        // requested paths are stripped from both sides, so the second merge
        // judges only what the request does not resolve; the request overlay
        // below then decides its own paths. A side holding a directory where
        // the request names a file cannot be stripped — the removal is a
        // silent no-op (exit 0, measured), which would smuggle the directory
        // past the judgment — so it refuses as a structural conflict instead.
        if (requested.size) {
          const stripTypes = new Map()
          for (const side of [pin, baseline]) {
            for (const record of (await git(['ls-tree', '-z', side, '--', ...requested])).stdout.split('\0').filter(Boolean)) {
              const tab = record.indexOf('\t')
              if (tab < 0) continue
              stripTypes.set(`${side}\0${record.slice(tab + 1)}`, record.slice(0, tab).split(/\s+/)[1])
            }
          }
          const blocked = [...requested].filter(filePath => stripTypes.get(`${pin}\0${filePath}`) === 'tree' || stripTypes.get(`${baseline}\0${filePath}`) === 'tree')
          if (blocked.length) {
            const paths = blocked.slice(0, 10)
            return { ok: false, status: 'conflicted', reason: `requested paths collide structurally with preserved directories (${paths.join(', ')}${blocked.length > paths.length ? ', …' : ''}); rebase the request onto the current head explicitly` }
          }
        }
        const stripIndex = path.join(os.tmpdir(), `tlda-room-strip-${process.pid}-${Date.now()}`)
        const stripped = []
        try {
          for (const side of [pin, baseline]) {
            const stripEnv = { ...process.env, GIT_INDEX_FILE: stripIndex }
            await git(['read-tree', side], { env: stripEnv })
            if (requested.size) await git(['update-index', '--force-remove', '--', ...requested], { env: stripEnv })
            const strippedTree = (await git(['write-tree'], { env: stripEnv })).stdout.trim()
            if (!/^[0-9a-f]{40}$/.test(strippedTree || '')) throw new Error(`${project}: stripped candidate base was not written`)
            stripped.push((await git(['commit-tree', strippedTree, '-p', side, '-m', 'tlda guarded request strip'])).stdout.trim())
          }
        } finally {
          await fs.promises.rm(stripIndex, { force: true })
        }
        // The stripped sides agree wherever the request decides, so this
        // merge judges the non-requested remainder only. A conflict here —
        // rename fallout from the strip, or a directory boundary the type
        // probe above did not name — refuses rather than resolving.
        const carried = await combineWithAcceptedHead(stripped[0], stripped[1])
        if (!carried.ok) {
          const residual = carried.status === 'unrelated-histories' ? [] : (carried.conflicted || [])
          const paths = residual.slice(0, 10)
          return { ok: false, status: 'conflicted', reason: `guarded pin ${pin} conflicts with preserved non-requested changes (${paths.join(', ') || 'unresolved merge state'}${residual.length > paths.length ? ', …' : ''}); rebase the request onto the current head explicitly` }
        }
        seedTree = carried.tree
      } else {
        seedTree = merge.tree
      }
    }
    // Build the candidate tree in a scratch index (the same shape
    // `filteredProjectCommit` uses), leaving the working tree untouched until
    // the candidate object exists.
    markRoomSubmit('base')
    const scratchDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tlda-room-files-'))
    try {
      const env = { ...process.env, GIT_INDEX_FILE: path.join(scratchDir, 'index') }
      try {
        await git(['read-tree', seedTree], { env })
      } catch (error) {
        return { ok: false, status: 'pin-unavailable', reason: `the candidate base ${seed || 'empty tree'} is not present in this checkout: ${error?.message || error}` }
      }
      // Deletions first: clearing a path the request deletes lets a file
      // overlay land on it, and a deletion resolves its own path — present,
      // or absent (silent no-op, matching the old workdir flow). A directory
      // standing where a deleted file goes refuses below: `--force-remove`
      // would silently keep it (exit 0, measured), publishing a tree the
      // request did not describe, while dropping it would publish the loss of
      // non-requested content. `--force-remove` because plain `--remove`
      // only drops paths missing from the working tree — and the working
      // tree still holds the originals by design.
      // (A path named in both lists is rejected as contradictory before this
      // runs, so order between the two blocks decides nothing.)
      if (deletedFiles.length) {
        const seedTypes = new Map()
        for (const record of (await git(['ls-tree', '-z', seedTree, '--', ...deletedFiles])).stdout.split('\0').filter(Boolean)) {
          const tab = record.indexOf('\t')
          if (tab < 0) continue
          seedTypes.set(record.slice(tab + 1), record.slice(0, tab).split(/\s+/)[1])
        }
        const dirDeletes = deletedFiles.filter(filePath => seedTypes.get(filePath) === 'tree')
        if (dirDeletes.length) {
          const paths = dirDeletes.slice(0, 10)
          return { ok: false, status: 'conflicted', reason: `requested deletes collide structurally with preserved directories (${paths.join(', ')}${dirDeletes.length > paths.length ? ', …' : ''}); rebase the request onto the current head explicitly` }
        }
        await git(['update-index', '--force-remove', '--', ...deletedFiles], { env })
      }
      if (files.length) {
        const tmpPaths = []
        for (const [index, file] of files.entries()) {
          const tmp = path.join(scratchDir, `blob-${index}`)
          await fs.promises.writeFile(tmp, Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content ?? '')))
          tmpPaths.push(tmp)
        }
        const shas = (await git(['hash-object', '-w', '--', ...tmpPaths])).stdout.split('\n').map(line => line.trim()).filter(Boolean)
        if (shas.length !== files.length) throw new Error(`${project}: hashing the requested files returned ${shas.length} ids for ${files.length} files`)
        const indexArgs = ['update-index', '--add']
        for (const [index, file] of files.entries()) {
          const mode = adoptingAccepted ? acceptedEntries.get(file.path).mode : '100644'
          indexArgs.push('--cacheinfo', `${mode},${shas[index]},${file.path}`)
        }
        try {
          await git(indexArgs, { env })
        } catch (error) {
          // A requested file over content the request does not clear (a merged
          // directory standing where the file goes) is a structural conflict:
          // dropping the directory silently would publish the loss of
          // non-requested content. Anything else is mechanical, and throws.
          const detail = `${error.stdout || ''}\n${error.stderr || ''}\n${error.message || ''}`
          if (/both a file and as a directory/.test(detail)) {
            return { ok: false, status: 'conflicted', reason: `requested file collides structurally with preserved content: ${detail.split('\n').map(line => line.trim()).filter(Boolean)[0].slice(0, 160)}` }
          }
          throw error
        }
      }
      const tree = (await git(['write-tree'], { env })).stdout.trim()
      if (!/^[0-9a-f]{40}$/.test(tree || '')) throw new Error(`${project}: candidate tree was not written`)
      if (!baseline && !seed && tree === EMPTY_TREE) return { ok: false, status: 'empty-checkout' }
      if (acceptedOnly && tree === seedTree) return { ok: true, status: 'unchanged', revision: null, dropped: [] }
      let candidate = null
      let candidateBody = null
      // No-change candidate reuses its base commit — except guarded, which
      // always writes its own commit so the pin trailer is present on what is
      // pushed.
      if (tree === seedTree && seed && !hasExpectedRevision) {
        candidate = seed
      } else {
        candidateBody = (await resolveAttribution(requestedPaths, tree, revisionActor)).body
        // A local adoption is already accepted and must follow later accepted
        // saves. Ordinary snapshots still publish through ancestry checks.
        if (guarded && !adoptingAccepted) candidateBody += `\n${formatGuardedSourcePinTrailer(pin)}`
        const args = ['commit-tree', tree, '-m', 'tlda settled edit cluster', '-m', candidateBody]
        for (const parent of parents) args.push('-p', parent)
        candidate = (await git(args)).stdout.trim()
      }
      // TWO COMMITS, like the daemon's settle, because a revision is not a branch commit.
      //
      // This wrote ONE commit to both refs, so a browser edit's revision was also its own build
      // tree — and a commit cannot name its own sha, so that revision named none and a build of
      // it refuses. The daemon's settle already writes the pair: the tracked tree on the work
      // branch, then a distinct revision commit whose trailer names it.
      //
      // The candidate IS the branch commit here and the revision is derived from it. An identical
      // tree is expected and fine: a distinct commit with the same tree is always available, and
      // that is what lets a revision always name its build tree without naming itself.
      //
      // The baseline stays reachable through the branch commit, as before, never through a ref of
      // its own.
      const acceptedHead = pending || (hasExpectedRevision && pin !== null ? pin : await rev(fetchedRef))
      const { commit: buildTreeCommit, base: buildTreeBase, tree: buildInputs } = adoptingAccepted ? { commit: null, base: null } : await overlayOnBuildTree(
        acceptedHead,
        files,
        deletedFiles,
      )
      markRoomSubmit('build-tree-overlay')
      const extraTrailers = [
        guarded && formatGuardedSourcePinTrailer(pin),
        guarded && restoredProse && formatRestoredProseTrailer(restoredProse),
      ].filter(Boolean).join('\n')
      // The working candidate preserves the room's drafts. A pinned replacement
      // publishes just the requested bytes over the accepted source.
      const publishedSource = !adoptingAccepted && publishReplacement
        ? await overlayRoomTree(pin, files, deletedFiles)
        : null
      const pinnedPublication = acceptedOnly || publishedSource !== null
      // A restored reference can reach an input still present in the accepted
      // build. Walk those inputs only for recorded roots and a closure tree
      // containing the entire requested source unchanged.
      const scanBuildInputs = publishedSource && buildInputs && buildInputs !== publishedSource.tree
        && await isClosureBuildTree(buildTreeCommit)
        && parseDocumentRootsTrailer((await git(['log', '-1', '--format=%B', pin])).stdout)?.length
        && await headMatchesClosureBuildTree(buildTreeCommit, publishedSource.commit)
      const projection = scanBuildInputs ? buildTreeCommit : publishedSource?.commit || candidate
      const roomRevision = adoptingAccepted ? null : await filteredProjectCommit(projection, {
        acceptedParent: acceptedHead,
        namesBuildTree: true,
        extraTrailers,
        buildTreeCommit,
        baseTreeCommit: pinnedPublication ? pin : buildTreeBase || baseline,
        acceptedOverlayPaths: pinnedPublication ? requestedPaths : null,
        revisionActor,
      })
      markRoomSubmit('room-commit')
      if (acceptedOnly && roomRevision.tree !== tree) {
        return {
          ok: false, status: 'closure-changed',
          reason: `the exact accepted overlay is tree ${tree}, but the project’s document closure produces ${roomRevision.tree}`,
        }
      }
      if (publishedSource && roomRevision.tree !== publishedSource.tree) {
        // Only membership may change. Every requested edit must survive.
        const changes = (await git([
          'diff-tree', '-r', '--no-commit-id', '--no-renames', '--name-status', '-z', publishedSource.tree, roomRevision.tree,
        ])).stdout.split('\0').filter(Boolean)
        for (let i = 0; i < changes.length; i += 2) {
          const file = changes[i + 1]
          if (!requested.has(file) && (changes[i] === 'D' || (scanBuildInputs && changes[i] === 'A'))) continue
          return {
            ok: false, status: 'closure-changed',
            reason: changes[i] === 'D'
              ? `the edited documents no longer include ${file}, so its requested edit would be lost`
              : `${file} differs between the requested source ${publishedSource.tree} and its document closure ${roomRevision.tree}`,
          }
        }
      }
      if (firstRoomSubmission) {
        // Record the relationship on the private branch after forming the
        // proposal. Neither working commit is a parent of the publication.
        candidate = (await git([
          'commit-tree', tree, '-p', candidate, '-p', roomRevision.commit,
          '-m', 'tlda settled edit cluster', '-m', candidateBody,
        ])).stdout.trim()
      }
      if (!acceptedOnly) {
        const guardedBranch = adoptingAccepted || bookOwner
        if (guardedBranch && await currentBranchRef() !== workBranchRef) return { ok: false, status: 'not-on-work-branch' }
        await git(['update-ref', workBranchRef, candidate, ...(guardedBranch ? [baselineState?.previousHead || '0'.repeat(40)] : [])])
        if (!adoptingAccepted) await git(['update-ref', localRef, roomRevision.commit])
      }
      // Materialize narrowly: requested paths unconditionally, plus genuine
      // merged pin-side changes only where the workdir still holds baseline
      // bytes. Every other active file — including edits that arrived after
      // the baseline snapshot — is left untouched on disk. The real index is
      // brought to the candidate afterwards with the existing `reset --mixed`
      // (same gate as `commitSettledTree`), which touches no workdir bytes.
      if (materialize && await currentBranchRef() === workBranchRef) {
        // Requested paths: the explicit instruction wins unconditionally — no
        // changed-set filter. A requested path the baseline captured at
        // request bytes may have drifted after the snapshot; the request
        // still wins. The baseline preserves the snapshot bytes, not the
        // drifted value.
        if (files.length) {
          const blobs = new Map()
          for (const record of (await git(['ls-tree', '-z', candidate, '--', ...files.map(file => file.path)])).stdout.split('\0').filter(Boolean)) {
            const tab = record.indexOf('\t')
            if (tab < 0) continue
            blobs.set(record.slice(tab + 1), record.slice(0, tab).split(/\s+/)[2])
          }
          const stageArgs = ['update-index', '--add']
          for (const file of files) {
            const sha = blobs.get(file.path)
            if (!sha) throw new Error(`${project}: candidate is missing requested path ${file.path}`)
            const mode = adoptingAccepted ? acceptedEntries.get(file.path).mode : '100644'
            stageArgs.push('--cacheinfo', `${mode},${sha},${file.path}`)
          }
          await git(stageArgs)
          for (const file of files) {
            const target = path.join(sourceDir, file.path)
            let previousMode = null
            if (adoptingAccepted) {
              try {
                const previous = fs.lstatSync(target)
                if (previous.isFile()) previousMode = previous.mode & 0o777
              } catch (error) { if (error.code !== 'ENOENT') throw error }
            }
            atomicWrite(target, Buffer.isBuffer(file.content) ? file.content : Buffer.from(String(file.content ?? '')))
            const mode = adoptingAccepted ? acceptedEntries.get(file.path).mode : '100644'
            if (adoptingAccepted) {
              const permissions = previousMode ?? (fs.lstatSync(target).mode & 0o777)
              fs.chmodSync(target, mode === '100755' ? permissions | 0o111 : permissions & ~0o111)
            }
            materialized({ path: file.path, present: true, mode, revision: candidate, requested: true, ...(adoptingAccepted ? { acceptedRevision: pin } : {}) })
          }
        }
        for (const filePath of deletedFiles) {
          fs.rmSync(path.join(sourceDir, filePath), { force: true })
          materialized({ path: filePath, present: false, revision: candidate, requested: true })
        }
        // Merged pin-side paths: candidate blobs are read upfront, then each
        // path compares and writes synchronously with no await between the
        // two — an edit landing before the compare is seen and skips, and
        // none can land between the compare and the write. Anything that is
        // not baseline bytes — a post-baseline edit, bytes the baseline never
        // captured, a non-file — keeps the workdir and stays dirty for the
        // ordinary settle flow.
        const diffBase = baseline || EMPTY_TREE
        const changed = new Set((await git(['diff', '--name-only', '-z', diffBase, candidate, '--'])).stdout.split('\0').filter(Boolean))
        const pinSide = adoptingAccepted ? [] : [...changed].filter(filePath => !requested.has(filePath))
        if (pinSide.length) {
          const baseBlobs = new Map()
          const baseModes = new Map()
          if (baseline) {
            for (const record of (await git(['ls-tree', '-z', baseline, '--', ...pinSide])).stdout.split('\0').filter(Boolean)) {
              const tab = record.indexOf('\t')
              if (tab < 0) continue
              const [mode, , sha] = record.slice(0, tab).split(/\s+/)
              baseModes.set(record.slice(tab + 1), mode)
              baseBlobs.set(record.slice(tab + 1), sha)
            }
          }
          const candShas = new Map()
          const candModes = new Map()
          for (const record of (await git(['ls-tree', '-z', candidate, '--', ...pinSide])).stdout.split('\0').filter(Boolean)) {
            const tab = record.indexOf('\t')
            if (tab < 0) continue
            const [mode, type, sha] = record.slice(0, tab).split(/\s+/)
            candModes.set(record.slice(tab + 1), mode)
            // Non-blob entries (a directory standing where a file was) carry
            // no file bytes; they stay out of the byte map so the loop below
            // can tell "write these bytes" from "leave this alone".
            if (type === 'blob') candShas.set(record.slice(tab + 1), sha)
          }
          const candBytes = new Map()
          for (const [filePath, sha] of candShas) {
            const out = (await git(['cat-file', '-p', sha], { encoding: 'buffer' })).stdout
            if (!Buffer.isBuffer(out)) throw new Error(`${project}: reading candidate bytes for ${filePath} did not return bytes`)
            candBytes.set(filePath, out)
          }
          const writePinSide = (target, filePath, previous) => {
            // The mode travels with the bytes: executables keep their bit,
            // symlinks are recreated as links, and anything else (a submodule
            // or directory boundary) is left for the ordinary flow rather
            // than flattened into a file.
            const mode = candModes.get(filePath)
            if (!['120000', '100644', '100755'].includes(mode)) return
            if (!mayMaterialize({ path: filePath, present: true, mode, revision: candidate, requested: false, previous })) return
            if (mode === '120000') {
              fs.rmSync(target, { force: true })
              fs.mkdirSync(path.dirname(target), { recursive: true })
              fs.symlinkSync(candBytes.get(filePath).toString(), target)
            } else if (mode === '100644' || mode === '100755') {
              atomicWrite(target, candBytes.get(filePath))
              if (mode === '100755') fs.chmodSync(target, 0o755)
            }
            materialized({ path: filePath, present: true, mode, revision: candidate, requested: false })
          }
          for (const filePath of pinSide) {
            const target = path.join(sourceDir, filePath)
            let stat = null
            try { stat = fs.lstatSync(target) } catch { stat = null }
            const base = baseBlobs.get(filePath)
            if (!stat) {
              // Absent on disk: write only a pin-added path (the baseline
              // never held it, so nothing is clobbered).
              if (!base && candBytes.has(filePath)) writePinSide(target, filePath, { present: false })
              continue
            }
            // A non-file, bytes the baseline never captured, or a baseline
            // that was never a regular file here: never clobber, whatever it
            // is.
            if (!stat.isFile() || !base) continue
            const baseMode = baseModes.get(filePath)
            if (baseMode !== '100644' && baseMode !== '100755') continue
            if ((stat.mode & 0o111 ? '100755' : '100644') !== baseMode) continue
            let disk = null
            try { disk = fs.readFileSync(target) } catch { continue }
            if (blobShaFor(disk) !== base) continue
            // Blob bytes write; true candidate absence removes; a non-blob
            // entry the candidate still holds (directory or submodule) leaves
            // the workdir for the ordinary flow — it did not delete the path.
            if (candBytes.has(filePath)) writePinSide(target, filePath, { present: true, content: disk, mode: baseMode })
            else if (!candModes.has(filePath) && mayMaterialize({ path: filePath, present: false, revision: candidate, requested: false, previous: { present: true, content: disk, mode: baseMode } })) {
              fs.rmSync(target, { force: true })
              materialized({ path: filePath, present: false, revision: candidate, requested: false })
            }
          }
        }
        // The author's index up to the commit just moved under them — the same
        // repair `commitSettledTree` makes, with the same gate. Without it the
        // real index still holds pre-baseline entries after the refs move, and
        // status reports MM. Disk untouched.
        if (!adoptingAccepted) await git(['reset', '-q', '--mixed'])
      }
      if (!acceptedOnly && !materialize && await currentBranchRef() === workBranchRef) await git(['reset', '-q', '--mixed'])
      if (adoptingAccepted) {
        if (!requestedWorkingAligned()) return { ok: false, status: 'materialization-held', reason: 'the live room retained text that differs from the requested accepted source' }
        return { ok: true, status: 'unchanged', revision: null, dropped: [] }
      }
      // THE SUBMITTED IDENTITY, not the branch commit. The settle path dedups on the revision it
      // pushes; this compared the candidate, so a watcher echo of a room submit could resubmit the
      // same revision under a different comparison.
      if (roomRevision.commit === lastSubmittedRevision) {
        // The identity actually compared, which is the revision. Reporting the candidate here
        // would name a commit the caller never submitted.
        return { ok: true, status: 'already-submitted', revision: roomRevision.commit, dropped: [] }
      }
      const submitted = await pushRevision(roomRevision.commit, { members: requestedPaths, exact: guarded, buildTree: roomRevision.buildTree || buildTreeCommit || candidate, explicitOperation: 'edit' })
      markRoomSubmit('pushed')
      if (submitted?.ok) lastSubmittedRevision = roomRevision.commit
      return { ...submitted, dropped: [] }
    } finally {
      await fs.promises.rm(scratchDir, { recursive: true, force: true })
    }
  }

  async function submitCurrent(options = {}) {
    // Link submits even when Git refused the checkout. Never publish another
    // branch's tree to main in that case.
    if (bookOwner) {
      const status = await workBranchStatus()
      if (!status.ok) return status
    }
    const committed = await commitSettledTree({ sourceOperation: options.explicitOperation, requireSourceCommit: options.requireSourceCommit })
    if (!committed.ok) return committed
    // Same dedup as settle(): the watcher echo of this explicit submit yields
    // the same revision and must not push it again. Missing here is what made
    // every explicit submit echo. An intentional rebuild is not an echo: it
    // re-pushes the same revision on purpose, so it never skips.
    if (!options.forceRebuild && committed.revision === lastSubmittedRevision) {
      return { ok: true, status: 'already-submitted', revision: committed.revision, dropped: committed.dropped }
    }
    const submitted = await pushRevision(committed.revision, { ...options, buildTree: committed.buildTree })
    if (submitted?.ok) lastSubmittedRevision = submitted.revision || committed.revision
    return { ...submitted, dropped: committed.dropped }
  }

  async function fetchHead(expected = null, fetchTarget = null) {
    const expectedSha = !fetchTarget ? normalizeSha(expected) : null
    if (expectedSha && await rev(fetchedRef) === expectedSha) return expectedSha
    try {
      await git(['fetch', '--no-tags', fetchTarget || remote, `+${sharedRef}:${fetchedRef}`])
    } catch (error) {
      const output = `${error.stdout || ''}\n${error.stderr || ''}\n${error.message || ''}`
      if (!output.includes(`couldn't find remote ref ${sharedRef}`)) throw error
      await git(['update-ref', '-d', fetchedRef])
      return null
    }
    const revision = await rev(fetchedRef)
    if (!revision) throw new Error(`${project}: shared head was not fetched`)
    if (expected && revision !== expected) log.info?.(`${project}: announced ${expected.slice(0, 7)}, fetched ${revision.slice(0, 7)}`)
    await onMirrorArrived({ project, revision })
    return revision
  }

  // The accepted revision is PARKED, not applied. `fetchHead` has already put it
  // at `refs/tlda/fetched/<project>`, which is app territory and reachable, and
  // that is the whole obligation: the person can see it, diff it, and merge it
  // with their own git whenever they choose to.
  //
  // What used to happen here instead: the person's dirty tree was committed
  // unasked, `checkout --force -B <branch>` moved and checked out their branch, a
  // synthetic bridge commit was written onto their HEAD, and fetched server
  // history was merged into their checkout — which left an unresolved merge in
  // it whenever the two diverged. Local is authoritative. Divergence is theirs to
  // resolve, and it does not stop the project working.

  /**
   * Advance the work branch to the accepted head, but ONLY where doing so
   * cannot lose anything.
   *
   * Everything above about parking still holds for every other case. What it
   * left behind is that a browser edit reaches the server, is fetched into this
   * very checkout, and then sits there. Measured on `apptester-sync3`:
   * `refs/tlda/fetched/<p>` contained the edit while the working branch and the
   * disk did not. Nothing was missing and no refspec was wrong — it was fetched
   * and unapplied.
   *
   * Four conditions, and each protects something specific:
   *
   *   on the work branch    a checkout parked elsewhere is somebody standing in
   *                         their own history; not ours to move.
   *   inputs incorporated   HEAD is an ancestor, or its exact full tree is
   *                         already on the accepted input history.
   *   no tracked changes    their edits are never committed unasked, which is
   *                         the exact damage the note above records.
   *   not already there     nothing to do.
   *
   * `merge --ff-only` is the primitive because **it refuses anything that is not
   * a fast-forward**, so git independently re-checks the conclusion reached
   * here. Equivalent sibling checkpoints use a commit with the accepted full
   * tree and both histories as parents, then the same guarded fast-forward.
   * No content merge or forced checkout is used. If a condition fails, the
   * revision stays parked exactly as it was.
   */
  // Resolve the closure-scoped 3-way merge base for adopting an incoming
  // closure-only build tree `inputs` (from accepted revision `fetched`) into
  // this checkout's full work branch `head`.
  //
  // CRITICAL INVARIANT: the returned `base` MUST be closure-scoped (never a
  // full-repo commit). When transitioning from a legacy full-repo revision or
  // legacy `shadow-mirror` seed to a closure-only revision (`R_legacy -> R_new`),
  // `legacyClosureBase` restricts the merge base strictly to
  // `paths(inputs) ∪ (paths(refRev) ∩ closurePathsAt(sourceForBase))` so every
  // non-closure file in `head` is absent from both `base` and `inputs` and is
  // never treated as deleted by `git merge-tree`.
  async function resolveClosureMergeBase(fetched, inputs, head, local) {
    const legacyClosureBase = async (sourceForBase, refRev) => {
      const [inputEntries, revEntries, baseClosurePaths] = await Promise.all([
        fileEntriesOf(inputs),
        fileEntriesOf(refRev),
        closurePathsAt(sourceForBase),
      ])
      const allowed = new Set(inputEntries.keys())
      for (const rel of revEntries.keys()) {
        if (baseClosurePaths.has(rel)) allowed.add(rel)
      }
      return buildSyntheticClosureBase(sourceForBase, allowed)
    }
    if (local) {
      let commonRev = null
      try {
        commonRev = (await git(['merge-base', local, fetched])).stdout.trim()
      } catch {
        /* local and fetched share no revision ancestry */
      }
      const localMsg = (await git(['log', '-1', '--format=%B', local])).stdout
      const localBuild = parseBuildTreeTrailer(localMsg)
      if (localBuild && await isClosureBuildTree(localBuild)) {
        try {
          const common = (await git(['merge-base', localBuild, inputs])).stdout.trim()
          // Saves sent while an earlier one is still building get build trees
          // that are siblings of its tree, so the trees' own ancestor can be
          // older than the last revision both sides hold. Merged from there,
          // edits both already hold are reported as a conflict.
          const held = commonRev && parseBuildTreeTrailer((await git(['log', '-1', '--format=%B', commonRev])).stdout)
          const newer = common && held && held !== common && await isClosureBuildTree(held) && await isAncestor(common, held)
          if (common) return { ok: true, base: newer ? held : common, isStrictAdvance: await isAncestor(local, fetched) }
        } catch {
          /* no common closure build-tree ancestor yet; fall through to revision ancestry */
        }
      }
      if (commonRev) {
        const commonMsg = (await git(['log', '-1', '--format=%B', commonRev])).stdout
        const commonBuild = parseBuildTreeTrailer(commonMsg)
        const strict = await isAncestor(local, fetched)
        if (commonBuild && await isClosureBuildTree(commonBuild)) {
          return { ok: true, base: commonBuild, isStrictAdvance: strict }
        }
        const sourceForBase = commonBuild && await commitExists(commonBuild) ? commonBuild : commonRev
        const base = await legacyClosureBase(sourceForBase, commonRev)
        return { ok: true, base, isStrictAdvance: strict }
      }
    }
    // No shared `localRef` ancestor (e.g. a peer checkout adopting its first
    // accepted revision): look along `fetched`'s revision ancestry for an
    // ancestor whose source commit (or legacy build tree) is an ancestor of
    // or tree-identical to `head`.
    const headTree = (await git(['rev-parse', `${head}^{tree}`])).stdout.trim()
    const history = (await git(['rev-list', '--max-count=200', fetched])).stdout.trim().split('\n').filter(Boolean)
    for (const revAnc of history) {
      const ancMsg = (await git(['log', '-1', '--format=%B', revAnc])).stdout
      const ancBuild = parseBuildTreeTrailer(ancMsg)
      const ancSource = parseSourceCommitTrailer(ancMsg)
      const candidateSource = ancSource || (ancBuild && !(await isClosureBuildTree(ancBuild)) ? ancBuild : (!ancBuild ? revAnc : null))
      if (!candidateSource || !(await commitExists(candidateSource))) continue
      const candidateTree = (await git(['rev-parse', `${candidateSource}^{tree}`])).stdout.trim()
      const sameAsHead = candidateSource === head || candidateTree === headTree
      if (!sameAsHead && !(await isAncestor(candidateSource, head))) continue
      if (ancBuild && await isClosureBuildTree(ancBuild)) {
        return { ok: true, base: ancBuild, isStrictAdvance: sameAsHead }
      }
      const base = await legacyClosureBase(candidateSource, revAnc)
      return { ok: true, base, isStrictAdvance: sameAsHead }
    }
    return { ok: false, status: 'unrelated-histories' }
  }

  function unrelatedHistories(fetched, head) {
    return {
      ok: false, status: 'unrelated-histories', head: fetched, revision: head,
      reason: `${project}: the accepted revision ${fetched.slice(0, 7)} shares no history with this checkout, so nothing saved here can be merged into it. Which lineage the project keeps is a decision, not a sync step: relink this checkout from the accepted revision, or republish from here deliberately.`,
    }
  }

  async function adoptClosureBuildTree(fetched, inputs, head, local, { fastForwardOnly = false } = {}) {
    const baseInfo = await resolveClosureMergeBase(fetched, inputs, head, local)
    if (!baseInfo.ok) return fastForwardOnly ? false : unrelatedHistories(fetched, head)
    if (fastForwardOnly) {
      if (!baseInfo.isStrictAdvance) return false
      // Only fast-forward when `head` has no local unmerged edits to closure
      // paths relative to the closure base; otherwise let `mergeAcceptedInputs`
      // perform the 3-way merge.
      const [headEntries, baseEntries, inputEntries] = await Promise.all([
        fileEntriesOf(head),
        fileEntriesOf(baseInfo.base),
        fileEntriesOf(inputs),
      ])
      const touched = new Set([...baseEntries.keys(), ...inputEntries.keys()])
      for (const file of touched) {
        const b = baseEntries.get(file)
        const h = headEntries.get(file)
        const i = inputEntries.get(file)
        if (b) {
          if (!h || h.mode !== b.mode || h.sha !== b.sha) return false
        } else if (h && (!i || h.mode !== i.mode || h.sha !== i.sha)) {
          return false
        }
      }
    }
    const merge = await combineWithAcceptedHead(head, inputs, { mergeBase: baseInfo.base })
    if (!merge.ok) {
      if (fastForwardOnly) return false
      if (merge.status === 'unrelated-histories') return unrelatedHistories(fetched, head)
      const files = merge.conflicted || []
      const shown = files.slice(0, 10).join(', ') + (files.length > 10 ? ', …' : '')
      return {
        ok: false, status: 'conflicted', conflicted: files, head: fetched, revision: head,
        reason: `${project}: your save conflicts with the accepted revision ${fetched.slice(0, 7)}: another editor (the in-app editor or another checkout) changed the same lines of ${shown || 'the same files'}, and both changes cannot be kept automatically. Nothing in this checkout was changed and nothing saved here since then has been built.`,
      }
    }
    const headTree = (await git(['rev-parse', `${head}^{tree}`])).stdout.trim()
    if (merge.tree === headTree) {
      await git(['update-ref', localRef, fetched])
      return fastForwardOnly ? true : { ok: true, status: 'merged', revision: fetched, commit: head }
    }
    const verb = fastForwardOnly ? 'Adopt' : 'Merge'
    const commit = (await git([
      'commit-tree', merge.tree, '-p', head,
      '-m', `${verb} the accepted revision ${fetched.slice(0, 7)} into this checkout`,
      '-m', `${ADOPTED_REVISION_TRAILER}: ${fetched}`,
    ])).stdout.trim()
    try {
      await git(['read-tree', '-u', '-m', 'HEAD', commit])
    } catch (error) {
      if (fastForwardOnly) return false
      const detail = String(error.stderr || error.message || '').trim().split('\n')[0]
      return {
        ok: false, status: 'conflicted', conflicted: [], head: fetched, revision: head,
        reason: `${project}: the accepted revision ${fetched.slice(0, 7)} merges cleanly but cannot be written into this checkout: ${detail}. Nothing was changed. Move that file aside, then save once more.`,
      }
    }
    await git(['update-ref', workBranchRef, commit, head])
    await git(['update-ref', localRef, fetched])
    log.info?.(`${project}: ${fastForwardOnly ? 'adopted' : 'merged'} the accepted revision ${fetched.slice(0, 7)} into the checkout as ${commit.slice(0, 7)}`)
    return fastForwardOnly ? true : { ok: true, status: 'merged', revision: fetched, commit }
  }

  async function fastForwardToAcceptedHead(fetched) {
    if (await currentBranchRef() !== workBranchRef) return false
    // NEVER ONTO OUR OWN PROJECTION. When this daemon's push is accepted, the
    // head that comes back is the FILTERED projection we just published —
    // `refs/tlda/project/<p>` — which contains only the document closure and is
    // "not a tree anyone can stand on". Fast-forwarding onto it would quietly
    // reparent the person's branch onto a filtered view of their own work and
    // drop everything the closure leaves out. Caught by
    // `git-project-sync.test.mjs`, which asserts this exact sequence still parks.
    //
    // The point of advancing is to take in work that arrived from SOMEWHERE
    // ELSE, which is never equal to what we just published.
    if (fetched === await rev(localRef)) return false
    const local = await rev(localRef)
    if (local && await isAncestor(fetched, local)) return false
    // A browser revision is a filtered source view, even when it arrived
    // from another writer. A person's checkout advances to its full build
    // inputs; fast-forwarding onto the view would delete unrelated inputs
    // and the watcher would publish that truncated tree on the next save.
    const fullInputs = !preserveAcceptedBuildTree
      ? parseBuildTreeTrailer((await git(['log', '-1', '--format=%B', fetched])).stdout)
      : null
    if (bookOwner && !fullInputs) return false
    const head = await rev('HEAD')
    if (!head) return false
    if (fullInputs && await isClosureBuildTree(fullInputs)) {
      try {
        await git(['diff', '--quiet', 'HEAD'])
      } catch {
        /* dirty working tree; never advance over uncommited edits */
        return false
      }
      return Boolean(await adoptClosureBuildTree(fetched, fullInputs, head, local, { fastForwardOnly: true }))
    }
    let target = fullInputs || fetched
    const sameInputs = fullInputs && (await git(['rev-parse', `${head}^{tree}`])).stdout.trim()
      === (await git(['rev-parse', `${target}^{tree}`])).stdout.trim()
    const direct = head === target || sameInputs || await isAncestor(head, target)
    // The checkout may stand on a sibling checkpoint with exactly the same
    // inputs as an ancestor of the incoming build. Preserve both histories
    // when adopting its descendant, rather than stranding later browser saves.
    const equivalentAncestor = !direct && fullInputs && await containsBuildInputs(target, head)
    // Successive room proposals can overlay the same older full-input base,
    // so their build commits may be siblings although their accepted source
    // revisions form one chain. A checkout still holding exactly the inputs
    // of its last mirrored source has no independent work to merge. Prove
    // that source is on the incoming accepted history before adopting its
    // continuation; equality of source closure trees alone is insufficient.
    let acceptedContinuation = false
    if (!direct && !equivalentAncestor && fullInputs && local && await isAncestor(local, fetched)) {
      const priorInputs = parseBuildTreeTrailer((await git(['log', '-1', '--format=%B', local])).stdout)
      acceptedContinuation = Boolean(priorInputs &&
        (await git(['rev-parse', `${head}^{tree}`])).stdout.trim() ===
        (await git(['rev-parse', `${priorInputs}^{tree}`])).stdout.trim())
    }
    if (!direct && !equivalentAncestor && !acceptedContinuation) return false
    // Staged AND unstaged, against HEAD. Untracked files are deliberately not
    // counted: they are not part of the project's history, and a fast-forward
    // does not touch them.
    try {
      await git(['diff', '--quiet', 'HEAD'])
    } catch {
      /* dirty working tree; never fast-forward over uncommitted edits */
      return false
    }
    if (equivalentAncestor || acceptedContinuation) {
      const tree = (await git(['rev-parse', `${target}^{tree}`])).stdout.trim()
      target = (await git(['commit-tree', tree, '-p', head, '-p', target,
        '-m', 'Adopt accepted inputs across equivalent checkpoints'])).stdout.trim()
    }
    // Two accepted source revisions may name the same full-input commit.
    // The checkout is already right in that case, but membership/ancestry
    // must still advance or its next edit is rejected against the new head.
    if (head !== target && !sameInputs) await git(['merge', '--ff-only', target])
    // The member ref follows the branch, as it does on every settle
    // (`commitSettledTree` moves both together). `members()` — the watcher's
    // gate and the recovery sweep's filter — reads `localRef`, so without this
    // a document the accepted head just brought in stays invisible to the
    // watcher until some later settle happens to advance it.
    await git(['update-ref', localRef, fetched])
    return true
  }

  async function isHeadCurrent(revision) {
    const normalized = normalizeSha(revision)
    if (!normalized) return false
    const refs = await readRefs([fetchedRef, localRef])
    return refs.get(fetchedRef) === normalized && refs.get(localRef) === normalized
  }

  async function headChanged(revision = null) {
    const normalized = normalizeSha(revision)
    if (normalized && await isHeadCurrent(normalized)) {
      return { ok: true, status: 'observed', revision: normalized }
    }
    const fetched = await fetchHead(revision)
    if (!fetched) return { ok: true, status: 'no-shared-head', revision: null }
    if (await fastForwardToAcceptedHead(fetched)) {
      return { ok: true, status: 'advanced', revision: fetched }
    }
    // A person-owned checkout keeps its own history: it is never reparented or
    // reset onto the accepted head. When both it and the accepted head have
    // moved, the accepted inputs are MERGED into it below, as a merge commit on
    // its branch, so its next settle descends from the head and its history
    // stays its own. The room's tree (preserveAcceptedBuildTree) overlays the
    // accepted build tree in its settle instead and needs none of this.
    if (!preserveAcceptedBuildTree) {
      const merged = await mergeAcceptedInputs(fetched)
      if (merged) return merged
    }
    return { ok: true, status: 'observed', revision: fetched }
  }

  /**
   * The accepted head moved and this checkout's history does not contain it,
   * so no fast-forward exists. Merge the accepted revision's BUILD INPUTS (the
   * full settled tree it names) into the work branch, on disk, so the next
   * settle descends from the accepted head.
   *
   * Measured on a real deck: the in-app editor's revisions were accepted and
   * nothing merged them into the author's worktree, so all 96 later proposals
   * from it were refused WrongHead and none of those edits built.
   * `fastForwardToAcceptedHead` handles only the case where the work branch is
   * strictly behind; this handles the one where both sides moved, which is what
   * two editors on one project produce.
   *
   * The merge is computed with `merge-tree`, so a conflict touches nothing: no
   * markers reach the disk, the result names the files, and the person's own
   * commit stays where it was. Only a clean tree is merged into; a dirty one is
   * settled first by the caller and this runs again from the WrongHead branch.
   *
   * Returns null when there is nothing this can do (not on the work branch, a
   * dirty tree, an accepted revision that names no reachable inputs), and the
   * caller reports `observed` as before.
   */
  async function mergeAcceptedInputs(fetched) {
    if (await currentBranchRef() !== workBranchRef) return null
    const head = await rev('HEAD')
    if (!head) return null
    try {
      await git(['diff', '--quiet', 'HEAD'])
    } catch {
      return null
    }
    const inputs = parseBuildTreeTrailer((await git(['log', '-1', '--format=%B', fetched])).stdout)
    if (!inputs) return null
    try {
      await git(['cat-file', '-e', `${inputs}^{commit}`])
    } catch {
      /* build tree commit not present locally */
      return null
    }
    if (await isClosureBuildTree(inputs)) {
      const local = await rev(localRef)
      if (local && (fetched === local || await isAncestor(fetched, local))) return null
      return adoptClosureBuildTree(fetched, inputs, head, local, { fastForwardOnly: false })
    }
    if (await isAncestor(inputs, head)) return null
    // Inputs can arrive under a new checkpoint commit whose tree, or an
    // ancestor's, the checkout already holds (another accepted revision of
    // unchanged inputs). Merged against git's merge base, the older base those
    // checkpoints sit on, the person's later edits are set against edits they
    // already hold and reported as a conflict. The newest checkpoint they hold
    // is the base: the merge is then about what is new. When that is the
    // inputs themselves there is nothing to merge.
    const held = await heldCheckpoint(head, inputs)
    if (held === inputs) return null
    const merge = await combineWithAcceptedHead(inputs, head, held ? { mergeBase: held } : {})
    if (!merge.ok) {
      if (merge.status === 'unrelated-histories') return unrelatedHistories(fetched, head)
      const files = merge.conflicted || []
      const shown = files.slice(0, 10).join(', ') + (files.length > 10 ? ', …' : '')
      return {
        ok: false, status: 'conflicted', conflicted: files, head: fetched, revision: head,
        reason: `${project}: your save conflicts with the accepted revision ${fetched.slice(0, 7)}: another editor (the in-app editor or another checkout) changed the same lines of ${shown || 'the same files'}, and both changes cannot be kept automatically. Nothing in this checkout was changed and nothing saved here since then has been built. Resolve it, then save once more:\n\n    git -C ${sourceDir} merge ${inputs}\n`,
      }
    }
    const commit = (await git(['commit-tree', merge.tree, '-p', head, '-p', inputs,
      '-m', `Merge the accepted revision ${fetched.slice(0, 7)} into this checkout`])).stdout.trim()
    // The index matches HEAD after a settle (commitSettledTree resets it), and
    // the tree is clean, so a two-tree read updates exactly the files the merge
    // changed. It refuses, before writing anything, if an untracked file is in
    // the way; that refusal is reported as the conflict it is.
    try {
      await git(['read-tree', '-u', '-m', 'HEAD', commit])
    } catch (error) {
      const detail = String(error.stderr || error.message || '').trim().split('\n')[0]
      return {
        ok: false, status: 'conflicted', conflicted: [], head: fetched, revision: head,
        reason: `${project}: the accepted revision ${fetched.slice(0, 7)} merges cleanly but cannot be written into this checkout: ${detail}. Nothing was changed. Move that file aside, then save once more.`,
      }
    }
    await git(['update-ref', workBranchRef, commit, head])
    await git(['update-ref', localRef, fetched])
    log.info?.(`${project}: merged the accepted revision ${fetched.slice(0, 7)} into the checkout as ${commit.slice(0, 7)}`)
    return { ok: true, status: 'merged', revision: fetched, commit }
  }

  function serialized(fn) {
    const run = () => { operationUnderWay = {}; return fn() }
    chain = chain.then(run, run)
    return chain
  }

  // The tree a build of `revision` reads: the build tree its trailer names, or
  // its own tree when it names none.
  async function effectiveBuildTree(revision) {
    try {
      const named = parseBuildTreeTrailer((await git(['log', '-1', '--format=%B', revision])).stdout)
      return (await git(['rev-parse', `${named || revision}^{tree}`])).stdout.trim()
    } catch { return `unreadable:${revision}` }
  }

  // Whether a retained commit is one a settle made and, by its own rule, did
  // not push: its 'equal-tree' outcome. That needs the accepted head's closure
  // tree and build tree, and no different proposal superseded: an undo
  // restores the accepted bytes too, but must reach the queue, or the queue
  // keeps only the edit it undid. Such a commit is not outstanding; re-sending
  // it proposed the accepted content again ahead of the next edit.
  //
  // The proposal a revision superseded is among its parents: filteredProjectCommit
  // puts the previous proposal first, beside the branch commit, the build tree
  // and the accepted inputs. Every parent that is a revision commit is checked,
  // which can include an accepted one; one whose tree differs makes the commit
  // outstanding, which is how recovery treated every such commit before.
  async function settledWithoutProposing(local, fetched) {
    const [localTree, fetchedTree] = (await git(['rev-parse', `${local}^{tree}`, `${fetched}^{tree}`])).stdout.trim().split('\n')
    if (localTree !== fetchedTree) return false
    const parents = (await git(['log', '-1', '--format=%P', local])).stdout.trim().split(/\s+/).filter(Boolean)
    if (parents.length) {
      const superseded = (await git(['log', '--no-walk=unsorted', '--format=%T %s', ...parents])).stdout.split('\n')
        .map(line => line.match(/^([0-9a-f]+) (.*)$/)).filter(match => match && match[2] === REVISION_COMMIT_SUBJECT)
      if (superseded.some(([, tree]) => tree !== localTree)) return false
    }
    return await effectiveBuildTree(local) === await effectiveBuildTree(fetched)
  }

  async function recover({ explicitOperation = 'unknown', knownServerHead = null } = {}) {
    await adoptWorkBranch()
    const conflicts = await unresolved()
    if (conflicts.length) return { ok: false, status: 'conflicted', conflicted: conflicts }
    // Ask for the accepted head before comparing with it. The fetched ref is
    // only as new as the last head this daemon heard of, so a proposal the
    // server accepted after that read as outstanding and was proposed again on
    // every restart, and the startup settle after this one pushed it again
    // too: each re-proposal of an accepted head queued a rebuild of an idle
    // project, whose failures reached people who had not touched it.
    // When the server just announced this project's head on reconnect and
    // fetchedRef already equals that exact SHA, no fetch is needed.
    const expectedHead = normalizeSha(knownServerHead)
    const refs = await readRefs([fetchedRef, localRef])
    let fetched = refs.get(fetchedRef) || null
    const local = refs.get(localRef) || null
    let fetchedChanged = false
    if (!expectedHead || fetched !== expectedHead) {
      const nextFetched = await fetchHead(expectedHead)
      fetchedChanged = nextFetched !== fetched
      fetched = nextFetched
    }
    if (local && (!fetched || (local !== fetched && !(await isAncestor(local, fetched))))) {
      if (fetched && await settledWithoutProposing(local, fetched)) return { ok: true, status: 'current', revision: local, fetchedChanged }
      // An unpublished proposal is sent again as the operation that made it,
      // when its commit records one. A caller that names an operation keeps
      // it; a commit that records none still goes as the caller's, which the
      // server refuses when that is unknown.
      const operation = SOURCE_OPERATIONS.has(explicitOperation)
        ? explicitOperation
        : recordedSourceOperation((await git(['log', '-1', '--format=%B', local])).stdout) || explicitOperation
      // With no operation to send it as, the server refuses it by design, so it
      // is not sent: the settle that follows carries the checkout's content as
      // the edit it is. Re-sending it cost a certain refusal per restart.
      if (!SOURCE_OPERATIONS.has(operation)) return { ok: true, status: 'unclassified', revision: local, fetchedChanged }
      return pushRevision(local, { explicitOperation: operation })
    }
    // Not `applied || fetched || local`. Every write to refs/tlda/applied/<binding>
    // was inside the accept path, so it never advances again — reporting it as the
    // current revision would report a fossil. Existing values are left alone on
    // disk: stopped writing, did not remove.
    return { ok: true, status: 'current', revision: local || fetched, fetchedChanged }
  }

  // Nothing for a settle to find: the checkout stands on its work branch with
  // no tracked edit and no untracked file a document root names, and its HEAD
  // is the tree its last proposal was built from. Read from git each time, so
  // there is no record of "settled" to go stale. A room overlays the accepted
  // build tree instead, so its HEAD never matches and it always settles.
  async function settledAtLastProposal() {
    const state = await syncState({ forStartup: true })
    return state.onWorkBranch && !state.unproposed
  }

  async function startupSettleCheck({ captureFiles = null } = {}) {
    const state = await syncState({ forStartup: true, precomputedCaptureFiles: captureFiles })
    if (!state.onWorkBranch) return { status: 'not-on-work-branch', state }
    return { status: state.unproposed ? 'needs-settle' : 'settled', state }
  }

  // A Git index lock blocking this checkout, as the person needs it, read at
  // this moment: where it is, since when, and whether any process holds it open
  // (lsof). Each claim is made only from a check that ran, and says when it
  // ran; the removal command is offered only when that check found no holder.
  async function indexLockEvidence(lockPath) {
    let stat
    try { stat = await fs.promises.stat(lockPath) } catch { return null }
    const checkedAt = new Date()
    let holders = null
    let checkError = null
    try {
      const { stdout } = await execFileImpl('lsof', ['-F', 'pc', '--', lockPath], { timeout: 5000 })
      holders = []
      let current = null
      for (const line of String(stdout || '').split('\n')) {
        if (line.startsWith('p')) { current = { pid: Number(line.slice(1)), command: null }; holders.push(current) }
        else if (line.startsWith('c') && current) current.command = line.slice(1)
      }
    } catch (error) {
      // lsof exits 1 with nothing printed when no process has the file open.
      if (error?.code === 1 && !String(error.stdout || '').trim()) holders = []
      else checkError = String(error?.message || error).split('\n')[0]
    }
    const since = new Date(stat.mtimeMs)
    const ageMinutes = Math.max(0, Math.round((checkedAt.getTime() - stat.mtimeMs) / 60_000))
    const age = ageMinutes < 120 ? `${ageMinutes} min` : ageMinutes < 2880 ? `${Math.round(ageMinutes / 60)} h` : `${Math.round(ageMinutes / 1440)} days`
    const head = `Git's index lock ${lockPath} has existed since ${since.toISOString()} (${age}), so no save from this checkout can be committed`
    const detail = holders?.length === 0
      ? `${head}. At ${checkedAt.toISOString()} no process held it open, so it is probably left by a git that stopped. If no git is running in ${sourceDir}: rm ${lockPath}`
      : holders?.length
        ? `${head}. At ${checkedAt.toISOString()} it was held open by ${holders.map(h => `${h.command || 'a process'} (pid ${h.pid})`).join(', ')}; saves go through once that finishes.`
        : `${head}. Whether a process holds it could not be checked at ${checkedAt.toISOString()}: ${checkError}`
    return { path: lockPath, since: since.toISOString(), checkedAt: checkedAt.toISOString(), holders, detail, reason: `${project}: ${detail}` }
  }

  // What a reader needs to say whether this checkout holds content its project
  // lacks, read from git now: the branch it stands on, whether it holds
  // anything no proposal carries, and its last proposal, which the server
  // checks against its own accepted head. The index page asks this of every
  // binding on a machine at once, so it stops at the first reason and spends
  // as few git processes as it can: one status answers both the branch and
  // the tracked edits (measured on the Mini, 2026-11-11, at about 170 ms a
  // process under load). No index refresh: a reader must not take the index
  // lock from the person's own git command or a settle.
  async function syncState({ forStartup = false, precomputedCaptureFiles = null } = {}) {
    const status = (await git(['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=no'])).stdout.split('\0').filter(Boolean)
    const branch = status.find(line => line.startsWith('# branch.head '))?.slice('# branch.head '.length)
    const head = branch && branch !== '(detached)' ? `refs/heads/${branch}` : null
    // A checkout that has never proposed has no ref, which for-each-ref
    // answers with nothing rather than an error.
    const refs = (await git(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(contents)%00', localRef, fetchedRef])).stdout
    const records = refs.split('\0\n').map(record => record.split('\0'))
    const [, lastProposal = null, message] = records.find(([ref]) => ref === localRef) || []
    const [, fetched, fetchedMessage] = records.find(([ref]) => ref === fetchedRef) || []
    if (head !== workBranchRef) return { onWorkBranch: false, head, workBranch: workBranchRef, reason: notOnWorkBranchReason(head), lastProposal }
    // Unproposed, and why when the checkout can say: a Git index lock stops
    // every settle before it commits, and the person can clear it.
    const unproposed = async () => {
      const lockPath = path.resolve(sourceDir, `${(await git(['rev-parse', '--git-path', 'index'])).stdout.trim()}.lock`)
      const indexLock = await indexLockEvidence(lockPath)
      return { onWorkBranch: true, unproposed: true, lastProposal, ...(indexLock ? { indexLock } : {}) }
    }
    if (status.some(line => !line.startsWith('# '))) return unproposed()
    if (!lastProposal) return unproposed()
    const sourceCommit = parseSourceCommitTrailer(message)
    const buildTree = parseBuildTreeTrailer(message)
    if (!sourceCommit && !buildTree) return unproposed()
    let aligned = false
    let disk
    let headTree = null
    let srcTree = null
    if (normalizeSha(sourceCommit)) {
      try {
        [headTree, srcTree] = (await git(['rev-parse', '--verify', 'HEAD^{tree}', `${sourceCommit}^{tree}`])).stdout.trim().split('\n')
      } catch {
        headTree = null
        srcTree = null
      }
    }
    if (headTree && srcTree) {
      aligned = headTree === srcTree
      // A settle reuses its parent when only files outside the project
      // changed. Its source trailer then trails HEAD indefinitely. Startup
      // must still settle a changed checkout. For readers, check both the
      // previous inputs and newly reachable dependencies on disk.
      if (!aligned && !forStartup && configuredRoots.length
          && configuredRoots.every(root => /\.(?:tex|md|markdown|qmd)$/i.test(root))
          && sameDocumentRoots(configuredRoots, parseDocumentRootsTrailer(message))
          && await isClosureBuildTree(buildTree) && await headMatchesClosureBuildTree(headTree, buildTree)) {
        disk = await diskSourceMembers()
        const projectFiles = await fileEntriesOf(lastProposal)
        const watched = new Set([...disk.watchFiles, ...disk.captureFiles, '.closure', ...QUARTO_NAMES, ...BOOK_NAMES])
        const { includes } = readClosureConfig(sourceDir)
        const changes = (await git(['diff', '--no-renames', '--name-only', '-z', srcTree, headTree])).stdout.split('\0').filter(Boolean)
        aligned = !changes.some(file => projectFiles.has(file) || watched.has(file)
          || includes.some(member => file === member || file.startsWith(`${member}/`)))
      }
    } else {
      const headMsg = (await git(['log', '-1', '--format=%B', 'HEAD'])).stdout
      if (parseAdoptedRevisionTrailer(headMsg) === lastProposal) {
        aligned = true
      } else if (buildTree && await commitExists(buildTree)) {
        if (await isClosureBuildTree(buildTree)) {
          aligned = await headMatchesClosureBuildTree('HEAD', buildTree)
        } else {
          const [currentHeadTree, builtTree] = (await git(['rev-parse', 'HEAD^{tree}', `${buildTree}^{tree}`])).stdout.trim().split('\n')
          aligned = currentHeadTree === builtTree
        }
      }
    }
    if (!aligned) return unproposed()
    const captured = Array.isArray(precomputedCaptureFiles)
      ? precomputedCaptureFiles
      : (disk || await diskSourceMembers()).captureFiles
    if (captured.length && (await git(['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', ...captured])).stdout) return unproposed()
    // An equal-tree edit was never sent. Ask the server about the fetched
    // revision it matches, subject to the same undo guard as recovery.
    if (!forStartup && fetched && fetched !== lastProposal && recordedSourceOperation(message) === 'edit'
        && sameDocumentRoots(parseDocumentRootsTrailer(message), parseDocumentRootsTrailer(fetchedMessage))
        && await settledWithoutProposing(lastProposal, fetched)) {
      return { onWorkBranch: true, unproposed: false, lastProposal: fetched }
    }
    return { onWorkBranch: true, unproposed: false, lastProposal }
  }

  /**
   * Put this checkout on its work branch, so the daemon commits under the author.
   *
   * Called at link. Nothing else moved a checkout onto the branch, which is why
   * every checkout on this machine was standing somewhere the daemon never wrote.
   *
   * Three cases, and the middle one is the migration:
   *
   *   no branch yet          `checkout -b` — creates it at HEAD. The working
   *                          tree is not touched at all, so this cannot lose an
   *                          edit, staged or not.
   *   branch IS the chain    the old rename: the branch is the filtered
   *                          projection, which is not a tree anyone can stand on.
   *                          `-B` resets it to HEAD. Safe only because
   *                          adoptWorkBranch has just carried that history onto
   *                          `revisionRef`, so nothing becomes unreachable — the
   *                          equality below is what proves it is that history.
   *   branch is real work    an ordinary `checkout`. If git refuses, the person
   *                          has something here we must not overwrite, so the
   *                          refusal is reported verbatim rather than forced.
   */
  async function standOnWorkBranch() {
    const adopted = await adoptWorkBranch()
    if (!adopted?.ok) return { ok: false, status: adopted?.reason || 'adoption-failed', branch: workBranchRef }
    const head = await currentBranchRef()
    // ALREADY ON IT MEANS DONE. The `refilter` option that used to rewrite this branch to
    // the project's closure is gone with its only caller: a branch is the repository's
    // history and a closure is a tlda revision, and this function's job is standing the
    // checkout on its branch rather than deciding what that branch contains.
    if (head === workBranchRef) return { ok: true, status: 'already-on-it', branch: workBranchRef }
    const branchTip = await rev(workBranchRef)
    try {
      if (bookOwner) {
        // Never create, reset or reparent course main during a link.
        await git(['switch', '--no-guess', shortBranch])
      } else if (!branchTip) {
        // A tree with NO COMMITS AT ALL is a fresh checkout of this project, and
        // a fresh checkout of a project starts at the project's head -- that is
        // what cloning it would give you. Creating the branch at nothing instead
        // produces an empty tree, and settle then refuses it as `empty-checkout`.
        //
        // This is the source editor's case: its tree is created empty and it is
        // another daemon like any other, so it gets the project the same way a
        // person's clone would. Narrowed to the no-commits case on purpose -- a
        // person's checkout that already has history keeps starting the branch
        // from their own HEAD, which is what they would expect.
        const hasCommits = await rev('HEAD')
        // No flag, and no caller opting in. A checkout with no commits is a
        // fresh checkout of this project, and a fresh checkout of a project
        // starts at the project's head -- that is simply what checking a
        // project out means, for the editor and for a person alike.
        //
        // It does not change linking a NEW directory as a new project: there is
        // no project head yet, so this resolves to null and the branch is
        // unborn exactly as before.
        //
        // ASK FOR THE HEAD BEFORE READING IT. `fetchedRef` is a local ref that
        // only exists once something has fetched, and on a brand-new source room
        // nothing has yet -- `ensureRepo` does `git init` and stops. So this read
        // returned null for exactly the case the paragraph above is about, the
        // branch was born empty, and the room's first commit was a ROOT commit
        // unrelated to the project. Every later proposal was then rejected
        // `WrongHead`, and `combineWithAcceptedHead` could not rescue it either:
        // `merge-tree` on unrelated histories exits 128, which `pushRevision`
        // rethrows, so the settle died after the caller had already been told
        // `202 queued`. Measured on deployed d5912427d.
        //
        // Fetching here costs one call on the no-commits path only, and it is
        // the same call `settle` makes anyway. It cannot invent a head: for a
        // genuinely new project the shared ref does not exist, `fetchHead`
        // answers null, and the branch is unborn exactly as before.
        if (!hasCommits) { try { await fetchHead() } catch { /* no shared head yet: the branch is unborn, as before */ } }
        const projectHead = hasCommits ? null : (await rev(fetchedRef)) || (await rev(revisionRef))
        if (hasCommits) {
          // Linking is where the repository branch becomes this project: keep
          // the declared document roots and their dependencies once, then stand
          // on that already-filtered branch. Capture tracked edits made before
          // link first; they are part of the source being linked. Saves advance
          // the resulting branch directly.
          // LINKING DOES NOT REWRITE THE BRANCH, on this path either.
          //
          // This filtered the checkout's tracked tree down to the project's closure and pointed the
          // work branch at that filtered commit — the second of two rewrite paths, and the one an
          // ordinary link from `main` takes. A branch rewritten to one root's closure cannot merge
          // with another branch of the same repository, which is what a branch per item is for.
          //
          // The settle still commits the tracked tree and still files the closure as the revision at
          // `refs/tlda/project/<project>`, so nothing about what is versioned or what triggers a
          // build changes. What changes is that the person's branch keeps their files.
          const linkedSource = await settledCommit()
          await git(['update-ref', workBranchRef, linkedSource.commit])
          // Point HEAD at the project branch without rewriting the working directory. The branch
          // carries the whole tracked tree, so nothing of theirs becomes untracked by linking.
          await git(['symbolic-ref', 'HEAD', workBranchRef])
          await git(['reset', '-q', '--mixed'])
        }
        else if (projectHead) {
          // A checkout with no commits may still carry history: branches it
          // fetched (a collaborator's Overleaf remote, an origin). Starting
          // the project branch from a server head that shares none of it puts
          // tlda/<project> on an unrelated root, and nothing later can join
          // them by itself (effect-variance, 2026-11-26). Refused, with what
          // was found; joining two histories is a merge someone decides.
          const unrelated = await branchesSharingNoHistoryWith(projectHead)
          if (unrelated) {
            return {
              ok: false,
              status: 'unrelated-root',
              branch: workBranchRef,
              head,
              reason: `${project}: its history on the server (${projectHead.slice(0, 7)}) shares no commit with this repository's branches (${unrelated.slice(0, 5).join(', ')}${unrelated.length > 5 ? ', …' : ''}). Linking here would start ${shortBranch} on an unrelated root, so nothing was created. Joining the two histories is a merge to decide, not a link step.`,
            }
          }
          await git(['checkout', '-b', shortBranch, projectHead])
        }
        else await git(['checkout', '-b', shortBranch])
      }
      else if (branchTip === await rev(revisionRef)) await git(['checkout', '-B', shortBranch])
      else await git(['checkout', shortBranch])
    } catch (error) {
      return {
        ok: false,
        status: 'checkout-refused',
        branch: workBranchRef,
        head,
        reason: `${project} could not be moved onto ${shortBranch}: ${(error.stderr || error.message || '').trim()}`,
      }
    }
    return { ok: true, status: 'moved', branch: workBranchRef, from: head }
  }

  // The repository's own branches and remote-tracking branches (not the tlda
  // remote's, which are this project's) when none of them shares a commit
  // with `head`; null when one does, or when there are none at all (a truly
  // empty checkout, which starts from the project's head as before).
  async function branchesSharingNoHistoryWith(head) {
    const refs = (await git(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])).stdout
      .split('\n').filter(Boolean)
      .filter(ref => !ref.startsWith('refs/remotes/tlda/') && !ref.endsWith('/HEAD'))
    if (!refs.length) return null
    for (const ref of refs) {
      try {
        await git(['merge-base', head, ref])
        return null
      } catch (error) {
        if (error?.code !== 1) throw error
      }
    }
    return refs.map(ref => ref.replace(/^refs\/(heads|remotes)\//, ''))
  }

  // RELINE: the work branch moves to a chosen commit -- a rebuild on the
  // collaborator's history, say -- the working tree follows, and the move is
  // settled at once. This is the way out when a project's history is in a mess.
  //
  // No server authority is needed: a revision's first parent is the previous
  // revision, so the next one descends from the accepted head whatever the
  // branch did, and every earlier revision (with the branch line it carried as
  // its second parent) stays where it was. The old tip is that second parent of
  // the revision before this one; nothing is copied to keep it.
  //
  // A dry run says what leaves and what arrives. Applying refuses, and moves
  // nothing, while the checkout holds edits no settle has taken or files on
  // disk that the commit would overwrite; it names them.
  async function reline({ onto, apply = false } = {}) {
    const branchStatus = await workBranchStatus()
    if (!branchStatus.ok) return branchStatus
    const target = onto ? await rev(onto) : null
    if (!target) return { ok: false, status: 'unknown-commit', onto: onto || null, reason: `${project}: ${onto ? `${onto} names no commit in this checkout` : 'reline needs --onto <commit>'}; nothing moved` }
    const from = await rev(workBranchRef)
    if (target === from) return { ok: true, status: 'unchanged', branch: shortBranch, from, onto: target }
    const count = async range => Number((await git(['rev-list', '--count', range])).stdout.trim())
    const leaving = await count(`${target}..${from}`)
    const arriving = await count(`${from}..${target}`)
    const pending = (await git(['status', '--porcelain', '-z', '--untracked-files=no'])).stdout.split('\0').filter(Boolean).map(line => line.slice(3))
    const targetPaths = new Set((await git(['ls-tree', '-r', '-z', '--name-only', target])).stdout.split('\0').filter(Boolean))
    const onDisk = (await git(['ls-files', '--others', '-z'])).stdout.split('\0').filter(Boolean)
    const collisions = onDisk.filter(file => targetPaths.has(file))
    const plan = { branch: shortBranch, from, onto: target, leaving, arriving, pending, collisions }
    if (bookOwner && leaving) return { ok: false, status: 'non-fast-forward', ...plan,
      reason: `${project}: reline would remove ${leaving} commit(s) from course main at ${from}. Only a fast-forward is allowed.` }
    if (!apply) return { ok: true, status: 'dry-run', ...plan }
    const listed = files => `${files.slice(0, 20).join(', ')}${files.length > 20 ? `, and ${files.length - 20} more` : ''}`
    if (pending.length) return { ok: false, status: 'unsettled-edits', ...plan, reason: `${project}: ${pending.length} tracked file(s) hold edits no settle has taken (${listed(pending)}); nothing moved` }
    if (collisions.length) return { ok: false, status: 'untracked-collisions', ...plan, reason: `${project}: ${collisions.length} file(s) on disk that ${target.slice(0, 12)} tracks would be overwritten (${listed(collisions)}); nothing moved` }
    // Two-tree read-tree: index and working tree go from the old tip's tree to
    // the new one, as a checkout would, without leaving the branch.
    await git(['read-tree', '-m', '-u', from, target])
    await git(['update-ref', '-m', `tlda reline from ${from}`, workBranchRef, target, from])
    log.info?.(`${project}: relined ${shortBranch} from ${from.slice(0, 12)} onto ${target.slice(0, 12)} (${leaving} commit(s) left the branch, ${arriving} arrived)`)
    const settled = await settle({ explicitOperation: 'reline' })
    return { ...settled, ok: settled?.ok !== false, status: settled?.ok === false ? settled.status : 'relined', settle: settled?.status || null, revision: settled?.revision || null, ...plan }
  }

  async function members() {
    await adoptWorkBranch()
    const refs = await readRefs([localRef, appliedRef, fetchedRef])
    const revision = refs.get(localRef) || refs.get(appliedRef) || refs.get(fetchedRef)
    if (!revision) return []
    return (await git(['ls-tree', '-r', '--name-only', revision])).stdout.split('\n').filter(Boolean)
  }

  const reportedMemberWarnings = new Set()
  async function diskSourceMembers() {
    // Reuse the membership walk, not a second file registry. It runs in a
    // worker (daemon/disk-source-members.mjs): synchronous on this thread, a
    // walk over a large tree froze the daemon for minutes.
    const tracked = !configuredRoots.length && fs.existsSync(path.join(sourceDir, 'checks'))
      ? (await git(['ls-files', '--cached', '-z'])).stdout.split('\0').filter(Boolean)
      : []
    const result = await walkDiskSourceMembersImpl({ sourceDir, configuredRoots, tracked, ownsBookPaths: await ownsBookPaths() })
    // Each distinct warning once: this walk reruns on every settle and watch refresh.
    for (const warning of result.warnings || []) {
      if (reportedMemberWarnings.has(warning)) continue
      reportedMemberWarnings.add(warning)
      log.warn?.(`${project}: ${warning}`)
    }
    return result
  }

  async function watchedMembersWithCapture() {
    const [revisionMembers, disk] = await Promise.all([members(), diskSourceMembers()])
    return {
      watchFiles: [...new Set([...revisionMembers, ...disk.watchFiles])],
      captureFiles: disk.captureFiles,
    }
  }

  async function watchedMembers() {
    return (await watchedMembersWithCapture()).watchFiles
  }

  async function discoverSourceMembers(changed) {
    const candidates = (await diskSourceMembers()).captureFiles.filter(file => isLeanReadingFile(file)
      && changed.some(raw => {
        const rel = String(raw).replace(/\\/g, '/')
        return file === rel || (rel === 'checks' || rel.startsWith('checks/')) && file.startsWith(`${rel}/`)
      }))
    if (!candidates.length) return []
    // The same ordinary Git ignore boundary used by settled capture. A new
    // backward reference is discoverable without admitting ignored scratch work.
    return (await git(['--literal-pathspecs', 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...candidates])).stdout.split('\0').filter(Boolean)
  }

  /**
   * Tracked project members with uncommitted changes, for the missed-watch
   * recovery sweep. Read-only: it never settles, commits, or pushes.
   *
   * Steady-state cost is one `git status` that reports clean. Everything past
   * that runs only when the tree is dirty, and every gate matches a settle
   * precondition, so a path this returns is one `settle()` would act on rather
   * than refuse: wrong branch, merge in progress, and unmerged entries all
   * answer [] here instead of feeding a settle that refuses every sweep.
   * New files count only when the roots' current dependency walk reaches them.
   */
  async function dirtyTrackedMembers() {
    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'])
    const records = status.stdout.split('\0').filter(Boolean)
    if (!records.length) return []
    if (await currentBranchRef() !== workBranchRef) return []
    if (await rev('MERGE_HEAD')) return []
    const changed = []
    const untracked = new Set()
    for (let i = 0; i < records.length; i++) {
      const entry = records[i]
      const xy = entry.slice(0, 2)
      const file = entry.slice(3)
      // `-z` reverses rename order to `R  new\0old\0`: skip the source record.
      if ((xy[0] === 'R' || xy[0] === 'C') && i + 1 < records.length) i++
      if (xy.includes('U')) return []
      if (xy === '??') untracked.add(file)
      else changed.push(file)
    }
    const additions = untracked.size ? (await diskSourceMembers()).captureFiles.filter(file => untracked.has(file)) : []
    if (!changed.length) return additions
    const tracked = new Set(await members())
    return [...new Set([...changed.filter(file => tracked.has(file)), ...additions])]
  }

  return {
    // appliedRef is not exported. Nothing writes it any more, so publishing the
    // name invites a reader that would be reading a fossil. The refs themselves
    // stay on disk in people's checkouts, untouched.
    // `localRef` no longer moves — it is the revision chain and keeps its own
    // name for the life of the runtime, which is the whole point of the split
    // above. The getter stays because callers destructure it and a plain object
    // reads the same; `workBranchRef` joins it so a caller can name the person's
    // branch without rebuilding the string.
    get refs() { return { localRef, revisionRef, workBranchRef, sharedRef, fetchedRef } },
    // The checkout's one serialization, for git work the sync does not do itself:
    // a remote poll's fetch, pull and merge run between settles, never beside one.
    withCheckout: operation => serialized(operation),
    editClusterSettled: options => {
      const queuedAt = performance.now()
      return serialized(() => settle(options, queuedAt))
    },
    workBranchStatus,
    standOnWorkBranch: options => serialized(() => standOnWorkBranch(options)),
    submitCurrent: options => serialized(() => submitCurrent(options)),
    // Timed for the browser-save path: how long the save waited behind this
    // checkout's other git work, then where its own time went. Log only.
    submitRoomFiles: options => {
      const queuedAt = Date.now()
      return serialized(async () => {
        const startedAt = Date.now()
        roomSubmitPhases = { startedAt, marks: [] }
        try { return await submitRoomFiles(options) } finally {
          const marks = roomSubmitPhases.marks.map(([name, at]) => `${name} ${at - startedAt}ms`).join(', ')
          roomSubmitPhases = null
          log.info?.(`[room-submit] ${project}: waited ${startedAt - queuedAt}ms behind this checkout's git work, then ${Date.now() - startedAt}ms (${marks || 'no marks'})`)
        }
      })
    },
    isHeadCurrent: revision => serialized(() => isHeadCurrent(revision)),
    headChanged: revision => serialized(() => headChanged(revision)),
    reline: options => serialized(() => reline(options)),
    recover: options => serialized(() => recover(options)),
    settledAtLastProposal: () => serialized(settledAtLastProposal),
    startupSettleCheck: options => serialized(() => startupSettleCheck(options)),
    syncState: () => serialized(syncState),
    members: () => serialized(members),
    watchedMembers: () => serialized(watchedMembers),
    watchedMembersWithCapture: () => serialized(watchedMembersWithCapture),
    discoverSourceMembers: changed => serialized(() => discoverSourceMembers(changed)),
    dirtyTrackedMembers: () => serialized(dirtyTrackedMembers),
    setDocumentRoots,
    setDeclaredOnlyRoots,
    fetchHead,
    pushRevision,
    projectRevision: (revision, options) => serialized(() => filteredProjectCommit(revision, options)),
  }
}
