/**
 * Reusable live-binding and Git checkout dependency pre-check.
 *
 * Refuses removing or archiving any target path T when:
 *   1. Any live bound checkout B (from local source-bindings.*.json, NFS-mounted
 *      config dirs, or an optional server-source-bindings.json registry) equals
 *      or lies inside T, or T lies inside B;
 *   2. Any live bound checkout's Git common dir, file-level `.git` pointer
 *      (`gitdir:` and its `commondir`), or Git alternates chain equals or lies
 *      inside T;
 *   3. T itself, or any Git repository inside T, registers an existing worktree
 *      outside T (via `git worktree list --porcelain` or `<gitDir>/worktrees/∗/gitdir`);
 *   4. Any binding source is unreadable/malformed or any live local/mounted
 *      bound checkout's Git metadata cannot be resolved (fail closed).
 *
 * Pure async ESM (no synchronous subprocesses), safe to call from daemon, CLI,
 * landing checks, and archive/clearance scripts.
 */

import { execFile as execFileCb } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileP = promisify(execFileCb)

const SKIP_WALK_DIRS = new Set([
  'node_modules',
  '.lake',
  '.quarto',
  '_freeze',
  '_book',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
])

export function isWithinPath(root, candidate) {
  const rel = path.relative(root, candidate)
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`))
}

export function realOrResolved(p) {
  const abs = path.resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    const parent = path.dirname(abs)
    if (parent === abs) return abs
    return path.join(realOrResolved(parent), path.basename(abs))
  }
}

export function parseNfsMounts(mountOutput = '') {
  const mounts = []
  for (const line of String(mountOutput || '').split('\n')) {
    const match = line.match(/^.+:(\/.*) on (.+) \(nfs[,)]/)
    if (match) mounts.push({ remoteRoot: match[1], mountpoint: match[2] })
  }
  return mounts
}

export async function detectNfsMounts({ platform = process.platform, execFile = execFileP } = {}) {
  if (platform !== 'darwin') return []
  try {
    const { stdout } = await execFile('/sbin/mount', [], { encoding: 'utf8', timeout: 5000 })
    return parseNfsMounts(stdout)
  } catch {
    return []
  }
}

/**
 * All local path equivalents of `rawPath` across this host and any active NFS
 * mounts (both remote->mountpoint and mountpoint->remote translations).
 */
export function mountedPathCandidates(rawPath, mounts = []) {
  const abs = path.resolve(rawPath)
  const set = new Set([abs, realOrResolved(abs)])
  for (const { remoteRoot, mountpoint } of mounts) {
    if (isWithinPath(remoteRoot, abs)) {
      const mapped = path.join(mountpoint, path.relative(remoteRoot, abs))
      set.add(mapped)
      set.add(realOrResolved(mapped))
    }
    if (isWithinPath(mountpoint, abs)) {
      const mapped = path.join(remoteRoot, path.relative(mountpoint, abs))
      set.add(mapped)
      set.add(realOrResolved(mapped))
    }
  }
  return [...set]
}

function existingMountedPath(rawPath, mounts = []) {
  const matches = []
  const errors = []
  const seen = new Set()
  for (const candidate of mountedPathCandidates(rawPath, mounts)) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    try {
      const st = lstatSync(candidate)
      matches.push({ path: candidate, real: realOrResolved(candidate), stat: st })
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        errors.push(`${candidate}: ${error.message}`)
      }
    }
  }
  return { matches, errors }
}

function isSourceBindingFilename(name) {
  if (!name.startsWith('source-bindings.') || !name.endsWith('.json')) return false
  if (name.includes('.materializations') || name.includes('.pre-') || name.includes('.pending')) return false
  return true
}

/**
 * Load every local `source-bindings.*.json` file from `configDir` (plus any
 * NFS-mounted equivalents). Unreadable or malformed files are recorded as
 * fail-closed errors, never silently ignored.
 */
export function readLocalBindingFiles({
  configDir = process.env.TLDA_CONFIG_DIR || path.join(os.homedir(), '.config', 'tlda'),
  mounts = [],
  includeMountedConfigDirs = true,
  envs = null,
} = {}) {
  const allowedFiles = Array.isArray(envs) && envs.length > 0
    ? new Set(envs.map(e => `source-bindings.${e}.json`))
    : null
  const sources = [{ dir: path.resolve(configDir), remoteRoot: null, mountpoint: null }]
  if (includeMountedConfigDirs) {
    for (const { remoteRoot, mountpoint } of mounts) {
      if (isWithinPath(remoteRoot, configDir)) {
        sources.push({
          dir: path.join(mountpoint, path.relative(remoteRoot, configDir)),
          remoteRoot,
          mountpoint,
        })
      }
    }
  }

  const bindings = []
  const errors = []
  const seenFiles = new Set()

  for (const source of sources) {
    let entries
    try {
      entries = readdirSync(source.dir)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      errors.push({ source: source.dir, detail: `cannot list binding directory ${source.dir}: ${error.message}` })
      continue
    }
    for (const name of entries.sort()) {
      if (!isSourceBindingFilename(name)) continue
      if (allowedFiles && !allowedFiles.has(name)) continue
      const file = path.join(source.dir, name)
      const realFile = realOrResolved(file)
      if (seenFiles.has(realFile)) continue
      seenFiles.add(realFile)

      let parsed
      try {
        parsed = JSON.parse(readFileSync(file, 'utf8'))
      } catch (error) {
        errors.push({ source: file, detail: `unreadable or malformed binding file ${file}: ${error.message}` })
        continue
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push({ source: file, detail: `malformed binding file ${file}: expected a JSON object` })
        continue
      }
      for (const [key, row] of Object.entries(parsed)) {
        const rawSourceDir = typeof row === 'string' ? row : row?.sourceDir
        if (!rawSourceDir || typeof rawSourceDir !== 'string') continue
        const project = (typeof row === 'object' && row?.project) ? String(row.project) : key
        const sourceDir = (source.remoteRoot && isWithinPath(source.remoteRoot, rawSourceDir))
          ? path.join(source.mountpoint, path.relative(source.remoteRoot, rawSourceDir))
          : rawSourceDir
        bindings.push({
          project,
          sourceDir,
          rawSourceDir,
          sourceFile: file,
          origin: source.remoteRoot ? 'mounted-local-file' : 'local-file',
        })
      }
    }
  }
  return { bindings, errors }
}

/**
 * Load a server binding registry (`server-source-bindings.json`), either from
 * a local file path or by running a command (e.g. `['ssh', 'imac', 'cat ...']`).
 * Always fails closed on read/parse/command error.
 */
export async function readServerBindingRegistry({
  registryPath = null,
  registryCommand = null,
  execFile = execFileP,
} = {}) {
  if (!registryPath && !registryCommand) return { bindings: [], errors: [] }
  let rawText
  let label
  if (registryPath) {
    label = path.resolve(registryPath)
    try {
      rawText = readFileSync(label, 'utf8')
    } catch (error) {
      return { bindings: [], errors: [{ source: label, detail: `cannot read server binding registry ${label}: ${error.message}` }] }
    }
  } else {
    const [cmd, ...args] = Array.isArray(registryCommand) ? registryCommand : ['/bin/sh', '-c', String(registryCommand)]
    label = Array.isArray(registryCommand) ? registryCommand.join(' ') : String(registryCommand)
    try {
      const { stdout } = await execFile(cmd, args, { encoding: 'utf8', timeout: 15000, maxBuffer: 32 * 1024 * 1024 })
      rawText = stdout
    } catch (error) {
      const stderr = String(error?.stderr || '').trim()
      return {
        bindings: [],
        errors: [{ source: label, detail: `cannot fetch server binding registry (${label}): ${stderr || error.message}` }],
      }
    }
  }

  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    return { bindings: [], errors: [{ source: label, detail: `malformed server binding registry (${label}): ${error.message}` }] }
  }
  const map = parsed?.bindings
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return { bindings: [], errors: [{ source: label, detail: `malformed server binding registry (${label}): missing "bindings" object` }] }
  }
  const bindings = []
  for (const [key, row] of Object.entries(map)) {
    if (!row || typeof row !== 'object') continue
    if (typeof row.sourceDir !== 'string' || !row.sourceDir.trim()) continue
    bindings.push({
      project: String(row.project || key),
      sourceDir: row.sourceDir,
      rawSourceDir: row.sourceDir,
      daemonKey: row.daemonKey || null,
      sourceFile: label,
      origin: 'server-registry',
    })
  }
  return { bindings, errors: [] }
}

/**
 * Walk upward from `checkoutDir` to locate the enclosing `.git` entry (or bare
 * repository) and parse file-level `.git` pointers (`gitdir: <path>`) plus
 * `commondir`. Works purely via filesystem reads even when `git` itself fails
 * or across NFS mounts.
 */
export function parseGitPointerFile(checkoutDir, mounts = []) {
  let cursor = realOrResolved(checkoutDir)
  for (;;) {
    const dotGit = path.join(cursor, '.git')
    let st = null
    try {
      st = lstatSync(dotGit)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        return { kind: 'error', error: `cannot stat ${dotGit}: ${error.message}` }
      }
    }
    if (st) {
      if (st.isDirectory()) {
        const gitDir = realOrResolved(dotGit)
        let commonDir = gitDir
        let commonDirError = null
        const commondirFile = path.join(gitDir, 'commondir')
        try {
          const rawCommon = readFileSync(commondirFile, 'utf8').trim()
          if (rawCommon) {
            const resolvedCommon = path.resolve(gitDir, rawCommon)
            const mountedCommon = existingMountedPath(resolvedCommon, mounts)
            commonDir = mountedCommon.matches[0]?.real || realOrResolved(resolvedCommon)
          }
        } catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
            commonDirError = `cannot read ${commondirFile}: ${error.message}`
          }
        }
        return { kind: 'dir', dotGit, gitDir, commonDir, commonDirError }
      }
      if (!st.isFile()) {
        return { kind: 'error', error: `${dotGit} is neither a regular file nor a directory` }
      }
      let text
      try {
        text = readFileSync(dotGit, 'utf8')
      } catch (error) {
        return { kind: 'error', error: `cannot read ${dotGit}: ${error.message}` }
      }
      const match = text.match(/^\s*gitdir:\s*(.+?)\s*$/m)
      if (!match) {
        return { kind: 'error', error: `${dotGit} does not contain a valid "gitdir:" line` }
      }
      const rawGitDir = path.resolve(cursor, match[1])
      const mountedGit = existingMountedPath(rawGitDir, mounts)
      if (mountedGit.errors.length) {
        return { kind: 'error', gitDir: rawGitDir, error: `cannot inspect gitdir ${rawGitDir}: ${mountedGit.errors.join('; ')}` }
      }
      const effectiveGitDir = mountedGit.matches[0]?.real || realOrResolved(rawGitDir)
      let commonDir = null
      let commonDirError = null
      const commondirFile = path.join(effectiveGitDir, 'commondir')
      try {
        const rawCommon = readFileSync(commondirFile, 'utf8').trim()
        if (rawCommon) {
          const resolvedCommon = path.resolve(effectiveGitDir, rawCommon)
          const mountedCommon = existingMountedPath(resolvedCommon, mounts)
          commonDir = mountedCommon.matches[0]?.real || realOrResolved(resolvedCommon)
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
          commonDirError = `cannot read ${commondirFile}: ${error.message}`
        }
      }
      return {
        kind: 'file',
        dotGit,
        rawGitDir,
        gitDir: effectiveGitDir,
        gitDirExists: mountedGit.matches.length > 0,
        commonDir,
        commonDirError,
      }
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return { kind: 'none' }
}

/**
 * Read `<gitDir>/objects/info/alternates` recursively (up to depth 5),
 * returning all referenced object directories and any read errors (fail closed).
 */
export function readGitAlternates(gitDirs = [], mounts = []) {
  const found = []
  const errors = []
  const visitedObjectsDirs = new Set()

  const walk = (objectsDir, depth, originGitDir) => {
    if (depth > 5) return
    const key = realOrResolved(objectsDir)
    if (visitedObjectsDirs.has(key)) return
    visitedObjectsDirs.add(key)

    const altFile = path.join(objectsDir, 'info', 'alternates')
    let text
    try {
      text = readFileSync(altFile, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return
      errors.push(`cannot read alternates file ${altFile}: ${error.message}`)
      return
    }
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const unquoted = (trimmed.startsWith('"') && trimmed.endsWith('"'))
        ? trimmed.slice(1, -1).replace(/\\(.)/g, '$1')
        : trimmed
      const resolvedAlt = path.resolve(objectsDir, unquoted)
      const mounted = existingMountedPath(resolvedAlt, mounts)
      if (mounted.errors.length) {
        errors.push(`cannot inspect alternate ${resolvedAlt} from ${altFile}: ${mounted.errors.join('; ')}`)
      }
      const effective = mounted.matches[0]?.real || realOrResolved(resolvedAlt)
      found.push({
        raw: unquoted,
        path: effective,
        candidates: mountedPathCandidates(resolvedAlt, mounts),
        from: altFile,
        originGitDir,
      })
      if (mounted.matches.length > 0) {
        walk(effective, depth + 1, originGitDir)
      }
    }
  }

  for (const dir of gitDirs) {
    if (!dir) continue
    walk(path.join(dir, 'objects'), 0, dir)
  }
  return { alternates: found, errors }
}

async function runGit(args, { execFile = execFileP } = {}) {
  const { stdout } = await execFile('git', args, { encoding: 'utf8', timeout: 10000, maxBuffer: 16 * 1024 * 1024 })
  return stdout.trim()
}

/**
 * Resolve every Git dependency of one bound checkout `B`.
 * Fails closed when a present checkout's `.git` pointer, git common dir, or
 * alternates cannot be resolved cleanly.
 */
export async function inspectBoundCheckout(binding, { mounts = [], execFile = execFileP } = {}) {
  const presence = existingMountedPath(binding.sourceDir, mounts)
  if (presence.errors.length) {
    return {
      binding,
      present: false,
      unresolvedError: `cannot stat bound checkout ${binding.sourceDir}: ${presence.errors.join('; ')}`,
      sourceCandidates: mountedPathCandidates(binding.sourceDir, mounts),
      gitDirPaths: [],
      commonDirPaths: [],
      alternates: [],
    }
  }
  if (!presence.matches.length) {
    return {
      binding,
      present: false,
      unresolvedError: null,
      sourceCandidates: mountedPathCandidates(binding.sourceDir, mounts),
      gitDirPaths: [],
      commonDirPaths: [],
      alternates: [],
    }
  }

  const localDir = presence.matches[0].real
  const sourceCandidates = mountedPathCandidates(localDir, mounts)
  const pointer = parseGitPointerFile(localDir, mounts)
  const gitDirSet = new Set()
  const commonDirSet = new Set()
  const unresolvedErrors = []

  if (pointer.kind === 'error') {
    unresolvedErrors.push(pointer.error)
    if (pointer.gitDir) gitDirSet.add(pointer.gitDir)
  } else if (pointer.kind === 'dir') {
    gitDirSet.add(pointer.gitDir)
    commonDirSet.add(pointer.commonDir)
    if (pointer.commonDirError) unresolvedErrors.push(pointer.commonDirError)
    // Verify HEAD exists inside the resolved gitDir so a corrupt .git directory fails closed.
    try {
      if (!statSync(path.join(pointer.gitDir, 'HEAD')).isFile()) {
        unresolvedErrors.push(`invalid .git directory in ${localDir}: ${path.join(pointer.gitDir, 'HEAD')} is not a file`)
      }
    } catch (error) {
      unresolvedErrors.push(`invalid .git directory in ${localDir}: cannot read HEAD (${error.message})`)
    }
  } else if (pointer.kind === 'file') {
    gitDirSet.add(pointer.rawGitDir)
    gitDirSet.add(pointer.gitDir)
    if (pointer.commonDir) commonDirSet.add(pointer.commonDir)
    else if (pointer.gitDirExists) commonDirSet.add(pointer.gitDir)
    if (pointer.commonDirError) unresolvedErrors.push(pointer.commonDirError)
    if (!pointer.gitDirExists) {
      unresolvedErrors.push(`broken .git worktree pointer in ${localDir}: target ${pointer.rawGitDir} does not exist`)
    } else {
      try {
        if (!statSync(path.join(pointer.gitDir, 'HEAD')).isFile()) {
          unresolvedErrors.push(`invalid .git worktree dir for ${localDir}: ${path.join(pointer.gitDir, 'HEAD')} is not a file`)
        }
      } catch (error) {
        unresolvedErrors.push(`invalid .git worktree dir for ${localDir}: cannot read HEAD (${error.message})`)
      }
    }
  }

  const allDirsForAlternates = [...new Set([...gitDirSet, ...commonDirSet])]
  const altResult = readGitAlternates(allDirsForAlternates, mounts)
  if (altResult.errors.length) unresolvedErrors.push(...altResult.errors)

  return {
    binding,
    present: true,
    localDir,
    pointer,
    unresolvedError: unresolvedErrors.length ? unresolvedErrors.join('; ') : null,
    sourceCandidates,
    gitDirPaths: [...gitDirSet].flatMap(d => mountedPathCandidates(d, mounts)),
    commonDirPaths: [...commonDirSet].flatMap(d => mountedPathCandidates(d, mounts)),
    alternates: altResult.alternates,
  }
}

/**
 * Find Git repositories at `targetPath` or nested inside it (so removing a
 * parent container like `~/old/standalone-projects` still inspects `candy-oct27`).
 */
export function findGitDirsUnder(targetPath, { maxDepth = 4 } = {}) {
  const realTarget = realOrResolved(targetPath)
  const repos = []
  const errors = []

  let rootStat
  try {
    rootStat = lstatSync(realTarget)
  } catch (error) {
    if (error.code === 'ENOENT') return { repos, errors }
    return { repos, errors: [`cannot stat ${realTarget}: ${error.message}`] }
  }
  if (!rootStat.isDirectory()) return { repos, errors }

  const isBareRepoDir = (dir) => {
    try {
      return statSync(path.join(dir, 'HEAD')).isFile() && statSync(path.join(dir, 'objects')).isDirectory()
    } catch {
      return false
    }
  }

  const walk = (dir, depth) => {
    const dotGit = path.join(dir, '.git')
    let dotGitStat = null
    try {
      dotGitStat = lstatSync(dotGit)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        errors.push(`cannot stat ${dotGit}: ${error.message}`)
      }
    }
    if (dotGitStat?.isDirectory()) {
      repos.push({ repoDir: dir, gitDir: realOrResolved(dotGit), bare: false })
      return
    }
    if (!dotGitStat && isBareRepoDir(dir)) {
      repos.push({ repoDir: dir, gitDir: realOrResolved(dir), bare: true })
      return
    }
    if (depth >= maxDepth) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (error.code !== 'ENOENT') errors.push(`cannot read directory ${dir}: ${error.message}`)
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      if (entry.name === '.git' || SKIP_WALK_DIRS.has(entry.name)) continue
      walk(path.join(dir, entry.name), depth + 1)
    }
  }

  walk(realTarget, 0)
  return { repos, errors }
}

/**
 * Inspect every Git repo at or under `targetPath` for registered worktrees that
 * live outside `targetPath` and still exist on disk (or fail stat).
 */
export async function findExternalRegisteredWorktrees(targetPath, { mounts = [], execFile = execFileP, maxDepth = 4 } = {}) {
  const targetCandidates = mountedPathCandidates(targetPath, mounts)
  const insideTarget = candidate => targetCandidates.some(t => isWithinPath(t, candidate))
  const { repos, errors } = findGitDirsUnder(targetPath, { maxDepth })
  const holds = []
  const unresolved = [...errors]

  for (const repo of repos) {
    const registered = new Set()

    // 1. Direct file-level inspection of `<gitDir>/worktrees/*/gitdir` (works even if git fails).
    const wtRoot = path.join(repo.gitDir, 'worktrees')
    let wtEntries = []
    try {
      wtEntries = readdirSync(wtRoot, { withFileTypes: true })
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        unresolved.push(`cannot read ${wtRoot}: ${error.message}`)
      }
    }
    for (const entry of wtEntries) {
      if (!entry.isDirectory()) continue
      const gitdirFile = path.join(wtRoot, entry.name, 'gitdir')
      try {
        const raw = readFileSync(gitdirFile, 'utf8').trim()
        if (raw) {
          const wtDotGit = path.resolve(path.dirname(gitdirFile), raw)
          registered.add(path.dirname(wtDotGit))
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          unresolved.push(`cannot read worktree registration ${gitdirFile}: ${error.message}`)
        }
      }
    }

    // 2. Also ask `git worktree list --porcelain` so nothing git knows is missed.
    try {
      const out = await runGit(['-C', repo.repoDir, 'worktree', 'list', '--porcelain'], { execFile })
      for (const line of out.split('\n')) {
        if (line.startsWith('worktree ')) {
          const wt = line.slice('worktree '.length).trim()
          if (wt) registered.add(wt)
        }
      }
    } catch (error) {
      const stderr = String(error?.stderr || '').trim()
      unresolved.push(`git worktree list failed in ${repo.repoDir}: ${stderr || error.message}`)
    }

    for (const wtPath of registered) {
      const wtCandidates = mountedPathCandidates(wtPath, mounts)
      if (wtCandidates.some(insideTarget)) continue
      const presence = existingMountedPath(wtPath, mounts)
      if (presence.errors.length) {
        unresolved.push(`cannot verify external worktree ${wtPath} of ${repo.repoDir}: ${presence.errors.join('; ')}`)
        continue
      }
      if (presence.matches.length > 0) {
        holds.push({
          kind: 'external-worktree',
          repoDir: repo.repoDir,
          dependencyPath: presence.matches[0].real,
          detail: `${repo.repoDir} owns live external worktree ${presence.matches[0].real}`,
        })
      }
    }
  }

  return { holds, unresolved }
}

function dedupeHolds(holds) {
  const seen = new Set()
  const out = []
  for (const h of holds) {
    const key = `${h.kind}|${h.project || ''}|${h.sourceDir || ''}|${h.repoDir || ''}|${h.dependencyPath || ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(h)
  }
  return out
}

/**
 * Run the full live-binding and external-worktree dependency pre-check for one
 * or more candidate target paths.
 */
export async function checkCheckoutDependencies(targets, {
  configDir = process.env.TLDA_CONFIG_DIR || path.join(os.homedir(), '.config', 'tlda'),
  includeLocalBindingFiles = true,
  includeMountedConfigDirs = true,
  envs = null,
  extraBindings = [],
  serverRegistryPath = null,
  serverRegistryCommand = null,
  ignoreProjects = [],
  ignoreSourceDirs = [],
  strictMissingBindings = false,
  mounts = null,
  execFile = execFileP,
  maxDepth = 4,
} = {}) {
  const targetList = Array.isArray(targets) ? targets : [targets]
  const activeMounts = mounts ?? await detectNfsMounts({ execFile })
  const ignoredProjects = new Set(ignoreProjects.filter(Boolean))
  const ignoredSources = new Set(ignoreSourceDirs.filter(Boolean).flatMap(p => mountedPathCandidates(p, activeMounts)))

  const bindingErrors = []
  const rawBindings = []

  if (includeLocalBindingFiles) {
    const local = readLocalBindingFiles({ configDir, mounts: activeMounts, includeMountedConfigDirs, envs })
    rawBindings.push(...local.bindings)
    bindingErrors.push(...local.errors)
  }

  if (serverRegistryPath || serverRegistryCommand) {
    const server = await readServerBindingRegistry({
      registryPath: serverRegistryPath,
      registryCommand: serverRegistryCommand,
      execFile,
    })
    rawBindings.push(...server.bindings)
    bindingErrors.push(...server.errors)
  }

  for (const row of extraBindings) {
    if (!row || typeof row.sourceDir !== 'string' || !row.sourceDir.trim()) continue
    rawBindings.push({
      project: String(row.project || row.name || '(extra)'),
      sourceDir: row.sourceDir,
      rawSourceDir: row.sourceDir,
      sourceFile: row.sourceFile || '(in-memory)',
      origin: row.origin || 'extra',
    })
  }

  // Dedupe bindings by (project, sourceDir) while preserving origin priority.
  const dedupedBindings = []
  const seenBindingKeys = new Set()
  for (const b of rawBindings) {
    if (ignoredProjects.has(b.project)) continue
    const candidates = mountedPathCandidates(b.sourceDir, activeMounts)
    if (candidates.some(c => ignoredSources.has(c))) continue
    const key = `${b.project}\0${path.resolve(b.sourceDir)}`
    if (seenBindingKeys.has(key)) continue
    seenBindingKeys.add(key)
    dedupedBindings.push(b)
  }

  const inspectedBindings = await Promise.all(
    dedupedBindings.map(b => inspectBoundCheckout(b, { mounts: activeMounts, execFile })),
  )

  const unresolvedBindings = []
  const missingBindings = []
  const remoteUnmountedBindings = []

  for (const info of inspectedBindings) {
    if (info.unresolvedError) {
      unresolvedBindings.push({
        project: info.binding.project,
        sourceDir: info.binding.sourceDir,
        sourceFile: info.binding.sourceFile,
        detail: info.unresolvedError,
      })
    } else if (!info.present) {
      if (info.binding.origin === 'server-registry') {
        remoteUnmountedBindings.push({
          project: info.binding.project,
          sourceDir: info.binding.sourceDir,
          daemonKey: info.binding.daemonKey || null,
        })
      } else {
        missingBindings.push({
          project: info.binding.project,
          sourceDir: info.binding.sourceDir,
          sourceFile: info.binding.sourceFile,
        })
        if (strictMissingBindings) {
          unresolvedBindings.push({
            project: info.binding.project,
            sourceDir: info.binding.sourceDir,
            sourceFile: info.binding.sourceFile,
            detail: `bound source directory does not exist: ${info.binding.sourceDir}`,
          })
        }
      }
    }
  }

  const results = []
  for (const rawTarget of targetList) {
    const absTarget = path.resolve(rawTarget)
    const realTarget = realOrResolved(absTarget)
    const targetCandidates = mountedPathCandidates(absTarget, activeMounts)
    const insideTarget = candidate => targetCandidates.some(t => isWithinPath(t, candidate))
    const targetInside = candidate => targetCandidates.some(t => isWithinPath(candidate, t))
    const holds = []

    const targetHasOwnGit = (() => {
      try {
        lstatSync(path.join(realTarget, '.git'))
        return true
      } catch {
        return false
      }
    })()

    for (const info of inspectedBindings) {
      const { project, sourceDir, sourceFile } = info.binding

      // 1. Bound checkout is target or inside target; or target is a non-worktree
      //    subdirectory of a bound checkout (a separate linked worktree under
      //    `<book>/_projects/<item>` has its own `.git` and is checked via rules 2–5).
      const boundInTarget = info.sourceCandidates.some(insideTarget)
      const targetStrictlyInBound = !boundInTarget && !targetHasOwnGit && info.sourceCandidates.some(targetInside)
      if (boundInTarget || targetStrictlyInBound) {
        holds.push({
          kind: 'bound-checkout',
          project,
          sourceDir: info.localDir || sourceDir,
          dependencyPath: info.localDir || sourceDir,
          sourceFile,
          detail: `live bound project "${project}" (${info.localDir || sourceDir}) overlaps ${realTarget}`,
        })
      }

      // 2. File-level `.git` pointer (`gitdir:` / `commondir`) inside target.
      if (info.pointer?.kind === 'file') {
        const ptrTargets = [info.pointer.rawGitDir, info.pointer.gitDir, info.pointer.commonDir].filter(Boolean)
        for (const pt of ptrTargets) {
          if (mountedPathCandidates(pt, activeMounts).some(insideTarget)) {
            holds.push({
              kind: 'bound-git-pointer',
              project,
              sourceDir: info.localDir || sourceDir,
              dependencyPath: pt,
              sourceFile,
              detail: `live bound project "${project}" (${info.localDir || sourceDir}) has .git pointer inside ${realTarget} (${pt})`,
            })
          }
        }
      }

      // 3. Git common dir or git dir inside target.
      for (const cd of info.commonDirPaths) {
        if (insideTarget(cd)) {
          holds.push({
            kind: 'bound-git-common-dir',
            project,
            sourceDir: info.localDir || sourceDir,
            dependencyPath: cd,
            sourceFile,
            detail: `live bound project "${project}" (${info.localDir || sourceDir}) resolves git common dir inside ${realTarget} (${cd})`,
          })
          break
        }
      }

      // 4. Git alternates inside target.
      for (const alt of info.alternates) {
        if (alt.candidates.some(insideTarget)) {
          holds.push({
            kind: 'bound-git-alternate',
            project,
            sourceDir: info.localDir || sourceDir,
            dependencyPath: alt.path,
            sourceFile,
            detail: `live bound project "${project}" (${info.localDir || sourceDir}) depends on Git alternate inside ${realTarget} (${alt.path} via ${alt.from})`,
          })
        }
      }
    }

    // 5. External registered worktrees owned by any repo at or inside target.
    const ext = await findExternalRegisteredWorktrees(absTarget, {
      mounts: activeMounts,
      execFile,
      maxDepth,
    })
    holds.push(...ext.holds)

    const uniqueHolds = dedupeHolds(holds)
    const targetUnresolved = ext.unresolved
    const targetOk = uniqueHolds.length === 0 && targetUnresolved.length === 0 && bindingErrors.length === 0 && unresolvedBindings.length === 0

    results.push({
      target: rawTarget,
      realTarget,
      ok: targetOk,
      holds: uniqueHolds,
      unresolved: targetUnresolved,
    })
  }

  const ok = bindingErrors.length === 0 && unresolvedBindings.length === 0 && results.every(r => r.ok)
  return {
    ok,
    checkedBindings: dedupedBindings.length,
    targets: results,
    bindingErrors,
    unresolvedBindings,
    missingBindings,
    remoteUnmountedBindings,
  }
}

export function formatDependencyCheckReport(report) {
  const lines = []
  for (const err of report.bindingErrors || []) {
    lines.push(`FAIL-CLOSED binding source error: ${err.detail}`)
  }
  for (const err of report.unresolvedBindings || []) {
    lines.push(`FAIL-CLOSED unresolved live binding "${err.project}" (${err.sourceDir}): ${err.detail}`)
  }
  for (const row of report.targets || []) {
    if (row.ok) {
      lines.push(`OK   ${row.realTarget} (no live binding or external worktree dependencies; ${report.checkedBindings} bindings checked)`)
      continue
    }
    lines.push(`HOLD ${row.realTarget}`)
    for (const h of row.holds) lines.push(`  - [${h.kind}] ${h.detail}`)
    for (const u of row.unresolved) lines.push(`  - [unresolved] ${u}`)
  }
  return lines.join('\n')
}
