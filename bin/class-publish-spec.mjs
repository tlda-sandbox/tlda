// Read the same book specification and bindings as the app, without rendering.
// Each member comes from its live source: its bound checkout, else course main.
import { existsSync, realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join, resolve } from 'node:path'
import { CONFIG_DIR, getActiveEnvName } from '../shared/config.mjs'
import { daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import { bookGit, bookSourceBindings, localMountedPath } from '../cli/lib/book-path.mjs'
import { courseItemPlacement, courseMainWorktree, coursePrimaryWorktree, deriveCourseBookSpec, liveCourseSources } from '../shared/course-book-spec.mjs'

function missingCourseMain(checkout, git, resolvePath) {
  const path = coursePrimaryWorktree(checkout, { git })
  if (!path) return new Error(`Git reports no primary course checkout for ${checkout}.`)
  const primary = resolvePath(path)
  const dir = /^[\w./-]+$/.test(primary) ? primary : `'${primary.replaceAll("'", "'\\''")}'`
  return new Error(`Course main is not checked out for ${checkout}. The primary checkout is ${primary}. Use \`git -C ${dir} checkout main\`.`)
}

function loadClassPublishBindings() {
  let environment
  try { environment = getActiveEnvName() || 'default' }
  catch { environment = process.env.TLDA_ENV || 'default' }
  const rows = bookSourceBindings(CONFIG_DIR, daemonStateSuffix(environment))
  const bindings = {}
  for (const row of rows) {
    if (bindings[row.name] && realpathSync(bindings[row.name].sourceDir) !== realpathSync(row.sourceDir)) {
      throw new Error(`Ambiguous source binding for ${row.name}`)
    }
    bindings[row.name] = row
  }
  return bindings
}

function gitTopLevel(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null
  } catch {
    return null
  }
}

/**
 * Resolve `{ indexDir, courseDir, source }` for `bin/class-publish`.
 *
 * When `index` is actively bound (`boundIndexPath`), keep the existing bound
 * `_projects/index` behavior untouched. When `index` has been completed and
 * unbound (`tlda book complete index`), fall back cleanly to the unambiguous
 * course `main` worktree (from `--refresh <project>`, from bound `_projects/*`
 * course items carrying `bin/publish-item.sh`, or from `cwd` when all course
 * items are completed), failing closed if `index` is still bound-but-broken,
 * ambiguous, or absent.
 */
export function resolveClassPublishWorktrees({
  boundIndexPath = null,
  refreshProject = null,
  cwd = process.cwd(),
  bindings = null,
  git = bookGit,
  resolvePath = localMountedPath,
} = {}) {
  const canonicalMain = checkout => {
    const mainPath = courseMainWorktree(checkout, { git })
    return mainPath ? realpathSync(resolvePath(mainPath)) : null
  }

  if (boundIndexPath) {
    const indexDir = realpathSync(boundIndexPath)
    if (basename(dirname(indexDir)) !== '_projects') {
      throw new Error(`bound index ${indexDir} is not inside a course's _projects directory`)
    }
    const courseDir = canonicalMain(indexDir)
    if (!courseDir) throw missingCourseMain(indexDir, git, resolvePath)
    return { indexDir, courseDir, source: 'bound-index' }
  }

  const allBindings = bindings || loadClassPublishBindings()
  if (allBindings.index) {
    throw new Error(
      `bound index project exists (${allBindings.index.sourceDir}) but \`tlda book path index\` could not resolve it; fix the binding or complete index with \`tlda book complete index\``,
    )
  }

  if (refreshProject) {
    const target = allBindings[refreshProject]
    if (!target?.sourceDir) {
      throw new Error(`index is unbound and --refresh project ${JSON.stringify(refreshProject)} has no local source binding to locate course main`)
    }
    const mounted = realpathSync(resolvePath(target.sourceDir))
    const courseDir = canonicalMain(mounted)
    if (!courseDir) throw missingCourseMain(mounted, git, resolvePath)
    return { indexDir: courseDir, courseDir, source: 'course-main' }
  }

  const candidates = new Set()
  for (const row of Object.values(allBindings)) {
    if (!row?.sourceDir) continue
    let mounted
    try { mounted = realpathSync(resolvePath(row.sourceDir)) } catch { continue }
    if (basename(dirname(mounted)) !== '_projects') continue
    let courseDir = null
    try { courseDir = canonicalMain(mounted) } catch { continue }
    if (courseDir && existsSync(join(courseDir, 'bin/publish-item.sh'))) {
      candidates.add(courseDir)
    }
  }

  if (candidates.size === 1) {
    const [courseDir] = [...candidates]
    return { indexDir: courseDir, courseDir, source: 'course-main' }
  }
  if (candidates.size > 1) {
    throw new Error(
      `index is unbound and multiple course main worktrees have bound book projects (${[...candidates].sort().join(', ')}); pass --refresh <project> or re-bind index with \`tlda book edit index\``,
    )
  }

  // When every item in the course (including index) has been completed, allow
  // running from inside the course repository's own checkout/worktree.
  const top = cwd ? gitTopLevel(cwd) : null
  if (top) {
    let courseDir = null
    try { courseDir = canonicalMain(realpathSync(top)) } catch { courseDir = null }
    if (courseDir && existsSync(join(courseDir, 'bin/publish-item.sh'))) {
      return { indexDir: courseDir, courseDir, source: 'course-main' }
    }
  }

  throw new Error(
    'index is unbound and no bound course project or current course checkout provides a course main worktree with bin/publish-item.sh; run from course main or re-bind index with `tlda book edit index`',
  )
}

/** The class publisher's book specification for the index checkout (bound `_projects/index`, or course `main` when `index` is unbound). */
export async function prepareClassPublishSpec(directory) {
  const root = realpathSync(directory)
  const bindings = loadClassPublishBindings()
  const mainPath = courseMainWorktree(root, { git: bookGit })
  if (!mainPath) throw missingCourseMain(root, bookGit, localMountedPath)
  const main = localMountedPath(mainPath)
  const mainReal = realpathSync(main)
  if (bindings.index) {
    if (realpathSync(bindings.index.sourceDir) !== root) throw new Error('Index binding changed before preparation')
  } else if (root !== mainReal) {
    throw new Error(`Index is unbound, so preparation requires course main worktree ${mainReal} (got ${root})`)
  }
  const dirty = bookGit(main, ['status', '--porcelain', '--untracked-files=no'])
  if (dirty) throw new Error(`Course main worktree ${main} has tracked changes, so its files are not main:\n${dirty}`)
  const { files, paths: sourcePaths, owners: sourceOwners } = liveCourseSources(bindings, main, {
    git: bookGit, resolvePath: path => localMountedPath(path, { allowMissing: true }),
  })
  // A scheduled deliverable whose only copy sits in another item's project is
  // read by nothing here: its own project's source is absent, so the schedule
  // would withhold it with no message. Refuse, naming where it actually is.
  const placement = courseItemPlacement(bindings, main, {
    git: bookGit, resolvePath: path => localMountedPath(path, { allowMissing: true }),
  })
  // An unscheduled library draft has no public page to place. Keep the
  // authored role check for scheduled items and for every non-library file.
  const errors = placement.errors.filter(error => error.kind !== 'second-main'
    || !error.source.startsWith('_library/') || placement.scheduled.has(error.source))
  if (errors.length) {
    throw new Error(`Course items are in the wrong projects (observed ${new Date().toISOString()} from ${main} and the source bindings); nothing was prepared:\n`
      + errors.map(error => `  - ${error.message}`).join('\n'))
  }
  const spec = await deriveCourseBookSpec(root, { sourceFiles: files })
  for (const { source, file } of spec.outputs) {
    if (source.startsWith('_library/') || file.startsWith('_library/')) {
      throw new Error(`Cannot publish a library draft: ${source} → ${file}`)
    }
  }
  return { ...spec, sourcePaths, sourceOwners }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  if (args[0] === '--resolve-worktrees') {
    let boundIndexPath = null
    let refreshProject = null
    for (let i = 1; i < args.length; i += 1) {
      if (args[i] === '--bound-index' && i + 1 < args.length) { boundIndexPath = args[++i]; continue }
      if (args[i] === '--refresh' && i + 1 < args.length) { refreshProject = args[++i]; continue }
      console.error(`class-publish: invalid --resolve-worktrees argument: ${args[i]}`)
      process.exit(1)
    }
    try {
      const { indexDir, courseDir } = resolveClassPublishWorktrees({ boundIndexPath, refreshProject })
      console.log(`${indexDir}\n${courseDir}`)
    } catch (error) {
      console.error(`class-publish: ${error?.message || error}`)
      process.exit(1)
    }
  } else {
    const [directory, ...extra] = args
    if (!directory || extra.length) throw new Error('usage: class-publish-spec.mjs <index-or-course-main-checkout>')
    console.log(JSON.stringify(await prepareClassPublishSpec(directory)))
  }
}
