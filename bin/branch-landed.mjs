#!/usr/bin/env node
// Did this branch land, and what is the on-disk retirement status of its
// feature worktree?
//
// `main` here was historically assembled by cherry-pick, so every landed change
// could exist as two shas — the author's and the copy — and
// `git merge-base --is-ancestor` reported cherry-picked/squashed work as
// unmerged. This checks:
//
//   1. is-ancestor            -> merged, the ordinary way
//   2. net patch-id on main   -> landed squashed, or picked as one commit
//   3. every commit's patch-id on main -> landed cherry-pick by cherry-pick
//
// For every branch (and any detached linked worktree), it also reports:
//   - retained branch status
//   - on-disk checkout status (`absent`, `retirable`, `held-dirty`,
//     `held-dependency`, `held-locked`, `held-unmerged`, `missing-prunable`,
//     `retirable-non-ancestor`)
//   - exact hold reason (remaining local edits or live binding / external
//     worktree / alternate / active preview dependency)
//
// Flags:
//   --fast              ancestor check only (skip 25s patch-id indexing)
//   --landed-only       show only merged/landed/empty entries
//   --post-merge-report fast report-only summary of landed linked worktrees
//   --retire            retire clean, dependency-free, ancestor-merged worktrees
//                       and delete their merged branch refs (never dirty/held)
//   --keep-branch       with --retire, keep the merged branch ref
//   --json              structured JSON output
//   --window=N          patch-id commit window on trunk (default 2000)
//   --repo=<dir>        target git repository (default cwd)
//   --config-dir=<dir>  tlda config directory for binding dependency checks
//   --env=<name>        scope binding checks to source-bindings.<name>.json
//   --dev-worktree-dir=<dir>  preview state dir (default ~/.config/tlda/dev-worktree)
import { execFile as execFileCb, spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  evaluateWorktreeRetirement,
  formatPostMergeWorktreeReport,
  inspectLandedWorktrees,
  listGitWorktrees,
  retireLandedWorktree,
} from '../shared/worktree-retirement.mjs'

const execFile = promisify(execFileCb)
const MAX = 4 * 1024 * 1024

function parseArgs(argv) {
  const opts = {
    trunk: process.env.TLDA_TRUNK || 'main',
    window: '2000',
    repoDir: process.cwd(),
    fast: false,
    landedOnly: false,
    postMergeReport: false,
    retire: false,
    keepBranch: false,
    json: false,
    configDir: process.env.TLDA_CONFIG_DIR || path.join(os.homedir(), '.config', 'tlda'),
    envs: [],
    devWorktreeBaseDir: path.join(os.homedir(), '.config', 'tlda', 'dev-worktree'),
    branches: [],
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--fast') { opts.fast = true; continue }
    if (a === '--landed-only') { opts.landedOnly = true; continue }
    if (a === '--post-merge-report') { opts.postMergeReport = true; opts.fast = true; continue }
    if (a === '--retire') { opts.retire = true; continue }
    if (a === '--keep-branch') { opts.keepBranch = true; continue }
    if (a === '--json') { opts.json = true; continue }
    if (a.startsWith('--window=')) { opts.window = a.slice('--window='.length); continue }
    if (a.startsWith('--trunk=')) { opts.trunk = a.slice('--trunk='.length); continue }
    if (a.startsWith('--repo=')) { opts.repoDir = a.slice('--repo='.length); continue }
    if (a === '--repo') { opts.repoDir = argv[++i]; continue }
    if (a.startsWith('--config-dir=')) { opts.configDir = a.slice('--config-dir='.length); continue }
    if (a === '--config-dir') { opts.configDir = argv[++i]; continue }
    if (a.startsWith('--env=')) { opts.envs.push(a.slice('--env='.length)); continue }
    if (a === '--env') { opts.envs.push(argv[++i]); continue }
    if (a.startsWith('--dev-worktree-dir=')) { opts.devWorktreeBaseDir = a.slice('--dev-worktree-dir='.length); continue }
    if (a === '--dev-worktree-dir') { opts.devWorktreeBaseDir = argv[++i]; continue }
    if (!a.startsWith('--')) opts.branches.push(a)
  }
  return opts
}

async function git(repoDir, args) {
  const { stdout } = await execFile('git', ['-C', repoDir, ...args], { maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

function patchIdIndex(repoDir, revRange, extra = []) {
  return new Promise((resolve, reject) => {
    const log = spawn('git', ['-C', repoDir, 'log', '-p', '--no-color', '--no-textconv', ...extra, revRange], { stdio: ['ignore', 'pipe', 'ignore'] })
    const ids = spawn('git', ['patch-id', '--stable'], { stdio: [log.stdout, 'pipe', 'ignore'] })
    let out = ''
    let size = 0
    ids.stdout.on('data', chunk => {
      size += chunk.length
      if (size > MAX * 16) return
      out += chunk
    })
    ids.on('error', reject)
    ids.on('close', () => {
      const map = new Map()
      for (const line of out.split('\n')) {
        const [patchId, commit] = line.trim().split(/\s+/)
        if (patchId && commit && !map.has(patchId)) map.set(patchId, commit)
      }
      resolve(map)
    })
  })
}

function netPatchId(repoDir, base, tip) {
  return new Promise((resolve, reject) => {
    const diff = spawn('git', ['-C', repoDir, 'diff', '--no-color', base, tip], { stdio: ['ignore', 'pipe', 'ignore'] })
    const ids = spawn('git', ['patch-id', '--stable'], { stdio: [diff.stdout, 'pipe', 'ignore'] })
    let out = ''
    ids.stdout.on('data', c => { out += c })
    ids.on('error', reject)
    ids.on('close', () => resolve(out.trim().split(/\s+/)[0] || null))
  })
}

const opts = parseArgs(process.argv.slice(2))
const dependencyCheckOptions = {
  configDir: opts.configDir,
  envs: opts.envs.length ? opts.envs : null,
}

if (opts.postMergeReport) {
  const items = await inspectLandedWorktrees(opts.repoDir, {
    trunk: opts.trunk,
    dependencyCheckOptions,
    devWorktreeBaseDir: opts.devWorktreeBaseDir,
  })
  if (opts.json) {
    console.log(JSON.stringify({ trunk: opts.trunk, landedWorktrees: items }, null, 2))
  } else {
    const text = formatPostMergeWorktreeReport(items, { trunk: opts.trunk })
    if (text) process.stderr.write(`${text}\n`)
  }
  process.exit(0)
}

const worktrees = await listGitWorktrees(opts.repoDir)
const worktreeByBranch = new Map()
const detachedWorktrees = []
for (const wt of worktrees) {
  if (wt.isPrimary || wt.bare) continue
  if (wt.branch) worktreeByBranch.set(wt.branch, wt)
  else detachedWorktrees.push(wt)
}

const targets = opts.branches.length
  ? opts.branches
  : (await git(opts.repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']))
      .split('\n').map(s => s.trim()).filter(b => b && b !== opts.trunk)

let index = null
if (!opts.fast) {
  if (!opts.json) process.stderr.write(`indexing ${opts.window} commits of ${opts.trunk}…\n`)
  index = await patchIdIndex(opts.repoDir, opts.trunk, [`--max-count=${opts.window}`])
  if (!opts.json) process.stderr.write(`indexed ${index.size} patch-ids\n`)
}

const rows = []
for (const branch of targets) {
  let base
  try {
    base = (await git(opts.repoDir, ['merge-base', opts.trunk, branch])).trim()
  } catch {
    rows.push({ branch, branchRetained: true, state: 'no-merge-base', how: null, at: null, worktree: worktreeByBranch.get(branch) || null })
    continue
  }
  const tip = (await git(opts.repoDir, ['rev-parse', branch])).trim()
  let row
  if (base === tip) {
    row = { branch, branchRetained: true, state: 'empty', how: 'at-trunk', at: null }
  } else {
    const ancestor = await execFile('git', ['-C', opts.repoDir, 'merge-base', '--is-ancestor', branch, opts.trunk]).then(() => true).catch(() => false)
    if (ancestor) {
      row = { branch, branchRetained: true, state: 'merged', how: 'ancestor', at: null }
    } else if (opts.fast || !index) {
      row = { branch, branchRetained: true, state: 'open', how: 'not-ancestor', at: null }
    } else {
      const net = await netPatchId(opts.repoDir, base, tip)
      if (net && index.has(net)) {
        row = { branch, branchRetained: true, state: 'landed', how: 'squashed-or-single-pick', at: index.get(net).slice(0, 9) }
      } else {
        const own = await patchIdIndex(opts.repoDir, `${base}..${branch}`)
        const total = own.size
        const found = [...own.keys()].filter(id => index.has(id))
        if (total > 0 && found.length === total) {
          row = { branch, branchRetained: true, state: 'landed', how: 'cherry-picked', at: `${total} commit(s)` }
        } else if (found.length > 0) {
          row = { branch, branchRetained: true, state: 'partial', how: `${found.length}/${total} commit(s) on ${opts.trunk}`, at: null }
        } else {
          row = { branch, branchRetained: true, state: 'open', how: `${total} commit(s), none on ${opts.trunk}`, at: null }
        }
      }
    }
  }
  row.worktree = worktreeByBranch.get(branch) || null
  rows.push(row)
}

// Include detached linked worktrees when scanning the full repo.
if (opts.branches.length === 0) {
  for (const wt of detachedWorktrees) {
    const isAnc = wt.head
      ? await execFile('git', ['-C', opts.repoDir, 'merge-base', '--is-ancestor', wt.head, opts.trunk]).then(() => true).catch(() => false)
      : false
    rows.push({
      branch: null,
      branchRetained: false,
      state: isAnc ? 'merged' : 'open',
      how: isAnc ? 'detached-ancestor' : 'detached-unmerged',
      at: wt.head ? wt.head.slice(0, 9) : null,
      worktree: wt,
    })
  }
}

const finalRows = []
for (const row of rows) {
  if (opts.landedOnly && !['merged', 'landed', 'empty'].includes(row.state)) continue
  let checkout = {
    checkoutStatus: 'absent',
    path: null,
    holdReason: null,
    owner: null,
    dirtyEntries: [],
    dependencies: [],
    unresolved: [],
  }
  let retirement = null

  if (row.worktree) {
    checkout = await evaluateWorktreeRetirement(row.worktree, {
      repoDir: opts.repoDir,
      trunk: opts.trunk,
      landedState: row.state,
      dependencyCheckOptions,
      devWorktreeBaseDir: opts.devWorktreeBaseDir,
    })
    if (opts.retire && checkout.checkoutStatus === 'retirable') {
      retirement = await retireLandedWorktree(row.worktree, {
        repoDir: opts.repoDir,
        trunk: opts.trunk,
        keepBranch: opts.keepBranch,
        dependencyCheckOptions,
        devWorktreeBaseDir: opts.devWorktreeBaseDir,
      })
      checkout.checkoutStatus = retirement.checkoutStatus
      checkout.holdReason = retirement.holdReason
      if (retirement.branchDeleted) row.branchRetained = false
    }
  } else if (opts.retire && !opts.keepBranch && row.branch && ['merged', 'empty'].includes(row.state)) {
    const branchAnc = await execFile('git', ['-C', opts.repoDir, 'merge-base', '--is-ancestor', `refs/heads/${row.branch}`, opts.trunk]).then(() => true).catch(() => false)
    if (branchAnc) {
      await execFile('git', ['-C', opts.repoDir, 'branch', '-d', row.branch])
      row.branchRetained = false
      retirement = { ok: true, path: null, branch: row.branch, checkoutStatus: 'absent', worktreeRemoved: false, branchDeleted: true, branchRetained: false }
    }
  }

  finalRows.push({
    branch: row.branch,
    branchRetained: row.branchRetained,
    state: row.state,
    how: row.how,
    at: row.at,
    checkoutPath: checkout.path,
    checkoutStatus: checkout.checkoutStatus,
    holdReason: checkout.holdReason,
    owner: checkout.owner,
    retirement,
  })
}

const order = { merged: 0, empty: 1, landed: 2, partial: 3, open: 4 }
finalRows.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || String(a.branch || a.checkoutPath || '').localeCompare(String(b.branch || b.checkoutPath || '')))

if (opts.json) {
  console.log(JSON.stringify({ trunk: opts.trunk, rows: finalRows }, null, 2))
  process.exit(0)
}

for (const r of finalRows) {
  const refLabel = r.branch ? `${r.branch}${r.branchRetained ? '' : ' [branch deleted]'}` : '(detached)'
  const howLabel = r.how ? ` (${r.how}${r.at ? ` ${r.at}` : ''})` : ''
  const wtLabel = r.checkoutPath ? `  wt:${r.checkoutStatus} ${r.checkoutPath}` : `  wt:${r.checkoutStatus}`
  const ownerLabel = r.owner ? ` [owner:${r.owner}]` : ''
  const holdLabel = r.holdReason ? `  hold: ${r.holdReason}` : ''
  console.log(`${r.state.padEnd(8)} ${refLabel}${howLabel}${wtLabel}${ownerLabel}${holdLabel}`)
}

const stateCounts = finalRows.reduce((acc, r) => ({ ...acc, [r.state]: (acc[r.state] || 0) + 1 }), {})
const wtCounts = finalRows.reduce((acc, r) => ({ ...acc, [r.checkoutStatus]: (acc[r.checkoutStatus] || 0) + 1 }), {})
console.log(`\nbranches: ${Object.entries(stateCounts).map(([k, v]) => `${k}: ${v}`).join('  ') || 'none'}`)
console.log(`checkouts: ${Object.entries(wtCounts).map(([k, v]) => `${k}: ${v}`).join('  ') || 'none'}`)
