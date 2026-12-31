/**
 * Shadow repo: a per-project git repository that tracks source file snapshots.
 *
 * After every successful build, the current source files are committed here.
 * The commit hash IS the version ref. Time-based lookups use `git log --before`.
 *
 * Storage: server/projects/{name}/shadow-repo/
 */

import { owningFormat } from '../../shared/document-formats.mjs'
import { firstDeclaredRoot } from '../../shared/document-roots.mjs'
import { isMissingCommandError, missingToolchainError } from '../../shared/toolchain-errors.mjs'
import { execFile, exec as execCb } from 'child_process'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'util'
const execFileAsync = promisify(execFile)
const _execAsyncRaw = promisify(execCb)
const execAsync = (cmd, opts = {}) => _execAsyncRaw(cmd, { maxBuffer: 50 * 1024 * 1024, ...opts })

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, copyFileSync, cpSync, rmSync, symlinkSync, lstatSync, statSync } from 'fs'
import { mkdtemp, readdir as readdirAsync, rm as rmAsync, cp as cpAsync, lstat as lstatAsync, readlink as readlinkAsync, readFile as readFileAsync } from 'fs/promises'
import { join, relative, basename, dirname, resolve } from 'path'
import lockfile from 'proper-lockfile'

// The ref the daemon maintains in the working copy and bundles on a move: the
// tip of that project's mirrored version history.
const SHADOW_HEAD_REF = 'refs/tlda/shadow/HEAD'

// Ensure TeX binaries are on PATH (launchd doesn't inherit shell PATH).
for (const texbin of ['/Library/TeX/texbin', '/usr/local/texlive/2024/bin/x86_64-linux', '/usr/local/texlive/2025/bin/x86_64-linux']) {
  try {
    if (!process.env.PATH?.includes(texbin) && statSync(texbin).isDirectory()) {
      process.env.PATH = `${texbin}:${process.env.PATH || '/usr/bin:/bin'}`
    }
  } catch {}
}

// Protected compare refs — exempt from pruning while a compare is active.
// Set by the MCP doc_compare handler, cleared when compare is dismissed.
const _compareRefs = new Map()
export function setCompareRef(projectName, hash7) {
  if (hash7) _compareRefs.set(projectName, hash7)
  else _compareRefs.delete(projectName)
}
import { constants, setPriority, tmpdir } from 'os'
import { createHash } from 'crypto'
import { projectDir, liveProjectDir, sourceDir, outputDir, readProject, sourceLifecycleStore } from './project-store.mjs'
import { committedVersionOrigin } from './source-lifecycle.mjs'
import { markdownVersionTriggerProjection } from '../../shared/markdown-volatile.mjs'
import { parseBuildTreeTrailer } from '../../shared/build-tree-trailers.mjs'
import { isOsMetadataPath } from '../../shared/source-manifest.mjs'
import { PRETEX, sizeTexFigures } from './tex-figures.mjs'
import { planCompanionXrTargets } from './tex-xr-deps.mjs'
import { DEFAULT_SHADOW_CACHE_MAX_BYTES, pruneProjectShadowCache } from './recording-protected-renders.mjs'

const GITIGNORE_CONTENT = `# Build artifacts
*.aux
*.log
*.out
*.synctex.gz
*.fls
*.fdb_latexmk
*.toc
*.lof
*.lot
*.bbl
*.blg
*.bb
*.bcf
*.run.xml
*.nav
*.snm
*.vrb
*.dvi
*.pdf
`

/**
 * The shadow repo is DURABLE state and must never resolve to a build instance.
 *
 * `projectDir` is overridden to the instance while a build runs
 * (`bin/build-worker.mjs` → `setProjectPathOverride`), and
 * `materializeBuildInstance` creates only `source/`, `output/` and the private
 * caches — there is no `shadow-repo` in an instance. So during a build this
 * resolved to a path that did not exist, `ensureShadowRepo` made a fresh empty
 * one, `commitSnapshot` committed into that, and the instance was removed in a
 * `finally`. **Every version recorded by a build was thrown away**, silently:
 * a brand-new shadow plus a full scope is a perfectly successful commit, so
 * nothing logged a failure.
 *
 * Only the parent-side bootstrap (`maybeBootstrapShadowFromProjectRepo`) wrote
 * to the real one, which is why projects have a seed commit and then nothing.
 *
 * Measured on a probe project 2026-08-24: three revisions all `build=built`,
 * the revision carrying both roots, and the live shadow still holding exactly
 * one commit — the bootstrap — with no error anywhere.
 *
 * NOT the whole story, and do not let this be read as such: build instances
 * landed in `db5895711` on 2026-08-20, and the freeze being investigated starts
 * 2026-08-17. This explains 08-20 onward. The three days before it do not have
 * an explanation yet.
 */
export function shadowRepoDir(name) {
  return join(liveProjectDir(name), 'shadow-repo')
}

export async function createShadowBundleBase64(name, hash) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) {
    throw new Error(`Shadow repo not found for ${name}`)
  }
  const safeHash = String(hash || '').trim()
  if (!/^[0-9a-f]{40}$/i.test(safeHash)) {
    throw new Error(`Invalid shadow hash for ${name}: ${hash}`)
  }
  await execFileAsync('git', ['cat-file', '-e', `${safeHash}^{commit}`], { cwd: repoDir, timeout: 5000 })
  const bundlePath = join(tmpdir(), `tlda-shadow-${name}-${safeHash.slice(0, 7)}-${Date.now()}.bundle`)
  try {
    await execFileAsync('git', ['bundle', 'create', bundlePath, '--all'], { cwd: repoDir, timeout: 30000 })
    return readFileSync(bundlePath).toString('base64')
  } finally {
    rmSync(bundlePath, { force: true })
  }
}

/**
 * Initialize a shadow repo by filtering an existing project repo down to
 * paper-scope paths only. The filter operation is the canonical way to bring
 * an extant project repo into tlda's world: take its full git history,
 * keep only paths that pdflatex actually opened (plus bibtex + svg
 * augmentation per writeRelevantFiles), drop everything else.
 *
 * Existing dirty shadows are reset by the same operation: caller renames
 * the dirty shadow out of the way (e.g. shadow-repo-dirty), then calls this
 * to produce a clean shadow from the project's working-copy git.
 *
 * Requires `git-filter-repo` on PATH. paperScope is the list of paths
 * (relative to the project repo's root) to keep.
 *
 * Throws on failure. Returns the path of the new shadow repo.
 */
/**
 * Create a project's shadow repo if it does not exist. **This is the one place a
 * shadow comes into being.** The origin varies; the act does not.
 *
 *   no origin            a new repo — the project has no history to inherit
 *   { bundlePath }       another environment's shadow, moved as a git bundle
 *   { projectRepoPath, paperScope }
 *                        the project's own git history, filtered to paper scope
 *
 * A bundle and a repo are the same kind of thing to `git clone`, and "no origin"
 * is not a different path — it is this path with nothing to clone from. That
 * distinction is the whole point: an earlier version of this change deleted the
 * no-origin case as "the guesswork path", which measured as `bregman` recording
 * no versions at all, because a locally-linked project has no source repo on the
 * server and so has never had an origin to seed from.
 *
 * Every origin gets the same write guards, which the blank path alone used to
 * install — a cloned shadow came up with no commit-msg hook at all.
 */
export async function ensureShadowRepo(name, { gitDir = null, gitRef = null, projectRepoPath = null, paperScope = null } = {}) {
  const repoDir = shadowRepoDir(name)
  if (existsSync(join(repoDir, '.git'))) return repoDir
  if (!existsSync(repoDir)) mkdirSync(repoDir, { recursive: true })

  if (gitDir && gitRef) {
    if (!existsSync(gitDir)) throw new Error(`Git repository not found: ${gitDir}`)
    await execAsync('git init', { cwd: repoDir, timeout: 10000 })
    // Fetching directly into `refs/heads/main` is refused when this machine's
    // Git defaults a new repository's unborn HEAD to main: Git treats it as the
    // checked-out branch even before the first commit. Land the immutable seed
    // under a private ref first, then move main locally after the fetch ends.
    const seedRef = 'refs/tlda/adopted/HEAD'
    await execFileAsync('git', ['fetch', gitDir, `${gitRef}:${seedRef}`], { cwd: repoDir, timeout: 120000 })
    await execFileAsync('git', ['update-ref', 'refs/heads/main', seedRef], { cwd: repoDir, timeout: 5000 })
    await execAsync('git symbolic-ref HEAD refs/heads/main', { cwd: repoDir, timeout: 5000 })
    await execAsync('git reset --hard', { cwd: repoDir, timeout: 30000 })
  } else if (projectRepoPath) {
    if (!existsSync(join(projectRepoPath, '.git'))) {
      throw new Error(`Project repo has no .git: ${projectRepoPath}`)
    }
    if (!Array.isArray(paperScope) || paperScope.length === 0) {
      throw new Error('paperScope must be a non-empty list of paths')
    }
    await execFileAsync('git', ['clone', '--no-local', projectRepoPath, repoDir], { timeout: 120000 })
    // git-filter-repo refuses to run on a non-fresh clone by default.
    const pathArgs = paperScope.flatMap(p => ['--path', p])
    try {
      await execFileAsync('git-filter-repo', [...pathArgs, '--force'], { cwd: repoDir, timeout: 600000, maxBuffer: 50 * 1024 * 1024 })
    } catch (error) {
      if (isMissingCommandError(error, 'git-filter-repo')) throw missingToolchainError('git-filter-repo', 'git-filter-repo', error)
      throw error
    }
  } else {
    await execAsync('git init', { cwd: repoDir, timeout: 10000 })
  }

  await execAsync('git config user.email "tlda@local"', { cwd: repoDir, timeout: 5000 })
  await execAsync('git config user.name "tlda"', { cwd: repoDir, timeout: 5000 })
  // Nothing should keep fetching from the origin: a bundle is a temp file about
  // to be deleted, and the project repo is not upstream of the shadow.
  try {
    await execAsync('git remote remove origin', { cwd: repoDir, timeout: 5000 })
  } catch {
    // no origin to remove — git errors when the remote is absent, and absent is
    // the state we are trying to reach, so there is nothing to recover from.
  }

  writeShadowGuardFiles(repoDir, name)

  // A repo with no commit has no HEAD, and callers read HEAD. Only the
  // no-origin case needs this; a clone already has history. Two builders can
  // arrive together on a fresh cache: both add, one commits, the other's
  // commit lands on nothing — which is fine if and only if HEAD exists
  // afterwards, so the empty-commit failure is tolerated and verified
  // rather than thrown.
  const { stdout: head } = await execAsync('git rev-parse --verify HEAD 2>/dev/null || true', { cwd: repoDir, timeout: 5000 })
  if (!head.trim()) {
    await execAsync('git add .gitignore CLAUDE.md && (git commit -m "init" || true)', { cwd: repoDir, timeout: 10000 })
    const { stdout: headAfter } = await execAsync('git rev-parse --verify HEAD 2>/dev/null || true', { cwd: repoDir, timeout: 5000 })
    if (!headAfter.trim()) throw new Error(`Could not create the shadow initial commit in ${repoDir}`)
  }

  installShadowCommitGuard(repoDir)

  return repoDir
}

/**
 * Seed a project's shadow from an immutable history ref already pushed into
 * the project's canonical Git repository. The ref is already scoped to the
 * document graph, so this copies the history without filtering it again.
 */
export async function initShadowFromGitRef(name, gitDir, gitRef) {
  const repoDir = shadowRepoDir(name)
  if (existsSync(join(repoDir, '.git'))) {
    throw new Error(`Shadow repo already exists at ${repoDir} — rename or delete first`)
  }
  return await ensureShadowRepo(name, { gitDir, gitRef })
}

export async function initShadowFromProjectRepo(name, projectRepoPath, paperScope) {
  const repoDir = shadowRepoDir(name)
  if (existsSync(repoDir)) {
    throw new Error(`Shadow repo already exists at ${repoDir} — rename or delete first`)
  }
  return await ensureShadowRepo(name, { projectRepoPath, paperScope })
}

/**
 * Install the shadow repo's write guards: the ignore list, the DO-NOT-WRITE
 * marker, and the commit-msg hook that blocks direct agent commits.
 *
 * These used to be installed only by the blank `git init` path, so a shadow
 * created by cloning the project repo came up with no hook and no marker —
 * protection depended on which creation path happened to run. There is now one
 * creation path, and it installs them here.
 */
function writeShadowGuardFiles(repoDir, name) {
  writeFileSync(join(repoDir, '.gitignore'), GITIGNORE_CONTENT)

  const claudeMd = `# DO NOT WRITE HERE\n\nThis directory is a server-managed mirror of the paper's source files.\n\n**Do not commit changes here.** Write in your project directory instead\n(e.g. \`~/work/${name}/\`). Use the MCP \`push\`\ntool to send changes to the server.\n\nChanges committed directly here **do not trigger builds** and will be\n**overwritten by the next successful build**.\n\nOnly touch this repo if the build pipeline itself has broken badly and you\nare debugging the server infrastructure directly.\n`
  writeFileSync(join(repoDir, 'CLAUDE.md'), claudeMd)
}

/**
 * The commit-msg hook rejects any message that is not `Build at …`, so it must
 * go in AFTER the seed commit — installing it first makes it reject our own
 * `init`, which is how the first version of this refactor failed.
 */
function installShadowCommitGuard(repoDir) {
  const commitMsgHook = `#!/bin/sh\n# Block agent commits to shadow repo — only the server's commitSnapshot should write here.\nmsg=$(cat "$1")\nif ! echo "$msg" | grep -qE "^Build at "; then\n  echo "ERROR: Direct commits to this shadow repo are blocked." >&2\n  echo "Write your changes in your project source directory instead." >&2\n  echo "See CLAUDE.md in this repo for details." >&2\n  exit 1\nfi\n`
  writeFileSync(join(repoDir, '.git', 'hooks', 'commit-msg'), commitMsgHook, { mode: 0o755 })
  return repoDir
}

/**
 * Read the paper-scope set from output/relevant-files.json.
 * Returns paths relative to srcDir, or null if relevant-files.json doesn't
 * exist or yields no files inside srcDir (callers should treat as bootstrap).
 *
 * The set is whatever pdflatex actually opened during the build (via the
 * .fls recorder), augmented in writeRelevantFiles() with bibtex inputs
 * (.bib/.bst) and svg siblings of pdf figures. Build artifacts are
 * filtered here.
 */
const BUILD_ARTIFACT_RE = /\.(aux|log|toc|bbl|blg|bb|fls|fdb_latexmk|out|synctex\.gz|nav|snm|vrb|dvi|lof|lot|bcf|run\.xml)$/

export function isGeneratedSvgCompanionPdf(rel, root) {
  if (typeof rel !== 'string' || !rel.endsWith('.pdf')) return false
  return existsSync(join(root, rel.replace(/\.pdf$/, '.svg')))
}

export function readPaperScope(name) {
  return diagnosePaperScope(name).scope
}

/**
 * readPaperScope, plus WHY it came out empty.
 *
 * An empty scope means the build recorded no version at all. Every caller
 * before this got a bare `null`, indistinguishable from "nothing changed" —
 * so that failure had no surface anywhere. The reason string is what makes a
 * skipped snapshot reportable; see commitSnapshot and finalizeBuildVersion.
 */
export function diagnosePaperScope(name) {
  const relPath = join(outputDir(name), 'relevant-files.json')
  if (!existsSync(relPath)) {
    return { scope: null, reason: `the build declared no paper scope (${relPath} does not exist)` }
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(relPath, 'utf8'))
  } catch (e) {
    throw new Error(`paper scope is corrupt (${relPath}): ${e.message}`)
  }
  // Scope entries are project-relative — the same string here and on the
  // author's machine. We join against this server's mirror.
  const files = Array.isArray(parsed?.files) ? parsed.files : []
  const srcDir = sourceDir(name)
  const out = new Set()
  let absent = 0
  for (const rel of files) {
    if (typeof rel !== 'string' || !rel) continue
    if (BUILD_ARTIFACT_RE.test(rel)) continue
    if (isGeneratedSvgCompanionPdf(rel, srcDir)) continue
    if (!existsSync(join(srcDir, rel))) { absent++; continue }
    out.add(rel)
  }
  if (out.size === 0) {
    return {
      scope: null,
      reason: files.length === 0
        ? `the build declared an empty paper scope (${relPath} lists no files)`
        : `none of the ${files.length} declared paper file(s) exist under ${srcDir} (${absent} absent)`,
    }
  }
  return { scope: [...out].sort(), reason: null }
}

/**
 * Which files a revision versions. Git is asked, because git is the thing that
 * knows — a file is versioned here if it is versioned in the revision being
 * built, and nothing else decides.
 *
 * This replaced the "paper scope": the list a build wrote into
 * `relevant-files.json`, which was whatever pdflatex happened to OPEN during
 * that render. So a detail of how the render ran chose what history existed,
 * and anything the compiler did not open was silently never versioned. One
 * project's own root `.tex` was absent from all 736 of its recorded versions,
 * which made every one of them unopenable, and nothing anywhere reported it.
 *
 * No artifact filtering here either, for the same reason: git already knows
 * that `.synctex.gz` and `.bb` files are build output, because nobody added
 * them. A second opinion about that is a second thing to be wrong.
 */
async function versionedFiles(name, sourceRevision) {
  if (!sourceRevision) {
    return { scope: null, reason: 'no source revision was given to the snapshot, so git could not be asked what this build versions' }
  }
  const revision = await (await sourceLifecycleStore(name)).readRevision(sourceRevision)
  const files = revision?.manifest
  if (!Array.isArray(files) || files.length === 0) {
    return { scope: null, reason: `revision ${sourceRevision} carries no files in the source repository` }
  }
  return { scope: [...files].sort(), reason: null }
}

export async function readShadowSourceScope(name) {
  const out = new Set(readPaperScope(name) || [])
  const repoDir = shadowRepoDir(name)
  const srcDir = sourceDir(name)
  if (existsSync(join(repoDir, '.git'))) {
    const { stdout: commitsRaw } = await execAsync('git log --format=%H', { cwd: repoDir, timeout: 10000 })
    const commits = commitsRaw.split('\n').map(line => line.trim()).filter(Boolean)
    for (const commit of commits) {
      const { stdout: filesRaw } = await execFileAsync('git', ['ls-tree', '-rz', '--name-only', commit], { cwd: repoDir, timeout: 10000, maxBuffer: 50 * 1024 * 1024 })
      for (const rel of filesRaw.split('\0')) {
        if (!rel || rel === '.gitignore' || rel === 'CLAUDE.md') continue
        if (BUILD_ARTIFACT_RE.test(rel)) continue
        if (isGeneratedSvgCompanionPdf(rel, srcDir)) continue
        out.add(rel)
      }
    }
  }
  return out.size === 0 ? null : [...out].sort()
}

/**
 * Commit the revision's versioned files to the shadow repo.
 * Returns { hash, timestamp }.
 *
 * Which files: the ones git has in `sourceRevision`. See versionedFiles above
 * — nothing here selects a subset, and a build detail no longer decides what
 * history exists.
 *
 * Always returns an outcome, never null — the two ways to record nothing are
 * NOT the same event and callers must be able to tell them apart:
 *
 *   { status: 'committed', hash, timestamp }  a new version exists
 *   { status: 'unchanged' }                   correct: the source is identical
 *   { status: 'no-scope', reason }            a DEFECT: the build recorded no
 *                                             version, and the reason says why
 *
 * `no-scope` used to be a bare `null` that read exactly like `unchanged`, so a
 * build that versioned nothing was indistinguishable from one that had nothing
 * to version. That is how shadow commits froze for weeks after the 2026-06-14
 * persist-symlink migration without a single log line. Callers must report it.
 *
 * `forceEmpty` commits even when the tree is unchanged, with a message that
 * says the background drain completed. Only the end of a two-phase qmd
 * publication passes it: the visible unit's mid-queue commit already recorded
 * this source, and without the forced commit the end sentinel rewrite is a
 * same-hash no-op that strands the viewer on the intermediate state.
 */
/**
 * Stage the shadow tree, reporting what actually went wrong.
 *
 * `Command failed: git add -A` with empty stderr is what a timeout's SIGTERM
 * produces, and it is indistinguishable from a git error in the message — which
 * is how a 22.9 s staging operation read as a broken repository. A failure here
 * now says whether it was signalled, and carries git's own stderr when there is
 * any.
 */
async function stageEverything(repoDir) {
  try {
    await execAsync('git add -A', { cwd: repoDir })
  } catch (error) {
    const detail = error?.killed
      ? `terminated by ${error.signal || 'signal'} before it finished`
      : `exited ${error?.code ?? 'with no status'}`
    const stderr = String(error?.stderr || '').trim()
    throw new Error(
      `staging the version-history tree at ${repoDir} failed: git add -A ${detail}`
      + `${stderr ? `: ${stderr}` : ' and wrote nothing to stderr'}`,
    )
  }
}

const missing = error => {
  if (error?.code === 'ENOENT') return null
  throw error
}

// Same entry, as git would record it: a link with the same target, or a file
// with the same executable bit and the same bytes.
async function sameVersionedEntry(source, from, to) {
  const target = await lstatAsync(to).catch(missing)
  if (!target) return false
  if (source.isSymbolicLink()) return target.isSymbolicLink() && await readlinkAsync(from) === await readlinkAsync(to)
  if (!source.isFile() || !target.isFile() || source.size !== target.size) return false
  if (((source.mode ^ target.mode) & 0o111) !== 0) return false
  const [a, b] = await Promise.all([readFileAsync(from), readFileAsync(to)])
  return a.equals(b)
}

/**
 * Make `repoDir`'s tree (beside `.git` and `.gitignore`) hold exactly the
 * versioned files of `scope`, as `copyVersionedFiles` into an emptied tree
 * would, without rewriting files whose bytes are unchanged.
 *
 * Operating-system metadata (`._*`, `.DS_Store`) is never versioned, and a
 * file that vanishes between the listing and the copy (ENOENT) is skipped and
 * reported, not allowed to fail the whole build version at its last step.
 * Every stale path is removed before anything is written, so a link or file
 * left where the scope now needs a directory can never be written through.
 */
export async function syncVersionedFiles(scope, srcDir, repoDir) {
  const wanted = new Map()
  for (const rel of scope) if (!isOsMetadataPath(rel)) wanted.set(rel, null)
  // Directories the scope's files sit in. Kept as directories, never as links.
  const parents = new Set()
  for (const rel of wanted.keys()) {
    for (let at = rel.indexOf('/'); at !== -1; at = rel.indexOf('/', at + 1)) parents.add(rel.slice(0, at))
  }
  await Promise.all([...wanted.keys()].map(async rel => {
    wanted.set(rel, await lstatAsync(join(srcDir, rel)).catch(missing))
  }))
  const unchanged = new Set()
  async function prune(dir, prefix) {
    for (const entry of await readdirAsync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (!prefix && (entry.name === '.git' || entry.name === '.gitignore')) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory() && parents.has(rel)) {
        await prune(path, rel)
        continue
      }
      const source = wanted.get(rel)
      if (source && await sameVersionedEntry(source, join(srcDir, rel), path)) {
        unchanged.add(rel)
        continue
      }
      await rmAsync(path, { recursive: true, force: true })
    }
  }
  await prune(repoDir, '')
  const skipped = []
  await Promise.all([...wanted].map(async ([rel, source]) => {
    if (unchanged.has(rel)) return
    if (!source) { skipped.push(rel); return }
    const to = join(repoDir, rel)
    mkdirSync(dirname(to), { recursive: true })
    try {
      await cpAsync(join(srcDir, rel), to, { recursive: true, verbatimSymlinks: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      skipped.push(rel)
    }
  }))
  return { skipped: skipped.sort() }
}

export async function commitSnapshot(name, sourceRevision = null, { forceEmpty = false, snapshotSourceDir = null, expectedHistoryHead } = {}) {
  // The two halves are rooted DIFFERENTLY and that is deliberate, so nobody
  // "corrects" one to match the other:
  //
  //   repoDir  liveProjectDir  — the shadow is durable and outlives the build
  //   srcDir   projectDir      — the INSTANCE, which is the point: it holds the
  //                              bytes this build actually rendered from
  //
  // Snapshotting the live `source/` instead would race the publish swap and
  // could version content the build never saw.
  const repoDir = shadowRepoDir(name)
  const srcDir = snapshotSourceDir ?? sourceDir(name)

  if (!existsSync(srcDir)) {
    throw new Error(`Source directory not found: ${srcDir}`)
  }

  // One creation function, whatever the origin. Refusing to create one here was
  // measured on a real build and it is wrong: a locally-linked project has no
  // source git repo ON THE SERVER, so its shadow can only ever come from this
  // call. Refusing means such a project records no versions at all — and that is
  // every locally linked project. Their `Build at …` versions exist BECAUSE this
  // path creates a shadow when there is nothing to seed from.
  await ensureShadowRepo(name)

  const { scope, reason } = await versionedFiles(name, sourceRevision)
  if (!scope) {
    return { status: 'no-scope', reason }
  }

  const project = await readProject(name)
  return withSnapshotLock(repoDir, async () => {
    if (expectedHistoryHead !== undefined) {
      const { stdout } = await execAsync('git rev-parse HEAD', { cwd: repoDir, timeout: 5000 })
      if (stdout.trim() !== expectedHistoryHead) {
        throw new Error(`History tip changed before recording ${name}: expected ${expectedHistoryHead}, found ${stdout.trim()}`)
      }
    }
    if (owningFormat(project) === 'markdown') {
      const { stdout } = await execAsync('git ls-tree -rz --name-only HEAD', { cwd: repoDir, timeout: 10000 })
      const previousFiles = stdout.split('\0').filter(rel => rel && rel !== '.gitignore' && rel !== 'CLAUDE.md')
      const mainFile = firstDeclaredRoot(project, 'markdown') || 'index.md'
      const previousProjection = await markdownVersionTriggerProjection({ root: repoDir, mainFile, files: previousFiles })
      const currentProjection = await markdownVersionTriggerProjection({ root: srcDir, mainFile, files: scope })
      if (
        previousProjection.length > 0 &&
        JSON.stringify(previousProjection) === JSON.stringify(currentProjection)
      ) {
        return { status: 'volatile-only' }
      }
    }

    // Make the shadow tree exactly the scope's bytes. Files whose bytes did not
    // change are left in place, so `git add -A` below reads their stat cache
    // instead of hashing every file again: deleting and re-copying the whole
    // tree on every build made each version re-hash the project.
    const { skipped } = await syncVersionedFiles(scope, srcDir, repoDir)
    if (skipped.length) {
      console.warn(`[shadow-repo] ${name}: ${skipped.length} file(s) vanished before they could be versioned and were skipped: ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', …' : ''}`)
    }

    // Step 3: stage all changes (additions, modifications, deletions).
    //
    // NO TIME LIMIT ON THIS ONE, measured rather than assumed. The 10 000 ms it
    // carried killed a PROGRESSING `git add` on a real book: 445 files, 203 MB,
    // 22.9 s to completion. The failure arrived as `Command failed: git add -A`
    // with empty stderr, and the exact invocation reproduces that signature with
    // `killed: true, signal: SIGTERM` — a SIGTERM from the timeout, not a git
    // error. A larger fixed number is the same defect further out, since the cost
    // is proportional to the project.
    //
    // The caller's cancellation and serialization still bound this: the build
    // queue holds a stall watchdog and a time budget, so an actually wedged
    // `git add` is caught there rather than by a limit that cannot tell slow
    // from stuck. Its neighbours keep their limits — measured on the same tree,
    // `git status --porcelain` takes 202 ms of its 5 000 and the commit 789 ms,
    // so only this one was over budget.
    await stageEverything(repoDir)

    // Nothing changed? Don't make an empty commit — unless the caller is
    // closing a two-phase publication (see forceEmpty above), in which case
    // the empty commit is the record of the drain completing.
    const { stdout: status } = await execAsync('git status --porcelain', { cwd: repoDir, timeout: 5000 })
    const empty = !status.trim()
    if (empty && !forceEmpty) return { status: 'unchanged' }

    const timestamp = new Date().toISOString()
    const message = empty
      ? `Build at ${timestamp} (background drain complete)`
      : `Build at ${timestamp}`
    await execFileAsync('git', ['commit', ...(empty ? ['--allow-empty'] : []), '-m', message], { cwd: repoDir, timeout: 15000, maxBuffer: 50 * 1024 * 1024 })

    const { stdout: hash } = await execAsync('git rev-parse HEAD', { cwd: repoDir, timeout: 5000 })
    return { status: 'committed', hash: hash.trim(), timestamp, ...(empty ? { empty: true } : {}) }
  })
}

/**
 * Serialize one shadow repo's clear-to-commit section across processes.
 *
 * WHY THIS EXISTS. Two builds of the same project can reach the snapshot
 * together — nothing serializes same-project builds, the executor forks a
 * worker per job, and a superseded build still snapshots before it learns
 * it lost. Two clear-and-copy loops on one worktree collide three ways,
 * measured 2026-09-29 when a three-commit burst killed the course build
 * four times: `cp` creates each destination non-atomically, so two copies
 * to one directory race `EEXIST mkdir` (the only directory-valued
 * destinations are materialized links-to-directories, which is why the
 * error always named `figs` or `chapters/data`); the clear's `rm` races
 * the other's copy into `ENOTEMPTY`; and a `git add` interleaved with the
 * other's clear commits a torn tree with no error at all. One writer at a
 * time removes all three.
 *
 * The lock is a directory under the shadow `.git`, so the clear preserves
 * it (it only removes non-`.git` entries) and git never stages it.
 * `stale` bounds a killed holder: a worker cancelled mid-snapshot leaves
 * its lock, the next waiter reclaims it, and the clear that opens every
 * holder's section discards whatever the dead one left behind. A holder
 * whose lock is stolen while it still runs throws rather than committing
 * a tree it no longer owns.
 */
async function withSnapshotLock(repoDir, fn) {
  let release = null
  let compromisedError = null
  try {
    release = await lockfile.lock(join(repoDir, '.git', 'snapshot'), {
      realpath: false,
      stale: 120000,
      update: 15000,
      retries: { retries: 80, minTimeout: 250, maxTimeout: 2000 },
      onCompromised: (err) => { compromisedError = err },
    })
  } catch (e) {
    throw new Error(`Could not acquire the shadow snapshot lock for ${repoDir}: ${e.message}`)
  }
  try {
    const result = await fn()
    if (compromisedError) throw compromisedError
    return result
  } finally {
    if (release) {
      try {
        await release()
      } catch {
        // The lock already went — stolen or removed under us. The stale
        // window reclaims it; failing a committed snapshot over lock
        // hygiene would be the worse outcome.
      }
    }
  }
}

/**
 * Return the current shadow HEAD version, or null if the shadow repo has no
 * committed version yet.
 */
export async function currentVersion(name) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return null

  try {
    const { stdout } = await execAsync(
      'git log --format="%H %at %s" -n 1',
      { cwd: repoDir, timeout: 10000 },
    )
    if (!stdout.trim()) return null

    const [hash, unixTime, ...msgParts] = stdout.trim().split(' ')
    return {
      hash,
      timestamp: parseInt(unixTime, 10) * 1000,
      message: msgParts.join(' '),
    }
  } catch {
    return null
  }
}

/**
 * Find the active version at a given time (latest commit before that time).
 * time can be ISO string, unix ms, or relative like "20 minutes ago".
 */
export async function versionAt(name, time) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return null

  // Normalize time
  let beforeArg
  if (typeof time === 'number') {
    beforeArg = new Date(time).toISOString()
  } else if (typeof time === 'string') {
    // Could be ISO string or relative like "20 minutes ago"
    beforeArg = time
  } else {
    throw new Error('time must be a number (unix ms) or string')
  }

  try {
    const { stdout } = await execFileAsync(
      'git', ['log', '--format=%H %at %s', `--before=${beforeArg}`, '-n', '1'],
      { cwd: repoDir, timeout: 10000 },
    )
    if (!stdout.trim()) return null

    const [hash, unixTime, ...msgParts] = stdout.trim().split(' ')
    return {
      hash,
      timestamp: parseInt(unixTime, 10) * 1000,
      message: msgParts.join(' '),
    }
  } catch {
    return null
  }
}

/**
 * Get the oldest and newest build timestamps. Used to set the time-axis
 * range for the history scrubber without transferring the full version list.
 */
export async function getTimeBounds(name) {
  const versions = await listRenderableVersions(name)
  if (!versions.length) return null
  return { newest: versionRef(versions[0]), oldest: versionRef(versions.at(-1)) }
}

function versionRef(version) {
  return version ? { hash: version.hash, timestamp: version.timestamp } : null
}

/**
 * Get the build immediately adjacent to a known hash.
 * Follow the same newest-first order as the history list. Build times can
 * coincide or run backwards, so a timestamp cannot identify a neighbor.
 * Returns null if already at the boundary.
 */
export async function adjacentVersion(name, hash, dir) {
  if (typeof hash !== 'string' || !/^[0-9a-f]{7,40}$/i.test(hash)) return null
  const versions = await listRenderableVersions(name)
  const prefix = hash.toLowerCase()
  const matches = v => v.hash.startsWith(prefix)
  const index = versions.findIndex(matches)
  if (index < 0 || (prefix.length < 40 && versions.findLastIndex(matches) !== index)) return null
  return versionRef(versions[index + (dir === 'older' ? 1 : -1)])
}

/**
 * The revisions of the source from before the project's first build, newest
 * first: what its authors committed before it was in tlda. Only those that have
 * one of its documents, under today's name or a former one. The app's own
 * commits are not versions anybody made.
 */
async function revisionsBefore(name, firstBuild) {
  if (!hasSourceHistory(name)) return []
  const targets = ((await readProject(name))?.targets ?? []).filter(target => target?.mainFile)
  const git = await (await sourceLifecycleStore(name)).gitRepository(), head = await git.head(name)
  if (!head || !targets.length) return []
  const { stdout } = await execFileAsync('git', ['--git-dir', git.gitDir, 'log', '--format=%H %at %s', head], { timeout: 15000, maxBuffer: 50 * 1024 * 1024 })
  const revisions = stdout.split('\n').filter(Boolean).map(line => {
    const [hash, seconds, ...subject] = line.split(' ')
    return { hash, timestamp: Number(seconds) * 1000, message: subject.join(' ') }
  }).filter(({ timestamp, message }) => timestamp < firstBuild && !/^tlda /.test(message))
  if (!revisions.length) return []
  const mainFiles = [...new Set(targets.map(target => target.mainFile))]
  const paths = [...new Set([...mainFiles, ...await formerRootNames(name, mainFiles)])].filter(path => !path.includes('\n'))
  const types = (await gitBatch(git.gitDir, ['cat-file', '--batch-check=%(objecttype)'], revisions.flatMap(({ hash }) => paths.map(path => `${hash}:${path}\n`)).join(''))).split('\n')
  return revisions.filter((_, i) => paths.some((_, j) => types[i * paths.length + j] === 'blob'))
}

/**
 * Every version, small enough to send whole: 40 characters and a time for each,
 * newest first, in the order the history list has them. The builds, and then
 * what there was before the first. `times` holds seconds, each as the
 * difference from the one before it.
 */
export async function versionIndex(name) {
  const builds = await listRenderableVersions(name)
  // A history that can't be read takes nothing away from the builds.
  const earlier = !builds.length ? [] : await revisionsBefore(name, Math.min(...builds.map(build => build.timestamp))).catch(error => {
    console.warn(`[history] What ${name} was before its first build could not be read: ${error.message}`)
    return []
  })
  const versions = [...builds, ...earlier]
  let last = 0
  const times = versions.map(({ timestamp }) => { const seconds = timestamp / 1000, step = seconds - last; last = seconds; return step })
  // Tabs opened before 28 December 2026 expect `names` here, and break without
  // it. Take it out in the next release.
  return { hashes: versions.map(version => version.hash).join(''), times, names: [] }
}

async function gitBatch(cwd, args, input) {
  const run = execFileAsync('git', args, { cwd, timeout: 15000, maxBuffer: 50 * 1024 * 1024 })
  const [result] = await Promise.all([run, pipeline([input], run.child.stdin)])
  return result.stdout
}

// listVersions carries only subjects. Read the full messages for the exceptions
// in one pass per repository, including accepted revisions off the current head.
async function commitsWithBuildTree(repo, hashes) {
  const named = new Set()
  if (!hashes.length) return named
  const stdout = await gitBatch(repo, ['log', '--no-walk', '--ignore-missing', '--stdin', '-z', '--format=%H%x00%B'],
    hashes.join('\n') + '\n')
  const fields = stdout.split('\0')
  for (let i = 0; i + 1 < fields.length; i += 2) {
    try {
      if (parseBuildTreeTrailer(fields[i + 1])) named.add(fields[i])
    } catch (error) {
      // One malformed trailer cannot establish a build tree for that commit.
      console.warn(`[history] Cannot identify the build tree for ${fields[i]}. ${error.message}`)
    }
  }
  return named
}

function versionOrigins(row) {
  return [...(row.priorVersionOrigins || []), committedVersionOrigin(row)].filter(Boolean)
}

// The scrubber, bounds and arrows must agree even when the imported history
// predates the document, or a root briefly disappeared between two builds.
export async function listRenderableVersions(name) {
  const project = await readProject(name)
  const liveTargets = Array.isArray(project?.targets) ? project.targets.filter(t => t?.mainFile) : []
  const versions = await listVersions(name, { limit: null })
  if (!liveTargets.length || !versions.length) return versions

  const mainFiles = [...new Set(liveTargets.map(t => t.mainFile))]
  const formerNames = await formerRootNames(name, mainFiles)
  const paths = [...new Set([...mainFiles, ...formerNames])]
  const repo = shadowRepoDir(name)
  const queries = versions.flatMap(({ hash }) => paths.map(path => `${hash}:${path}\0`))
  // Missing paths are echoed back. If a filename contains a newline, use
  // NULs for the replies too so it cannot shift the following results.
  const multiline = paths.some(path => path.includes('\n'))
  const output = await gitBatch(repo, ['cat-file', '--batch-check=%(objecttype)', multiline ? '-Z' : '-z'], queries.join(''))
  const types = output.split(multiline ? '\0' : '\n')
  const missing = new Set()
  for (const [i, version] of versions.entries()) {
    if (!paths.some((_, j) => types[i * paths.length + j] === 'blob')) missing.add(version.hash)
  }
  if (!missing.size) return versions

  // A rootless projection can still render from a named build tree. As in
  // historicalRenderInput, only the producing admission can name that tree.
  for (const hash of await commitsWithBuildTree(repo, [...missing])) missing.delete(hash)
  if (missing.size && hasSourceHistory(name)) {
    const lifecycle = await sourceLifecycleStore(name, { existingProject: project })
    const sources = new Map()
    for (const row of lifecycle.listRevisionLifecycles(name)) {
      for (const { shadowVersion } of versionOrigins(row)) {
        if (!missing.has(shadowVersion)) continue
        // More than one origin leaves the producing build unresolved.
        sources.set(shadowVersion, sources.has(shadowVersion) ? null : row.sourceRevision)
      }
    }
    if (sources.size) {
      const git = await lifecycle.gitRepository()
      const named = await commitsWithBuildTree(git.gitDir, [...sources.values()].filter(Boolean))
      for (const [hash, source] of sources) if (named.has(source)) missing.delete(hash)
    }
  }
  return versions.filter(v => !missing.has(v.hash))
}

/**
 * List recent commits. Returns [{hash, timestamp, message}].
 */
export async function listVersions(name, { limit = 20, before = null } = {}) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return []

  try {
    const args = ['log', '--format=%H %at %s']
    if (limit !== null) args.push('-n', String(limit))
    if (before !== null) {
      if (typeof before !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(before)) return []
      await execFileAsync('git', ['merge-base', '--is-ancestor', before, 'HEAD'], { cwd: repoDir, timeout: 5000 })
      args.push(`${before}^`, '--')
    }
    const { stdout } = await execFileAsync('git', args, {
      cwd: repoDir, timeout: 10000, maxBuffer: 50 * 1024 * 1024,
    })
    return stdout.trim().split('\n').filter(Boolean).map(line => {
      const [hash, unixTime, ...msgParts] = line.split(' ')
      return {
        hash,
        timestamp: parseInt(unixTime, 10) * 1000,
        message: msgParts.join(' '),
      }
    }).filter(v => v.message !== 'init')  // Skip the init commit
  } catch {
    return []
  }
}

/**
 * When one build happened, in epoch milliseconds. Null if the ref is unknown.
 *
 * The bridge needs the EARLIER endpoint's own time to bound its provenance
 * window, and that build is deliberately not in `listVersionRange`'s output.
 */
export async function versionTimestamp(name, ref) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return null
  if (!/^[0-9a-f]{7,40}$/i.test(ref)) return null
  try {
    const { stdout } = await execFileAsync('git', ['log', '-1', '--format=%at', ref], { cwd: repoDir, timeout: 5000 })
    const seconds = parseInt(stdout.trim(), 10)
    return Number.isFinite(seconds) ? seconds * 1000 : null
  } catch {
    return null
  }
}

/**
 * List the builds between two refs, oldest first, with the files each changed.
 *
 * This is the bridge's range question, and it is a different question from
 * `listVersions`: that one walks back by count and returns version identities,
 * without the file changes between two versions.
 *
 * `from` is exclusive and `to` is inclusive -- the same convention as
 * `git log from..to` -- because `from` is a version the reader already has in
 * front of them in the left column. Its own changes are not part of what
 * happened between the two.
 *
 * Paths are project-relative, as the shadow repo stores them.
 */
export async function listVersionRange(name, from, to) {
  const repoDir = shadowRepoDir(name)
  if (!existsSync(join(repoDir, '.git'))) return []
  if (!/^[0-9a-f]{7,40}$/i.test(from) || !/^[0-9a-f]{7,40}$/i.test(to)) {
    throw new Error('from and to must be Git commit hashes')
  }

  // One call for the whole range, with the patch as well as the file list.
  // A build's PATCH is what says what it did, and the card is named for that;
  // a per-build `git diff` would be one invocation per build and a range over
  // a busy week is hundreds.
  //
  // Two separators, because the header and the body have to come apart
  // reliably: \x1e starts a commit, \x1f ends its header line. A commit
  // subject cannot contain either.
  //
  // `-U1` keeps one line of context. Zero context makes a pure insertion
  // indistinguishable from a replacement at the hunk boundary; more context
  // puts unchanged prose into the excerpt a person reads.
  // `-p` alone, NOT with `--name-only`. `--name-only` SUPPRESSES the patch --
  // measured on a real range: zero `diff --git` lines with it, eight without,
  // so every build summarised to "no textual change" while the history plainly
  // had changes in it. The file list comes out of the patch's own headers
  // instead, which is one source for both rather than two that can disagree.
  const { stdout } = await execFileAsync(
    'git', ['log', '--reverse', '-p', '-U1', '--format=%x1e%H %at %s%x1f', `${from}..${to}`],
    { cwd: repoDir, timeout: 30000, maxBuffer: 64 * 1024 * 1024 },
  )

  return stdout.split('\x1e').filter(chunk => chunk.trim()).map(chunk => {
    const [header, body = ''] = chunk.split('\x1f')
    const [hash, unixTime, ...msgParts] = header.trim().split(' ')
    const diffAt = body.indexOf('diff --git')
    const patch = diffAt === -1 ? '' : body.slice(diffAt)
    // Files named by the patch itself. A commit that changed nothing textual
    // has no patch and therefore no files, which is the same answer the name
    // list gave and one fewer thing that can disagree with the change summary.
    const files = [...patch.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)].map(match => match[1])
    return {
      hash,
      timestamp: parseInt(unixTime, 10) * 1000,
      message: msgParts.join(' '),
      files: [...new Set(files)],
      patch,
    }
  }).filter(v => v.message !== 'init')
}

/** True only when git reads this repository and finds `ref` as a commit. */
async function repoHasCommit(repoDir, ref) {
  if (String(ref).startsWith('-')) return false // an option, not a commit
  try {
    await execFileAsync('git', ['-C', repoDir, 'cat-file', '-e', `${ref}^{commit}`], { timeout: 10000 })
    return true
  } catch {
    return false
  }
}

/**
 * Which repository holds a historical version of this project.
 *
 * **This is how far into the past the viewer can see.** Every historical
 * artifact -- the compare column's rendered pages, its measured page counts,
 * its SyncTeX lookup, and the old side of Show diff -- is
 * extracted by `checkoutSource` below, so whichever repository that function
 * reads is the whole of the comparison's reach.
 *
 * The shadow repo is a record of builds, and a project's builds begin when it
 * was linked, not when its writing did. On `bregman-duality` the shadow
 * history reaches 2026-10-31 while the accepted source history reaches April,
 * so a manuscript revision from August was unreachable -- not because the
 * viewer lacked a way to draw the comparison, but because this lookup was
 * pointed at one of the two repositories.
 *
 * Asked in this order rather than assumed, so a ref the shadow repo holds is
 * still read from the shadow repo exactly as before: that tree is the bytes a
 * build actually rendered from, which an accepted revision's tree need not be.
 *
 * Throws naming both repositories and which answer each gave. A caller that
 * cannot find a version needs to know where it was looked for.
 */
export async function historicalRepoDir(name, ref) {
  const shadowDir = shadowRepoDir(name)
  const shadowPresent = existsSync(join(shadowDir, '.git'))
  if (shadowPresent && await repoHasCommit(shadowDir, ref)) return shadowDir

  let sourceGitDir
  try {
    sourceGitDir = (await (await sourceLifecycleStore(name)).gitRepository()).gitDir
  } catch (error) {
    throw new Error(
      `No version ${ref} for ${name}: the build history at ${shadowDir} ` +
      `${shadowPresent ? 'does not contain it' : 'does not exist'}, and its accepted ` +
      `source history could not be opened (${error.message})`,
    )
  }
  if (await repoHasCommit(sourceGitDir, ref)) return sourceGitDir

  throw new Error(
    `No version ${ref} for ${name}: not in the build history at ${shadowDir} ` +
    `(${shadowPresent ? 'read, ref absent' : 'absent'}), and not in the accepted ` +
    `source history at ${sourceGitDir}`,
  )
}

// gitRepository() would initialize a new bare repository on a history read.
function hasSourceHistory(name) {
  return existsSync(join(liveProjectDir(name), '.source-lifecycle', 'git', 'HEAD'))
}

async function formerRootNames(name, mainFiles) {
  if (!hasSourceHistory(name)) return []
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const head = await git.head(name)
  if (!head) return []

  // --follow takes one path and must start where the current name exists.
  const former = []
  for (const mainFile of mainFiles) {
    const { stdout } = await execFileAsync(
      'git', ['--git-dir', git.gitDir, '--literal-pathspecs', 'log', '--follow', '--diff-filter=R', '--name-status', '-z', '--format=', head, '--', mainFile],
      { timeout: 15000, maxBuffer: 50 * 1024 * 1024 },
    )
    // Each rename is a status, old path and new path, newest rename first.
    const fields = stdout.split('\0')
    for (let i = 0; i + 2 < fields.length; i += 3) former.push(fields[i + 1])
  }
  return former
}

/**
 * Which file was this document's root at a historical version.
 *
 * **A document that was renamed becomes unreadable in its own history without
 * this.** The historical compile is handed the project's *current* `mainFile`,
 * so at any revision older than a rename that file does not exist, latexmk
 * reports `Could not find file 'main.tex'`, and the viewer shows `Shadow
 * unavailable` with an empty compare column -- while the manuscript sits in
 * the checked-out tree the whole time under its former name. Measured on
 * `bregman-duality`, whose `main.tex` was carried in from
 * `bregman-lower-bound.tex` on 30 October: every revision before that, back to
 * 9 April, rendered nothing.
 *
 * Asked, not guessed. The tree is already checked out, so the first question
 * is whether today's root is simply there -- true for every revision after the
 * rename, and no git call. Only when it is absent does this walk the rename
 * chain git itself reports for that path, and the name it picks still has to
 * exist in the tree before it is used.
 *
 * No similarity threshold, and deliberately so. Rename *detection* compares
 * contents and needs a cutoff: across this rename plus the edits that followed
 * it the two files are 35% similar, under git's 50% default, so a detector
 * would miss it and a lowered cutoff would be a number nobody can justify.
 * Asking which of the document's own former names is present asks a question
 * with one answer. Measured over all 2,256 revisions of `bregman-duality`:
 * 2,255 carry exactly one of the two names, none carries both, and the one
 * carrying neither is an empty tree with no document to render at all.
 */
export async function historicalMainFile(name, version, mainFile, srcDir) {
  if (existsSync(join(srcDir, mainFile))) return mainFile

  const tried = [mainFile]
  let renames
  try {
    renames = await formerRootNames(name, [mainFile])
  } catch (error) {
    throw new Error(
      `Cannot resolve the document root for ${name}@${version}: ${mainFile} is not in that revision, ` +
      `and its earlier names could not be read from the accepted source history (${error.message})`,
    )
  }

  for (const former of renames) {
    tried.push(former)
    if (existsSync(join(srcDir, former))) return former
  }

  throw Object.assign(new Error(
    `No document root in ${name}@${version}: tried ${tried.join(', ')}, and the extracted tree holds none of them. ` +
    `It carries ${readdirSync(srcDir).length} top-level entries.`,
  ), { code: 'HISTORICAL_DOCUMENT_ABSENT' })
}

/**
 * Get the source files at a given ref. Extracts via git archive into a temp dir.
 * Returns the temp dir path. Caller is responsible for cleanup.
 *
 * The ref may name a build in the shadow repo or a revision in the project's
 * accepted source history; see `historicalRepoDir`.
 */
export async function checkoutSource(name, ref) {
  const repoDir = await historicalRepoDir(name, ref)

  return extractHistoricalTree(name, repoDir, ref)
}

// Re-admitting a revision replaces its previous version phase. An unchanged
// rebuild can prove the saved snapshot is complete, but cannot identify who
// produced it. Directory object IDs include the entire subtree and its modes.
async function matchesReusedBuild(lifecycle, row, repoDir, revision) {
  const git = await lifecycle.gitRepository()
  const meta = await git.readCommitMeta(row.sourceRevision)
  const input = meta && parseBuildTreeTrailer(meta.message)
  if (!input) return false
  const tree = async (cwd, ref) => (await execFileAsync('git',
    ['-c', 'core.quotePath=true', 'ls-tree', ref], { cwd, timeout: 10000 })).stdout
  const snapshot = await tree(repoDir, revision)
  const build = await tree(git.gitDir, input)
  // Only the shadow repository's own generated ignore file may be extra.
  const ignore = createHash('sha1').update(`blob ${Buffer.byteLength(GITIGNORE_CONTENT)}\0${GITIGNORE_CONTENT}`).digest('hex')
  return snapshot === build || snapshot.replace(`100644 blob ${ignore}\t.gitignore\n`, '') === build
}

// Rendering may require a fuller tree than the version's own projection.
// Restore/revert continue to extract the selected revision itself.
export async function historicalRenderInput(name, ref) {
  if (!/^[a-f0-9]{7,40}$/i.test(ref)) throw new Error(`Invalid historical version: ${ref}`)
  const repoDir = await historicalRepoDir(name, ref)
  const { stdout } = await execFileAsync('git', ['show', '-s', '--format=%H%n%at%n%B', ref], { cwd: repoDir })
  const newline = stdout.indexOf('\n')
  const revision = stdout.slice(0, newline)
  const dateEnd = stdout.indexOf('\n', newline + 1)
  const timestamp = Number(stdout.slice(newline + 1, dateEnd)) * 1000
  let named = parseBuildTreeTrailer(stdout.slice(dateEnd + 1))
  let sourceRevision = revision
  let producerAcceptSeq
  if (!named && repoDir === shadowRepoDir(name)) {
    const lifecycle = await sourceLifecycleStore(name)
    const lifecycles = lifecycle.listRevisionLifecycles(name)
    const rows = lifecycles.filter(row =>
      row.version?.state === 'versioned' && row.version.result?.shadowVersion === revision)
    const origins = lifecycles.flatMap(row => versionOrigins(row)
      .filter(origin => origin.shadowVersion === revision)
      .map(origin => ({ sourceRevision: row.sourceRevision, acceptSeq: origin.acceptSeq })))
    if (rows.length || origins.length) {
      if (origins.length !== 1) {
        if (!origins.length && rows.length === 1 && rows[0].version.result.disposition === 'unchanged'
          && await matchesReusedBuild(lifecycle, rows[0], repoDir, revision)) {
          return { revision, repoDir, input: revision, named: false, timestamp }
        }
        throw new Error(`Historical version ${revision}: producing build unresolved (${origins.length} originating version records, ${rows.length} matching records)`)
      }
      producerAcceptSeq = origins[0].acceptSeq
      sourceRevision = origins[0].sourceRevision
      const git = await lifecycle.gitRepository()
      const meta = await git.readCommitMeta(sourceRevision)
      if (!meta) throw new Error(`Historical version ${revision}: accepted revision ${sourceRevision} unavailable`)
      named = parseBuildTreeTrailer(meta.message)
      if (!named) {
        throw new Error(`Historical version ${revision}: its originating accepted revision ${sourceRevision} does not name a Tlda-Build-Tree. The producing render input is unresolved.`)
      }
    }
  }
  // Older ordinary snapshots remain inspectable as recorded. Their projection
  // cannot prove that an absent file was absent from the producing build.
  if (!named) return { revision, repoDir, input: revision, named: false, timestamp }
  try {
    const inputRepo = await historicalRepoDir(name, named)
    return { revision, sourceRevision, ...(producerAcceptSeq && { producerAcceptSeq }), repoDir: inputRepo, input: named, named: true, timestamp }
  } catch (cause) {
    throw new Error(`Historical version ${revision} names unavailable Tlda-Build-Tree ${named}: ${cause.message}`, { cause })
  }
}

export async function checkoutHistoricalRenderInput(name, ref, onInput) {
  const selected = await historicalRenderInput(name, ref)
  onInput?.(selected)
  const { repoDir, input } = selected
  return extractHistoricalTree(name, repoDir, input)
}

async function extractHistoricalTree(name, repoDir, ref) {
  const tmpDir = await mkdtemp(join(tmpdir(), `tlda-shadow-${name}-${ref.slice(0, 7)}-`))
  try {
    // tar can accept a complete stream even when git reports a late failure.
    // Prefer the producer's status when both stages fail.
    await execFileAsync('/bin/bash', ['-c', [
      'git -C "$1" archive "$2" | tar x -C "$3"',
      'status=("${PIPESTATUS[@]}")',
      'if (( status[0] != 0 )); then exit "${status[0]}"; fi',
      'exit "${status[1]}"',
    ].join('\n'), 'extract-historical-tree', repoDir, ref, tmpDir], { timeout: 30000 })
  } catch (error) {
    // Creation failure must not litter: the caller never receives the path,
    // so nothing else can release it.
    await rmAsync(tmpDir, { recursive: true, force: true })
    throw error
  }

  return tmpDir
}

const MAX_CACHE_BYTES = DEFAULT_SHADOW_CACHE_MAX_BYTES  // ~100 MB

function historyDir(name) {
  return join(projectDir(name), 'history')
}

function fileHash(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/**
 * Cache the SVGs for this version.
 * 1. Copy SVGs from output/ into history/{hash7}/
 * 2. Compare each SVG against the previous cached version using file hash
 * 3. If identical, replace the OLDER version's file with a forward-pointing symlink to the newer one
 * 4. Prune old cached versions to stay under ~20 MB
 */
export async function cacheSvgSnapshot(name, commitHash) {
  const outDir = outputDir(name)
  if (!existsSync(outDir)) return

  const svgs = readdirSync(outDir).filter(f => /page-\d+\.svg$/.test(f))
  if (svgs.length === 0) return

  const hash7 = commitHash.slice(0, 7)
  const histDir = historyDir(name)
  const cacheDir = join(histDir, `shadow-${hash7}`)
  mkdirSync(cacheDir, { recursive: true })

  // Copy current SVGs into cache dir
  for (const svg of svgs) {
    copyFileSync(join(outDir, svg), join(cacheDir, svg))
  }

  // Find the most recent previously-cached shadow version (not this one)
  const allCached = readdirSync(histDir)
    .filter(d => d.startsWith('shadow-') && d !== `shadow-${hash7}`)
    .sort()  // lexicographic sort of hash prefixes; we just need any previous one

  if (allCached.length > 0) {
    const prevDir = join(histDir, allCached[allCached.length - 1])

    // For each SVG, compare against the previous version
    for (const svg of svgs) {
      const prevFile = join(prevDir, svg)
      const newFile = join(cacheDir, svg)

      // Skip if prev doesn't exist or is already a symlink
      if (!existsSync(prevFile)) continue
      try {
        const prevStat = lstatSync(prevFile)
        if (prevStat.isSymbolicLink()) continue
      } catch { continue }

      // Compare content hashes
      const prevHash = fileHash(prevFile)
      const newHash = fileHash(newFile)

      if (prevHash === newHash) {
        // Replace the OLDER version's file with a forward-pointing symlink to the newer one
        const relPath = relative(prevDir, newFile)
        rmSync(prevFile)
        symlinkSync(relPath, prevFile)
      }
    }
  }

  // Prune old cached versions to stay under ~20 MB
  pruneShadowCache(name)
}

/**
 * Calculate total size of shadow cache (follows symlinks = false, counts real files only).
 */
function shadowCacheSize(name) {
  const histDir = historyDir(name)
  if (!existsSync(histDir)) return 0

  let total = 0
  const dirs = readdirSync(histDir).filter(d => d.startsWith('shadow-'))
  for (const dir of dirs) {
    const dirPath = join(histDir, dir)
    try {
      for (const file of readdirSync(dirPath)) {
        const filePath = join(dirPath, file)
        const st = lstatSync(filePath)
        if (st.isFile() && !st.isSymbolicLink()) {
          total += st.size
        }
      }
    } catch { /* skip broken dirs */ }
  }
  return total
}

/**
 * Prune oldest unreferenced shadow cache dirs until under MAX_CACHE_BYTES.
 * Evicting old dirs is safe because symlinks point forward (old → new), AND
 * any shadow dir referenced by a lecture recording (directly or via a forward
 * symlink) is unconditionally preserved.
 */
export function pruneShadowCache(name, options = {}) {
  const protectedHash = _compareRefs.get(name) || null
  const protectedHashes = [
    ...(protectedHash ? [protectedHash] : []),
    ...(Array.isArray(options.protectedHashes) ? options.protectedHashes : []),
  ]
  return pruneProjectShadowCache(projectDir(name), {
    maxBytes: options.maxBytes ?? MAX_CACHE_BYTES,
    maxAgeMs: options.maxAgeMs ?? null,
    protectedHashes,
    keepNewest: options.keepNewest ?? true,
    now: options.now ?? Date.now(),
    apply: options.apply ?? true,
  })
}

/**
 * Get the shadow repo directory path (for direct git commands like diff).
 */
export function getShadowRepoDir(name) {
  return shadowRepoDir(name)
}

// ── On-demand shadow page generation ─────────────────────────────────────────

/**
 * What stopped a LaTeX run, from its log: the first errors and the source line
 * each was on. The rest of a log is the memory TeX used and what it was run
 * with, and it filled the page of whoever opened the version. LaTeX breaks a
 * log line at 79 characters.
 */
export function texErrors(log) {
  const lines = log.replace(/^(.{79})\n/gm, '$1').split('\n')
  return lines.flatMap((line, i) => {
    if (!line.startsWith('! ') || /^! (?:Emergency stop|==> Fatal error)/.test(line)) return []
    const at = lines.slice(i + 1, i + 12).find(next => /^l\.\d+ /.test(next))
    return [at ? `${line} (${at.trim()})` : line]
  }).slice(0, 3).join('\n')
}

/**
 * The numbers of the documents this one refers to, such as a paper's
 * supplement, put where `\externaldocument` reads them. Without them every
 * such reference is printed as "??".
 *
 * One pass of LaTeX numbers everything that has a label. Only page numbers
 * need the whole of it: the references and the bibliography fill in later, and
 * move the pages. A document that doesn't compile leaves its references "??".
 */
async function numberCompanions({ srcDir, mainFile, texBase, compileDir, run }) {
  const companions = planCompanionXrTargets({ srcDir, rootTexBase: texBase, rootMainFile: mainFile })
  if (!companions.length) return
  const refersToPages = readdirSync(srcDir, { recursive: true, withFileTypes: true })
    .some(file => file.isFile() && file.name.endsWith('.tex') && /\\(?:[cC]|auto)?pageref|\\[vV]ref/.test(readFileSync(join(file.parentPath, file.name), 'latin1')))
  for (const companion of companions) {
    const base = basename(companion.mainFile, '.tex'), dir = join(srcDir, dirname(companion.mainFile))
    const aux = join(dir, `${base}.aux`)
    try {
      if (refersToPages) await run('latexmk', ['-dvi', '-f', '-interaction=nonstopmode', `-usepretex=${PRETEX}`, `${base}.tex`], dir)
      else await run('latex', ['-interaction=nonstopmode', `-jobname=${base}`, `${PRETEX}\\input{${base}.tex}`], dir)
    } catch (e) {
      // LaTeX exits with an error for the least complaint, and has usually written the numbers.
      if (!existsSync(aux)) console.warn(`[shadow] ${companion.mainFile} wrote no numbers, so ${mainFile} prints "??" for references to it: ${String(e.stdout || e.message).trim().split('\n').slice(-3).join(' / ')}`)
    }
    if (!existsSync(aux)) continue
    for (const read of companion.auxRelPaths.map(path => join(compileDir, path))) {
      if (read === aux) continue
      mkdirSync(dirname(read), { recursive: true })
      copyFileSync(aux, read)
    }
  }
}

/**
 * Compile a checked-out historical source tree to a DVI — the ONE place that
 * runs latexmk for a shadow/historical version. Directory-aware: latexmk runs
 * in the directory that actually contains the main tex, because `mainFile` may
 * live in a subdirectory (e.g. `revision/supplementary_appendix.tex`). The
 * live build (`build-runner.compileLaTeX`) already does this via its texDir;
 * the shadow paths used to hardcode the checkout root, which silently produced
 * no DVI for any subdir-main doc.
 *
 * Fails LOUD: if no DVI is produced it throws with the tail of the latexmk log
 * (or the exec error). Callers must NOT swallow this — a blank shadow column
 * is exactly the failure mode we're eliminating.
 *
 * @param {{ srcDir: string, mainFile: string, quiet?: boolean }} args
 *   srcDir  — root of the checked-out source tree
 *   mainFile — repo-relative path to the main tex (may include a subdir)
 *   quiet — nobody is waiting for it yet, so it runs below other work
 * @returns {{ texBase, compileDir, dviPath, synctexPath, logPath }}
 */
export async function compileHistoricalDvi({ srcDir, mainFile, quiet = false }) {
  const texBase = basename(mainFile, '.tex')
  const compileDir = join(srcDir, dirname(mainFile))

  // The scratch AUTHORING path was deleted deliberately -- see commit
  // ff6674937. This stays so historical checkouts whose paper contains
  // \inputscratch{} sections still compile. Do not "finish" the cut by
  // removing it; that breaks real, already-written papers.
  //
  // The doc's preamble does \input{.tlda/scratch/scratch-template}. In a live
  // build, build-runner injects its own scratch-template into buildDir (first
  // on TEXINPUTS), so that path is a build artifact and is deliberately kept
  // OUT of the paper scope / shadow repo. That means a historical checkout may
  // not contain scratch-template at all (older commits) — and the versions
  // that do contain it carry the author's marker version, whose \inputscratch
  // pulls in scratch CONTENT files that were never versioned either. Both cases
  // break the historical compile. Mirror the live build's injection, but as a
  // no-op: define \inputscratch to expand to nothing so the paper itself
  // compiles and renders its real text; scratch sections are simply omitted
  // from historical views (their content isn't versioned anyway).
  try {
    const scratchDir = join(compileDir, '.tlda', 'scratch')
    mkdirSync(scratchDir, { recursive: true })
    writeFileSync(
      join(scratchDir, 'scratch-template.tex'),
      '% historical no-op scratch-template (shadow build override)\n' +
      '\\newcommand{\\inputscratch}[3]{}\n',
    )
  } catch (e) {
    // Non-fatal: if we can't write the override, the compile below will fail
    // loud on the missing \input. Surface why so it's diagnosable.
    console.warn(`[shadow] could not write scratch-template override in ${compileDir}: ${e.message}`)
  }

  // The figures, prepared as a current build prepares them.
  sizeTexFigures([compileDir, srcDir], line => console.log(`[shadow] ${line}`))

  const run = async (command, args, cwd) => {
    const running = execFileAsync(command, args, { cwd, timeout: 180000, maxBuffer: 50 * 1024 * 1024 })
    // What latexmk starts after this inherits it.
    if (quiet && running.child?.pid) try { setPriority(running.child.pid, constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* it has already ended */ }
    await running
  }
  await numberCompanions({ srcDir, mainFile, texBase, compileDir, run })

  let execErr = null
  try {
    await run('latexmk', ['-dvi', '-recorder', '-synctex=1', '-f', '-interaction=nonstopmode', `-usepretex=${PRETEX}`, `${texBase}.tex`], compileDir)
  } catch (e) { execErr = e }

  const dviPath = join(compileDir, `${texBase}.dvi`)
  const logPath = join(compileDir, `${texBase}.log`)
  if (!existsSync(dviPath)) {
    if (isMissingCommandError(execErr, 'latexmk')) throw missingToolchainError('latex', 'latexmk', execErr)
    let detail
    if (existsSync(logPath)) {
      const log = readFileSync(logPath, 'utf8')
      detail = texErrors(log) || log.split('\n').slice(-40).join('\n')
    } else {
      detail = execErr?.message || 'latexmk produced no log and no DVI'
    }
    throw new Error(
      `Historical LaTeX compile produced no DVI (cwd=${compileDir}, main=${mainFile}):\n${detail}`,
    )
  }

  const synctexPath = join(compileDir, `${texBase}.synctex.gz`)
  // USE THESE PATHS. Do not rebuild one from the project's `mainFile` or
  // `texBase`: every name here is derived from the root this compile was
  // actually handed, which across a rename is NOT the document's current
  // name. Five defects came from callers reconstructing a name instead --
  // the reconstructed path does not exist, and each consumer's `existsSync`
  // guard turned that into silence: a skipped SyncTeX lookup leaving the
  // compare column unaligned, a null page count leaving it no layout, a
  // warned-and-swallowed extraction, and a `.bbl` read that reported a
  // bibliography missing when it was there under its former name.
  return {
    texBase,
    compileDir,
    dviPath,
    synctexPath: existsSync(synctexPath) ? synctexPath : null,
    logPath: existsSync(logPath) ? logPath : null,
  }
}

/**
 * Build and return the path to a shadow history page SVG.
 * Cascade: cached SVG → generate from cached DVI → compile DVI then generate.
 * Throws if the page cannot be produced.
 *
 * `texBase` says WHICH target's page this is, and the caller always knows: the
 * URL is `<texBase>-page-N.svg`, so it is parsed out of the request.
 *
 * It used to be re-derived here from `project.mainFile` instead, which threw
 * the requested target away — so on a project with more than one document root,
 * asking for the second root's history compiled the first one and served that.
 * The route's own comment said texBase was required; the value was captured
 * from the URL and then not passed.
 */
export async function buildShadowPage(name, hash7, pageNum, texBase) {
  const { ensure, historicalCtx } = await import('./ensure.mjs')
  if (!texBase) throw new Error(`buildShadowPage requires a texBase: which target's page ${pageNum} of ${name}@${hash7} is this?`)
  const ctx = { ...historicalCtx(name, hash7, texBase), shown: true }
  return ensure(ctx, `${texBase}-page-${pageNum}.svg`)
}

export async function buildCurrentPage(name, pageNum, texBase, options = {}) {
  const { ensure, currentCtx } = await import('./ensure.mjs')
  // No mainFile fallback here. Its one caller parses texBase out of the request
  // path (`<texBase>-page-N.svg`) and 404s an unknown target before reaching
  // this, so the fallback was unreachable — and had it ever run it would have
  // rendered the project's first root under another root's name, which is the
  // defect 1cad2011b fixed in buildShadowPage.
  if (!texBase) throw new Error(`buildCurrentPage requires a texBase: which target's page ${pageNum} of ${name} is this?`)
  const ctx = { ...currentCtx(name, texBase), coldPageRender: options.coldPageRender === true }
  return ensure(ctx, `${texBase}-page-${pageNum}.svg`)
}
