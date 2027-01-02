import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { stableRuntimePath } from '../stable-runtime-path.mjs'

const HARNESS_SUBDIRS = new Set(['claude', 'codex', 'muse', 'agy', 'goose'])
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../..')

// Hooks run on every tool call for the life of a session, so they are named
// through the stable runtime root, never the release directory (see
// stable-runtime-path.mjs).
export function agentModeHookPath(options) {
  return stableRuntimePath(path.join(REPO_ROOT, 'bin', 'agent-mode-hook.mjs'), options)
}

export function laneHookBridgePath(options) {
  return stableRuntimePath(path.join(REPO_ROOT, 'bin', 'lane-hook-bridge.mjs'), options)
}

function sq(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

// The Node that runs hooks: the nodejs.org build in ~/.local/node-hooks when
// this machine has it, else the daemon's own. Homebrew's Node is built without
// the startup snapshot, so every hook paid ~330 ms of CPU just to start
// (measured on the Mini, 2026-12-02; the nodejs.org build pays ~150 ms), and
// the mode hook runs on every tool call. A machine without the install runs its
// hooks on the daemon's Node, as before; no hook stops running.
export function hookNodePath(home = os.homedir(), fallback = process.execPath) {
  const installed = path.join(home, '.local', 'node-hooks', 'bin', 'node')
  try { fs.accessSync(installed, fs.constants.X_OK); return installed } catch { return fallback }
}

export function agentModeHookCommand(execPath = hookNodePath()) {
  return `${sq(execPath)} ${sq(agentModeHookPath())}`
}

export function nativeSpawnHookCommand() {
  return `${sq(hookNodePath())} ${sq(stableRuntimePath(path.join(REPO_ROOT, 'bin', 'education-hook.mjs')))} --native-spawn`
}

export function laneHookBridgeCommand({
  event,
  harness,
  agentConfigDir = null,
  codexComplementOnly = false,
  execPath = hookNodePath(),
} = {}) {
  const parts = [
    sq(execPath),
    sq(laneHookBridgePath()),
    event,
    harness,
  ]
  if (codexComplementOnly) parts.push('--codex-complement')
  if (agentConfigDir) parts.push(sq(agentConfigDir))
  return parts.join(' ')
}

// What Codex calls the tools that the checks name as Claude does
// (normalizeBridgeInput in bin/lane-hook-bridge.mjs). Any other Claude name is
// one Codex's own hooks may never match.
const CODEX_TOOL_NAMES = {
  Bash: ['bash', 'run_command', 'exec_command', 'shell', 'local_shell', 'exec'],
  Edit: ['apply_patch'],
  Write: ['apply_patch'],
}

// The checks one hook entry runs, each with the tools it is for, or null when
// that cannot be told. The guidance generator emits one policy-hook command
// that holds several checks as JSON.
function checksOf({ matcher, command, timeout }) {
  const names = text => /^[\w|]+$/.test(text) ? text.split('|').filter(Boolean) : null
  const outer = names(matcher)
  if (!outer) return null
  const policy = command.match(/^(\S+ \S*policy-hook\.mjs \w+) '(\[[^']*\])'$/)
  if (!policy) return [{ key: JSON.stringify([command, timeout]), tools: outer }]
  try {
    return JSON.parse(policy[2]).map(check => {
      const inner = check.matcher === undefined ? outer : names(check.matcher)
      if (!inner) throw new Error('matcher is not a list of names')
      return { key: JSON.stringify([policy[1], timeout, check.id, check.run]), tools: inner.filter(tool => outer.includes(tool)) }
    })
  } catch { return null }
}

/**
 * Whether Codex needs the bridge before a tool: only when the lane has a check
 * that Codex's own hooks do not run for the same tools. The bridge would run
 * the others a second time, each time starting Node again.
 */
export function codexNeedsPreToolBridge(agentConfigDir) {
  const lane = resolveLaneArtifacts(agentConfigDir)
  const own = new Map()
  for (const entry of lane.codexNativeHooks.PreToolUse) {
    for (const { key, tools } of checksOf(entry) || []) own.set(key, new Set([...(own.get(key) || []), ...tools]))
  }
  return lane.hooks.PreToolUse.some(entry => {
    const checks = checksOf(entry)
    return !checks || checks.some(({ key, tools }) => tools.some(tool => {
      const run = own.get(key)
      if (!run?.has(tool)) return true
      if (tool.startsWith('mcp__') || Object.values(CODEX_TOOL_NAMES).some(list => list.includes(tool))) return false
      return !CODEX_TOOL_NAMES[tool]?.every(name => run.has(name))
    }))
  })
}

/**
 * Whether a lane has any check to run after a tool. The bridge is a Node
 * program per tool call, so a lane without one is not given it. The checks
 * before a tool can refuse it, so their bridge is always installed.
 */
export function laneHasPostToolHooks(agentConfigDir) {
  return resolveLaneArtifacts(agentConfigDir).hooks.PostToolUse.length > 0
}

function readJsonObject(file) {
  try {
    if (!file || !fs.existsSync(file)) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isManagedOrStatusHookCommand(command) {
  const cmd = String(command || '')
  if (!cmd.trim()) return true
  if (cmd.includes('agent-mode-hook.mjs')) return true
  if (cmd.includes('lane-hook-bridge.mjs')) return true
  if (cmd.includes('/api/fleet/agent-hook')) return true
  return false
}

function extractHookGroupsFromConfigObject(obj) {
  const out = { PreToolUse: [], PostToolUse: [] }
  if (!obj || typeof obj !== 'object') return out

  const absorbEventMap = (hooksObj) => {
    if (!hooksObj || typeof hooksObj !== 'object' || Array.isArray(hooksObj)) return
    for (const event of ['PreToolUse', 'PostToolUse']) {
      const entries = hooksObj[event]
      if (!Array.isArray(entries)) continue
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue
        const matcher = typeof entry.matcher === 'string' ? entry.matcher : ''
        const handlers = Array.isArray(entry.hooks) ? entry.hooks : []
        for (const handler of handlers) {
          const command = typeof handler?.command === 'string' ? handler.command.trim() : ''
          if (isManagedOrStatusHookCommand(command)) continue
          out[event].push({
            matcher,
            command,
            timeout: Number.isFinite(handler?.timeout) ? handler.timeout : undefined,
          })
        }
      }
    }
  }

  if (obj.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks)) {
    absorbEventMap(obj.hooks)
    return out
  }

  // Agy top-level named hook groups: { "<group-name>": { enabled?, PreToolUse?, PostToolUse? } }
  for (const value of Object.values(obj)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    if (value.enabled === false) continue
    absorbEventMap(value)
  }
  return out
}

function firstExistingFile(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue
    const stat = fs.statSync(candidate, { throwIfNoEntry: false })
    if (stat?.isFile()) return candidate
  }
  return null
}

function firstExistingDir(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue
    const stat = fs.statSync(candidate, { throwIfNoEntry: false })
    if (stat?.isDirectory()) return candidate
  }
  return null
}

export function resolveLaneRoot(agentConfigDir) {
  if (!agentConfigDir) return null
  const clean = path.resolve(String(agentConfigDir))
  const base = path.basename(clean).toLowerCase()
  return HARNESS_SUBDIRS.has(base) ? path.dirname(clean) : clean
}

/**
 * Resolve lane guidance (`AGENTS.md`), `skills/`, `qualifications.json`, and
 * merged `PreToolUse` / `PostToolUse` hook definitions for any harness from
 * `agentConfigDir` (whether `agentConfigDir` points at `<lane>/<harness>` or
 * `<lane>`).
 */
export function resolveLaneArtifacts(agentConfigDir) {
  if (!agentConfigDir) {
    return {
      laneRoot: null,
      agentsMdPath: null,
      modelGuidancePath: null,
      skillsDir: null,
      qualificationsPath: null,
      hooks: { PreToolUse: [], PostToolUse: [] },
      codexNativeHooks: { PreToolUse: [], PostToolUse: [] },
    }
  }
  const dir = path.resolve(String(agentConfigDir))
  const laneRoot = resolveLaneRoot(dir)

  const agentsMdPath = firstExistingFile([
    path.join(dir, 'AGENTS.md'),
    laneRoot && path.join(laneRoot, 'codex', 'AGENTS.md'),
    laneRoot && path.join(laneRoot, 'AGENTS.md'),
    path.join(dir, 'CLAUDE.md'),
    laneRoot && path.join(laneRoot, 'claude', 'CLAUDE.md'),
  ])

  const modelGuidancePath = firstExistingFile([
    path.join(dir, 'model-guidance.md'),
    laneRoot && path.join(laneRoot, 'model-guidance.md'),
  ])

  const skillsDir = firstExistingDir([
    path.join(dir, 'skills'),
    laneRoot && path.join(laneRoot, 'codex', 'skills'),
    laneRoot && path.join(laneRoot, 'claude', 'skills'),
    laneRoot && path.join(laneRoot, 'skills'),
  ])

  const qualificationsPath = firstExistingFile([
    path.join(dir, 'qualifications.json'),
    laneRoot && path.join(laneRoot, 'codex', 'qualifications.json'),
    laneRoot && path.join(laneRoot, 'claude', 'qualifications.json'),
    laneRoot && path.join(laneRoot, 'qualifications.json'),
  ])

  const sources = [
    laneRoot && path.join(laneRoot, 'claude', 'settings.json'),
    laneRoot && path.join(laneRoot, 'codex', 'hooks.json'),
    path.join(dir, 'settings.json'),
    path.join(dir, 'hooks.json'),
  ].filter(Boolean)

  const seenSources = new Set()
  const merged = { PreToolUse: [], PostToolUse: [] }
  const seenCommands = { PreToolUse: new Set(), PostToolUse: new Set() }

  for (const file of sources) {
    const resolved = path.resolve(file)
    if (seenSources.has(resolved)) continue
    seenSources.add(resolved)
    const parsed = readJsonObject(resolved)
    if (!parsed) continue
    const extracted = extractHookGroupsFromConfigObject(parsed)
    for (const event of ['PreToolUse', 'PostToolUse']) {
      for (const item of extracted[event]) {
        if (seenCommands[event].has(item.command)) continue
        seenCommands[event].add(item.command)
        merged[event].push(item)
      }
    }
  }

  const codexHooksFile = firstExistingFile([
    path.join(dir, 'hooks.json'),
    laneRoot && path.join(laneRoot, 'codex', 'hooks.json'),
  ])
  const codexNativeHooks = codexHooksFile
    ? extractHookGroupsFromConfigObject(readJsonObject(codexHooksFile))
    : { PreToolUse: [], PostToolUse: [] }

  return {
    laneRoot,
    agentsMdPath,
    modelGuidancePath,
    skillsDir,
    qualificationsPath,
    hooks: merged,
    codexNativeHooks,
  }
}
