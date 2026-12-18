import { overleafCheckout } from '../shared/overleaf-checkout.mjs'
import { createGitRemotes } from '../shared/git-remotes.mjs'
import { pushApprovalReference, remotePushEnv } from '../shared/overleaf-approval.mjs'

const stamp = () => new Date().toISOString()
const short = revision => revision.slice(0, 12)

function approvalFor(value) {
  const approval = pushApprovalReference(value)
  if (!approval) throw new Error('Overleaf requires the chat approving this push or idle export. A manual push needs --approval chat#<id>.')
  return approval
}

function seconds(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Idle time must be a positive whole number of seconds.')
  return value
}

// Only an explicitly enabled binding has a timer. Both paths send an existing
// work-branch commit through createGitRemotes.push. Neither prepares a tree.
export function createOverleafExport({ item, workBranch, run, current, saveIdle, withOperation, log }) {
  const { project, sourceDir } = item
  const remotes = createGitRemotes({ sourceDir, run })
  let timer, waiting, last = null
  let busy = false, edit = 0
  const status = () => ({ project, idle: item.overleafIdle ? (waiting ? 'on' : 'paused') : 'off',
    ...(item.overleafIdle && { idleSeconds: item.overleafIdle.seconds, branch: item.overleafIdle.branch }),
    busy: Boolean(busy), last })

  function record(state, detail) {
    last = { at: stamp(), state, detail }
    log[state === 'stopped' ? 'warn' : 'info']?.(`${project} Overleaf ${last.at} ${state} ${detail}`)
  }

  const { tip, destination, checkout, clean, preflight, checkBinding } = overleafCheckout({
    item, workBranch, run, current, edits: () => edit,
  })

  async function publish(name, expected, mode) {
    const approval = approvalFor(expected.approval)
    const generation = edit
    const plan = await preflight(name, expected)
    const { branch, revision, remoteCommit } = plan
    const detail = `${mode} ${approval} ${name}/${branch} ${short(remoteCommit)} → ${short(revision)}`
    const changed = revision !== remoteCommit
    if (changed) {
      let dispatched = false
      try {
        await remotes.push(name, branch, revision, {
          env: { ...remotePushEnv(approval), GIT_TERMINAL_PROMPT: '0' },
          beforePush: async () => {
            await clean(revision, generation)
            await destination(name, plan.destination)
            checkBinding()
            if (mode === 'idle' && !waiting) throw new Error('Idle export was disabled before dispatch.')
            dispatched = true
          },
        })
      } catch (error) {
        if (!dispatched) throw error
        const why = /hook declined|rejected/i.test(error.stderr) ? 'rejected' : 'failed'
        throw new Error(`${detail} push ${why} (${error.signal || error.code || 'unknown exit'}). Remote result unconfirmed.`)
      }
      let after
      try { after = await tip(name, { destination: plan.destination }) }
      catch (error) { throw new Error(`${detail} push returned, but readback failed. ${error.message}`) }
      if (after.branch !== branch || after.remoteCommit !== revision) {
        throw new Error(`Expected ${branch} at ${revision}. Overleaf now reports ${after.branch} at ${after.remoteCommit}.`)
      }
    }
    let pending
    try { await clean(revision, generation) } catch (error) {
      if (error.code !== 'EDIT') throw new Error(`${detail} verified, but the checkout could not be confirmed. ${error.message}`)
      pending = error.message
    }
    const state = pending ? 'new-edits' : changed ? 'published' : 'unchanged'
    record(state, detail + (pending ? ` verified. New work remains local. ${pending}` : ' verified'))
    return { remote: name, branch, commit: revision, verifiedRemoteCommit: revision, state, pending }
  }

  function close() {
    clearTimeout(timer)
    waiting = null
  }

  function noteEdit() {
    edit++
    if (waiting) waiting.since = Date.now()
  }

  function schedule() {
    if (!waiting) return
    const interval = Math.min(60000, item.overleafIdle.seconds * 250)
    timer = setTimeout(async () => {
      const observed = waiting
      try {
        if (!busy) await withOperation(() => exclusive(tick, 'idle'))
      } catch (error) {
        if (waiting === observed) {
          close()
          // A failed export must not silently start retrying on daemon restart.
          record('stopped', error.message)
          try {
            if (current()) saveIdle({ ...item.overleafIdle, stopped: error.message })
          } catch (writeError) {
            record('stopped', `${error.message} Could not save pause across restarts. ${writeError.message}`)
          }
        }
      } finally {
        if (waiting === observed) schedule()
      }
    }, interval)
    timer.unref()
  }

  // A watcher event resets the clock immediately. Also sample the branch and
  // index for commits outside the watched document closure and missed events.
  async function tick() {
    const scope = item.overleafIdle
    if (!scope || !waiting) return
    const { revision, dirty } = await checkout()
    if (!waiting) return
    if (dirty.length) {
      if (waiting.revision) record('dirty', `Waiting for a clean checkout (${JSON.stringify(dirty[0])}).`)
      waiting.revision = null
      return
    }
    if (revision !== waiting.revision) {
      waiting.revision = revision
      waiting.since = Date.now()
      record('waiting', `${short(revision)} needs ${scope.seconds}s without edits`)
      return
    }
    if (Date.now() - waiting.since < scope.seconds * 1000) return
    if (scope.project !== project || scope.sourceDir !== sourceDir || scope.sourceBranch !== workBranch
        || scope.remote !== 'overleaf' || !scope.destination || !scope.branch || !scope.remoteCommit || item.remote) {
      throw new Error(`${project} no longer matches the approved idle export binding.`)
    }
    try {
      const result = await publish(scope.remote, { ...scope, revision }, 'idle')
      if (!waiting || !current()) return
      if (scope.remoteCommit !== result.commit) saveIdle({ ...scope, remoteCommit: result.commit })
      waiting.since = Date.now()
    } catch (error) {
      if (!waiting || !current()) throw error
      if (error.code !== 'EDIT') throw error
      waiting.since = Date.now()
      record('waiting', error.message)
    }
  }

  function start(revision) {
    close()
    const scope = item.overleafIdle
    if (!scope) return
    if (scope.stopped) return record('stopped', scope.stopped)
    try {
      seconds(scope.seconds)
      approvalFor(scope.approval)
    } catch (error) { return record('stopped', error.message) }
    waiting = { revision, since: Date.now() }
    record('waiting', `idle ${scope.seconds}s for ${scope.remote}/${scope.branch} under ${scope.approval}`)
    schedule()
  }

  async function exclusive(action, kind = 'manual') {
    if (busy) throw new Error(`${project} already has an Overleaf operation in progress.`)
    busy = kind
    try { return await action() } finally { busy = false }
  }

  async function configure({ enabled, approval, idleSeconds = 3600 }) {
    // Disabling must not have to win a race with the timer. An already
    // dispatched immutable push can finish, but no new one may start.
    if (enabled === false) {
      if (busy === 'configuring') throw new Error(`${project} is currently enabling idle export.`)
      if (item.overleafIdle) saveIdle(null)
      close()
      record('off', busy === 'idle' ? 'Disabled during export. An in-flight push may finish.' : 'Idle export disabled')
      return status()
    }
    await exclusive(async () => {
      if (enabled !== true) throw new Error('Idle export needs an explicit on or off.')
      if (item.remote) throw new Error(`${project} already has a polling and merging Git bridge (${item.remote}). Idle export requires an independent checkout.`)
      const reference = approvalFor(approval)
      const period = seconds(idleSeconds)
      const { revision, ...scope } = await preflight('overleaf')
      saveIdle({ ...scope, sourceDir, seconds: period, approval: reference })
      start(revision)
    }, 'configuring')
    return status()
  }

  async function manual(params) {
    return exclusive(async () => {
      try { return await publish(params.name, params, 'manual') }
      catch (error) { record('stopped', error.message); throw error }
    })
  }

  return { start, close, noteEdit, status, configure, manual }
}
