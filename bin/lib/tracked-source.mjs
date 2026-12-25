// Which files are this repository's source. Asked of Git, not of the filesystem.
//
// Several guards need the same answer, and each used to walk the tree for it
// with `fs.readdirSync`. A walk answers "what is on disk", which is not the
// question. What is on disk here includes `server/projects/` -- 8.1 GB of
// gitignored tlda document data, one directory per linked project, some
// carrying a shadow repository with its own scripts -- and nested checkouts
// under `.claude/worktrees/` holding whole copies of this repository.
//
// That cost real time and real trust. `bin/sync-on-event-loop-guard.mjs`
// failed `pnpm run lint` in a working checkout and could not fail in the
// deploy, which builds from a Git export with no ignored data: `deploy guards`
// passed in 4.5 seconds on a push while the same command went red locally,
// naming a chapter project's `provenance/verify.mjs` -- a file no server event
// loop will ever run. `bin/async-cascade-guard.mjs` was worse than red: it
// AST-parsed every `.mjs` in that 8.1 GB and ran for over five minutes.
// A check whose result and runtime depend on which documents happen to be
// linked proves nothing about either outcome, and teaches everyone who meets it
// to route around the check.
//
// `bin/lib/discover-tests.mjs` reached the same conclusion for test discovery,
// and `bin/websocket-boundary-guard.mjs` was already doing this deliberately:
// "`git ls-files` removes the whole class -- bundles, vendored stacks, scratch".
// This is that one answer, in one place, so the guards cannot drift apart --
// three copies of a walk is how the test allowlist came to hide 125 files.
//
// `--exclude-standard` is what drops the ignored data, and it retires the old
// SKIP_DIRS lists with it: `node_modules`, `dist` and `server/public` are all
// gitignored, with 0 tracked files between them, so Git never offers them.
//
// `--others` keeps untracked-but-not-ignored files IN. A violation you just
// wrote should go red before you commit it, not after, and these guards exist
// to stop new ones landing. It cannot make the deploy's population larger than
// the local one: `--cached` is the deploy's content, and `--others` only ever
// adds your own uncommitted work on top.

import { existsSync } from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * Repository source files under `roots`, repo-relative and sorted.
 *
 * @param {object}   options
 * @param {string[]} options.roots   Top-level directories to list, e.g. ['server', 'daemon'].
 * @param {RegExp}   options.match   Tested against the basename, e.g. /\.(mjs|js|ts|tsx)$/.
 * @param {string}   [options.root]  Repository root; defaults to this checkout.
 */
export function trackedSourceFiles({ roots, match, root = ROOT }) {
  const args = ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', ...roots]
  let listed
  // `git ls-files` run outside a work tree does NOT fail: it exits 0 and prints
  // nothing, so catching an exception is not enough. A guard would then report
  // a clean result having read no files at all -- which is the defect this
  // module exists to remove, reintroduced one layer down. The same hole was
  // found and closed in bin/lib/discover-tests.mjs on 2026-10-31. So the work
  // tree is asserted before the question is asked, and an empty answer is
  // refused rather than returned: these roots having no source files is not a
  // state that can be true in this repository.
  try {
    const insideWorkTree = execFileSync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    if (insideWorkTree !== 'true') throw new Error(`not a Git work tree (rev-parse said ${JSON.stringify(insideWorkTree)})`)
    listed = execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 })
  } catch (e) {
    // Loud, carrying the state the failure already holds. A filesystem fallback
    // here would be the walk again under another name, reached exactly when
    // nobody is looking.
    throw new Error(
      `this guard needs the file list from Git and could not get it: ${e?.message || e}\n` +
      `  root: ${root}\n` +
      `  roots: ${roots.join(' ')}\n` +
      `  reproduce with: git -C ${root} rev-parse --is-inside-work-tree && git ${args.join(' ')}`,
    )
  }

  if (!listed.replace(/\0/g, '').trim()) {
    throw new Error(
      `this guard got an empty file list from Git, which cannot be right for these roots\n` +
      `  root: ${root}\n` +
      `  roots: ${roots.join(' ')}\n` +
      `  reproduce with: git ${args.join(' ')} | head -c 200`,
    )
  }

  const files = listed
    .split('\0')
    .filter(Boolean)
    .filter((rel) => match.test(path.basename(rel)))
    // Git still lists a file somebody deleted without committing it.
    .filter((rel) => existsSync(path.join(root, rel)))
    .sort()

  // A non-empty listing that matches nothing is the same silence one filter
  // later: every caller here scans source files that certainly exist.
  if (!files.length) {
    throw new Error(
      `this guard found no files matching ${match} under ${roots.join(' ')}, which cannot be right\n` +
      `  root: ${root}\n` +
      `  reproduce with: git ${args.join(' ')} | tr '\\0' '\\n' | head`,
    )
  }

  return files
}
