/**
 * A known course agent gets advice outside its checkout. Refuse a .qmd
 * write only when it would edit another live course. Membership comes
 * from the daemon mirror and checkout locations from local bindings.
 * Shell commands and agents without a positive mirror entry are unaffected.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { modeIdentityCandidates } from './agent-mode.mjs'
import { isWithinPath, readLocalBindingFiles } from './checkout-dependency-check.mjs'
import { courseRoot } from './course-root.mjs'

export function courseLockDir(env = process.env) {
  return path.join(env.HOME || os.homedir(), '.config', 'tlda', 'course-lock')
}

export function courseLockFilePath(id, env = process.env) {
  const value = String(id || '')
  if (!value || value.includes('/') || value.includes('\\') || value === '.' || value === '..') return null
  return path.join(courseLockDir(env), `${encodeURIComponent(value)}.json`)
}

function readOne(id, { env, readFileSync }) {
  const file = courseLockFilePath(id, env)
  if (!file) return { fault: 'bad-identity', detail: `unusable agent id ${JSON.stringify(String(id || ''))}` }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    const fault = e.code === 'ENOENT' ? 'missing' : e instanceof SyntaxError ? 'malformed' : 'unreadable'
    return { fault, detail: `${file}: ${e.message}`, file }
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.course !== 'boolean') {
    return { fault: 'malformed', detail: `${file}: expected an object with a boolean "course"`, file }
  }
  return { course: parsed.course, courseProject: parsed.courseProject || null, courseRoot: parsed.courseRoot || null, file }
}

/**
 * This process's course membership, from whichever identities have a file.
 * Any identity marked course makes the agent a course agent: two files that
 * disagree are resolved toward the lock, never away from it.
 */
export function readCourseLockForEnv({ env = process.env, readFileSync = fs.readFileSync } = {}) {
  const candidates = modeIdentityCandidates(env)
  if (!candidates.length) {
    return { fault: 'no-identity', detail: 'none of FLEET_ID, FLEET_LOCAL_ID or FLEET_MINT_ID is set in this process' }
  }
  const seen = []
  const faults = []
  for (const id of candidates) {
    const row = readOne(id, { env, readFileSync })
    if (row.fault) {
      if (row.fault !== 'missing') return row
      faults.push(`${id}: ${row.fault}`)
    } else {
      seen.push(row)
    }
  }
  if (!seen.length) return { fault: 'missing', detail: `no course-lock file for any identity of this process (${faults.join('; ')}) in ${courseLockDir(env)}` }
  return seen.find(row => row.course) || seen[0]
}

// File-writing tools across the four enforced harnesses, and where each names
// its target.
const FILE_WRITE_TOOLS = Object.freeze([
  'Edit', 'MultiEdit', 'Write', 'NotebookEdit',
  'write_file', 'edit_file', 'write', 'patch',
  'write_to_file', 'replace_file_content', 'multi_replace_file_content',
  'apply_patch',
])

function patchTargets(text) {
  return [...String(text || '').matchAll(/^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s+(.+?)\s*$/gm)]
    .map(match => match[1])
}

/** The paths a file-writing tool call writes, or [] for any other tool. */
export function fileWriteTargets(toolName, toolInput = {}) {
  if (!FILE_WRITE_TOOLS.includes(toolName)) return []
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {}
  if (toolName === 'apply_patch' || toolName === 'patch') {
    const text = typeof toolInput === 'string' ? toolInput : input.patch ?? input.input ?? input.raw ?? input.command ?? ''
    const found = patchTargets(text)
    if (found.length) return found
  }
  return [input.file_path, input.notebook_path, input.path, input.Path, input.TargetFile, input.AbsolutePath, input.filePath]
    .filter(value => typeof value === 'string' && value.trim())
    .map(value => value.trim())
}

// The real location of a path that may not exist yet: the nearest existing
// ancestor resolved through its links, with the rest appended.
function realLocation(target) {
  let at = path.resolve(target)
  const rest = []
  for (;;) {
    try {
      return path.join(fs.realpathSync(at), ...rest.reverse())
    } catch {
      const parent = path.dirname(at)
      if (parent === at) return path.resolve(target)
      rest.push(path.basename(at))
      at = parent
    }
  }
}

const CREATE = 'tlda classroom new <deck|chapter|homework> <name>'

export function decideCourseLock({ state, toolName, toolInput = {}, cwd = process.cwd(), env = process.env }) {
  if (!state?.course || state.fault) return { allow: true }
  const targets = fileWriteTargets(toolName, toolInput).filter(target => /\.qmd$/i.test(target))
  if (!targets.length) return { allow: true }
  const root = state.courseRoot && realLocation(state.courseRoot)
  const outside = targets.map(target => realLocation(path.resolve(cwd || '/', target)))
    .filter(target => !root || !isWithinPath(root, target))
  if (!outside.length) return { allow: true }

  const course = state.courseProject || 'the course'
  const { bindings, errors } = readLocalBindingFiles({
    configDir: env.TLDA_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.config', 'tlda'),
    envs: env.TLDA_ENV ? [env.TLDA_ENV] : null,
  })
  for (const { sourceDir, project } of bindings) {
    if (project === state.courseProject) continue
    const other = realLocation(sourceDir)
    const target = outside.find(file => isWithinPath(other, file))
    if (target && courseRoot(other)) {
      return {
        allow: false,
        reason: `Course lock: you belong to ${course}. ${target} is in another live course (${project} at ${other}). A new course item starts with: ${CREATE}.`,
      }
    }
  }
  const where = root ? `outside ${course} at ${root}` : `on a machine where ${course} is not checked out`
  return {
    allow: true,
    warning: `Course lock: writing ${outside.join(', ')} ${where}. Keep course material in its course checkout.`
      + errors.map(error => ` ${error.detail}`).join(''),
  }
}
