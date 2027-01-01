import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { promisify } from 'node:util'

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

/** What the server asks this machine about moving an agent to another project here. */
export function createAgentMoveRpc({ store, projectsHere, planFor, move, moves = ['claude'] }) {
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
          cannot.push({ project, reason: /no configured project permission profile/.test(error.message) ? 'agents can’t start here yet' : error.message })
        }
      }
      return { ok: true, projects, cannot, here, uncommitted: await uncommittedFiles(facts.launchRecipe.cwd) }
    },
    // Answers `held` with the reason while the agent is busy, having changed nothing.
    'move-agent-project': async ({ fleet_id, project, requester }, { reconcile = false } = {}) => {
      const facts = movable(fleet_id)
      if (!facts?.sessionId) throw new Error('this agent cannot be moved: this machine has no conversation of its own to move')
      if (!facts.joinedAt) return { held: true, reason: 'joining' }
      const target = withFolder().find(row => row.project === project)
      const to = facts.launchRecipe.move?.to || (target && realpathSync(target.sourceDir))
      if (!to) throw new Error(`${project} has no folder on this machine to move ${facts.friendlyName} to`)
      const validate = async () => {
        const { stdout } = await exec('git', ['rev-parse', '--show-toplevel'], { cwd: to, timeout: 10_000 })
        const root = realpathSync(to)
        if (root !== to || realpathSync(stdout.trim()) !== root) throw new Error(`${project} needs its own Git checkout. Its folder is inside ${stdout.trim()}.`)
        if (!withFolder().some(row => row.project === project && realpathSync(row.sourceDir) === root)) {
          throw new Error(`${project} is no longer linked to ${root}.`)
        }
      }
      const { permissionGrant } = reconcile || facts.launchRecipe.move ? {} : await planFor({ facts, to, requester })
      const result = await move({ mint_id: facts.mintId, to, project, permissionGrant, reconcile, validate })
      const works = result.folder && withFolder().find(row => same(row.sourceDir, result.folder))?.project
      return { ...result, works, ...(result.ok && permissionGrant ? { permissionGrant } : {}) }
    },
  }
}
