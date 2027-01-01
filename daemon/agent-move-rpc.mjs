import { execFile } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { assertClaudeCenterModel, claudeAccountLaneDir, resolveClaudeCenterLaunch } from '../agent-launch/claude-center.mjs'
import { mintGuidanceRefusal } from '../agent-launch/mint-guidance.mjs'
import { claudeProjectFolder, claudeProjectsBaseForConfig } from '../agent-launch/resume.mjs'

const exec = promisify(execFile)
const same = (a, b) => { try { return realpathSync(a) === realpathSync(b) } catch { return a === b } }

/** The files in a folder that git has no copy of as they are now, or none where there's no git. */
async function uncommittedFiles(folder) {
  try {
    const { stdout } = await exec('git', ['status', '--porcelain', '-z', '--', '.'], { cwd: folder, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })
    const entries = stdout.split('\0').filter(Boolean)
    const files = []
    for (let i = 0; i < entries.length; i++) {
      files.push(entries[i].slice(3))
      if (/^[RC]/.test(entries[i])) i++ // the name it had before follows
    }
    return files
  } catch (error) {
    if (/not a git repository/i.test(error.stderr || '')) return []
    throw new Error(`could not check ${folder} for uncommitted work: ${(error.stderr || error.message).trim()}`)
  }
}

const unavailable = 'agents can’t start here yet'

// Used for the list, the request, and again after sleep immediately before
// the rename. Ask the wake launcher about the tree it would resume from.
export function claudeSessionHome(facts, to, config) {
  const { kind, claudeCenter: center, modelSpec } = facts.launchRecipe
  if (kind !== 'claude') return null
  const { accounts } = config
  let agentConfigDir
  try {
    assertClaudeCenterModel({ center, kind, model: modelSpec?.id, harnessOptions: modelSpec?.harnessOptions, accounts })
    agentConfigDir = claudeAccountLaneDir(config.agentConfigDir, { center, accounts }) || config.agentConfigDir
    if (center !== undefined || agentConfigDir) {
      resolveClaudeCenterLaunch({ agentConfigDir, center, accounts, resume: true })
    }
    // Creating the transcript's parents must not create a missing account configuration.
    if (center !== undefined && !statSync(path.join(agentConfigDir, 'claude')).isDirectory()) throw new Error(unavailable)
    const refusal = mintGuidanceRefusal({ cwd: to, config, kind, claudeCenter: center })
    if (refusal) throw new Error(refusal.error)
  } catch (cause) {
    throw new Error(unavailable, { cause })
  }
  return path.join(claudeProjectsBaseForConfig({ agentConfigDir }), claudeProjectFolder(to), `${facts.sessionId}.jsonl`)
}

export async function validateMove({ project, to }, projectsHere) {
  const { stdout } = await exec('git', ['rev-parse', '--show-toplevel'], { cwd: to, timeout: 10_000 })
  if (realpathSync(to) !== to || realpathSync(stdout.trim()) !== to) throw new Error(`${project} needs its own Git checkout. Its folder is inside ${stdout.trim()}.`)
  if (!projectsHere().some(row => row.project === project && realpathSync(row.sourceDir) === to)) throw new Error(`${project} is no longer linked to ${to}.`)
}

function waitingFor(check) {
  if (check?.reason === 'terminal-attached') return 'terminal'
  if (check?.reason === 'background-task-open' || check?.reason === 'background-process-open') return 'job'
  if (check?.reason === 'harness-turn-open' ||
      (check?.reason === 'local-idle-unconfirmed' && ['thinking', 'compacting'].includes(check.activity))) return 'turn'
}

export function createAgentMoveRpc({ store, ledger, projectsHere, planFor, move, cancel, checkIdle, moves = ['claude'] }) {
  const movable = fleetId => {
    const facts = store.resolve(fleetId)
    return facts?.launchRecipe?.cwd && !facts.processState?.retired && moves.includes(facts.launchRecipe.kind) ? facts : null
  }
  const withFolder = () => projectsHere().filter(({ sourceDir }) => sourceDir && existsSync(sourceDir))
  const worksIn = facts => withFolder().filter(({ sourceDir }) => same(sourceDir, facts.launchRecipe.cwd)).map(({ project }) => project)
  return {
    // `here` is where it works now, and `cannot` the projects it couldn't start in, each with why.
    'agent-move-options': async ({ fleet_id, requester }) => {
      const facts = movable(fleet_id)
      if (!facts) return { ok: true, projects: [] }
      if (!facts.sessionId || !facts.joinedAt) return { ok: true, projects: [], pending: true }
      const here = worksIn(facts)
      const projects = []
      const cannot = []
      for (const { project, sourceDir } of withFolder()) {
        if (here.includes(project)) continue
        try {
          await planFor({ facts, to: sourceDir, requester })
          projects.push(project)
        } catch (error) {
          cannot.push({ project, reason: /no configured project permission profile/.test(error.message) ? unavailable : error.message })
        }
      }
      return { ok: true, projects, cannot, here, uncommitted: await uncommittedFiles(facts.launchRecipe.cwd) }
    },
    'agent-move-status': async ({ fleet_id }) => {
      const before = movable(fleet_id)
      const pending = before?.launchRecipe.move
      const check = pending?.state === 'waiting' ? await checkIdle(before).catch(() => null) : null
      const facts = movable(fleet_id)
      if (!facts) return {}
      const { move, cwd } = facts.launchRecipe
      if (move?.state === 'moving') return { move: { state: 'moving', project: move.project } }
      const { state, project, error, id } = move || {}
      const current = state === 'waiting' && id === pending?.id ? check : null
      return {
        saved: state === 'moved' ? project : undefined, cwd, permissionGrant: ledger.get(fleet_id)?.permissionGrant,
        move: move && { state, project, error, id, canMoveNow: current?.held === false && !!current.runtimePid, waitFor: waitingFor(current) },
      }
    },
    'clear-agent-project-move': ({ fleet_id, move_id }) => {
      cancel(fleet_id, move_id)
      return { ok: true }
    },
    'move-agent-project': async ({ fleet_id, project, requester }) => {
      const facts = movable(fleet_id)
      if (!facts?.sessionId || !facts.joinedAt) throw new Error('this agent cannot be moved until it has joined with its own conversation')
      const target = withFolder().find(row => row.project === project)
      if (!target) throw new Error(`${project} has no folder on this machine to move ${facts.friendlyName} to`)
      const to = realpathSync(target.sourceDir)
      if (!same(facts.launchRecipe.cwd, to)) {
        const { permissionGrant } = await planFor({ facts, to, requester })
        await move({ mint_id: facts.mintId, to, project, permissionGrant })
      }
      return { ok: true }
    },
  }
}
