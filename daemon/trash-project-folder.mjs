import { execFile as execFileCb } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, relative } from 'node:path'
import { promisify } from 'node:util'
import { moveToTrash } from '../shared/move-to-trash.mjs'

const execFile = promisify(execFileCb)
const DAY = 24 * 60 * 60 * 1000

const inside = (parent, path) => {
  const rel = relative(parent, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel))
}

/**
 * Why a project's folder must stay when the project is removed, or null when
 * the folder was made for that project and nothing else needs it.
 */
export async function folderStaysBecause({ project, sourceDir, createdAt, bindings }) {
  const folder = await realpath(sourceDir).catch(() => null)
  if (!folder) return 'it is already gone'
  if (inside(folder, await realpath(homedir()))) return 'it holds the home folder'
  const git = (...args) => execFile('git', args, { cwd: folder, encoding: 'utf8', timeout: 30_000 }).then(({ stdout }) => stdout.trim())
  let top, gitDir, common, worktrees, remotes
  try {
    top = await realpath(await git('rev-parse', '--show-toplevel'))
    gitDir = await git('rev-parse', '--path-format=absolute', '--git-dir')
    common = await git('rev-parse', '--path-format=absolute', '--git-common-dir')
    worktrees = (await git('worktree', 'list', '--porcelain')).split('\n').filter(line => line.startsWith('worktree '))
    remotes = (await git('remote')).split('\n').filter(name => name && name !== 'tlda')
  } catch (error) {
    return `its Git repository could not be read (${error.message.split('\n')[0]})`
  }
  if (top !== folder) return `it is part of the repository ${top}`
  if (gitDir !== common) return `it is a worktree of the repository at ${common}`
  if (worktrees.length > 1) return `its repository has ${worktrees.length - 1} other worktree${worktrees.length > 2 ? 's' : ''}`
  for (const binding of bindings) {
    if (binding.project === project) continue
    const other = await realpath(binding.sourceDir).catch(() => binding.sourceDir)
    if (inside(folder, other)) return `the project ${binding.project} uses it`
  }
  for (const remote of remotes) {
    const url = await git('remote', 'get-url', remote)
    // A clone of a folder on this machine is a copy of it. Any other remote is
    // somewhere this repository is kept.
    if (!isAbsolute(url)) return `its repository has the remote ${remote}`
  }
  // The day allows for making a folder and linking it afterwards. A filesystem
  // that keeps no creation time reports zero, which reads as old.
  const born = Math.min(...(await Promise.all([folder, gitDir].map(path => stat(path)))).map(info => info.birthtimeMs))
  const made = Date.parse(createdAt)
  if (!(born > made - DAY)) return 'it is older than the project'
  return null
}

/** Detach a removed project's folder, and move it to the Trash if it was made for the project. */
export async function trashProjectFolder({ project, createdAt, sourceSync, unlinkSource, trash = moveToTrash }) {
  const sourceDir = sourceSync.getSourceDir(project)
  if (!sourceDir) throw new Error(`${project}: no linked checkout on this machine`)
  const stays = await folderStaysBecause({ project, sourceDir, createdAt, bindings: sourceSync.bindingRecords() })
  await unlinkSource({ project, sourceDir })
  if (stays) return { sourceDir, trashedTo: null, stays }
  try {
    return { sourceDir, trashedTo: await trash(sourceDir), stays: null }
  } catch (error) {
    return { sourceDir, trashedTo: null, stays: `it could not be moved to the Trash (${error.message})` }
  }
}
