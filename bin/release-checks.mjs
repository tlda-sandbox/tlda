#!/usr/bin/env node
// Tries the real app before a release and says what passed and what failed.
//
//   node bin/release-checks.mjs <commit> [--screens laptop,ipad,iphone]
//     [--checks chat,actions,end,cards,panels,layout,links,reading,lean,history,marks,settings,voice,agents,scroll,pages,front,notebook,classroom,writing] [--settings changed,standard] [--runs N] [--together N]
//
//   node bin/release-checks.mjs <commit> --try <script.mjs>
//     [--project <folder> --root <file>] [--screens laptop,ipad,iphone]
//
// The second form runs your own browser script against the commit instead of
// the checks; tests/release-checks/README.md has an example.
//
// Sends the commit's source to the check machine, builds it there the way a
// release does, starts a private copy with empty data and made-up people, and
// runs the checks in Chromium and WebKit. Exit 0 means nothing blocks the
// release; anything else means don't release. It never releases anything.
// tests/release-checks/README.md describes the checks and the machine.
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { affectedChecks, compareSelection, incompleteCases } from './release-selection.mjs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..')
const [commitish, ...rest] = process.argv.slice(2)
if (!commitish || commitish.startsWith('-')) {
  console.error('Usage: node bin/release-checks.mjs <commit> [--checks chat,actions,end,cards,panels,layout,links,reading,lean,history,marks,settings,voice,agents,scroll,pages,front,notebook,classroom,writing] [--screens laptop,ipad,iphone] [--settings changed,standard] [--runs N] [--together N]')
  process.exit(2)
}
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
const commit = git('rev-parse', '--verify', `${commitish}^{commit}`)
const run = process.env.TLDA_CHECKS_RUN || join(homedir(), 'bin', 'qtm-run')
if (!existsSync(run)) { console.error(`No ${run}, which runs jobs on the check machine. Set TLDA_CHECKS_RUN to its path.`); process.exit(2) }
const root = process.env.TLDA_CHECKS_FOLDER || '/dev/shm/tlda-release-checks'
// dsci-gpu (Account=dsci) is the default Slurm partition on QTM. Never route
// release checks to `day` or `short` (AllowAccounts=general), which stall in
// Pending (PartitionConfig) for Account=dsci.
const partition = process.env.TLDA_CHECKS_PARTITION || 'dsci-gpu'
if (partition === 'day' || partition === 'short') {
  console.warn(`Warning: partition "${partition}" has AllowAccounts=general on QTM and can stall Account=dsci jobs in Pending (PartitionConfig); prefer dsci-gpu.`)
}
// Ask the machine for no more than the run needs: a big or long request waits
// longer for its turn, and holds up everyone behind it.
//
// Measured across QTM sacct jobs (Dec 28-29, 2026):
//   56 runs, together=3 (19 turns): 67-79 min elapsed (mean 73 min), MaxRSS 7.09-7.60 GB
//   56 runs, together=2 (28 turns): 109-110 min elapsed, MaxRSS 5.71-5.81 GB
//   1 run,   together=3 (1 turn):   5m05s elapsed, MaxRSS 5.46 GB
//   10 runs, together=3 (4 turns):  1m42s elapsed (warm build), MaxRSS 4.12 GB
//   Cold pnpm install + vite build: ~2 min
//
// Previous defaults (15 + turns * 12 min, 16 + together * 8 GB) asked for 4h03m / 40 GB
// at together=3 and 6h03m / 32 GB at together=2 (>3x walltime and >5x memory).
// 12 + turns * 5 min keeps ~1.35x worst observed walltime (6x cold-build margin),
// and 8 + together * 4 GB keeps >2.6x observed peak RSS headroom.
const args = []
let comparison
let mode
let remoteResults = false
let dryRun = false
let timeOverride = null
for (let i = 0; i < rest.length; i++) {
  if (['--compare', '--affected'].includes(rest[i])) {
    if (mode) { console.error('Only one release comparison can be requested.'); process.exit(2) }
    mode = rest[i]
    if (rest[i + 1] && !rest[i + 1].startsWith('-')) comparison = rest[++i]
    continue
  }
  if (rest[i] === '--remote-results') { remoteResults = true; continue }
  if (rest[i] === '--dry-run') { dryRun = true; continue }
  if (rest[i] === '--time' && i + 1 < rest.length) { timeOverride = rest[++i]; continue }
  args.push(rest[i])
}
const option = (name, fallback) => { const at = args.indexOf(`--${name}`); return at < 0 ? fallback : args[at + 1] }
const count = (name, fallback) => String(option(name, fallback)).split(',').length
const together = Number(option('together', 3))
if (!Number.isInteger(together) || together < 1) { console.error(`--together must be a positive integer (got ${option('together', 3)})`); process.exit(2) }
const runs = Number(option('runs', 1))
if (!Number.isInteger(runs) || runs < 1) { console.error(`--runs must be a positive integer (got ${option('runs', 1)})`); process.exit(2) }
const tryout = option('try', null)
const folder = option('project', null)
if (tryout && !existsSync(tryout)) { console.error(`No script at ${tryout}`); process.exit(2) }
if (folder && !(option('root', null) && existsSync(join(folder, option('root').split(',')[0])))) {
  console.error(`--project ${folder} also needs --root, the .tex, .qmd or .md file in it to open`); process.exit(2)
}

// Count the exact check x screen x setting combinations that check.mjs will run
// (for example `writing` has 2 screens, so the full suite is 56 runs, not 57).
function parseSettingKeys(text) {
  const assign = text.match(/export const SETTINGS = (\S+)/)
  if (!assign) return ['standard']
  if (assign[1] === 'CHAT_SETTINGS') return ['changed', 'standard']
  const start = text.indexOf('{', assign.index)
  if (start < 0) return ['standard']
  let depth = 0
  const keys = []
  let i = start
  while (i < text.length) {
    const ch = text[i]
    if (ch === '{') {
      depth++
      i++
      continue
    }
    if (ch === '}') {
      depth--
      if (depth === 0) break
      i++
      continue
    }
    if (depth === 1) {
      const keyMatch = text.slice(i).match(/^(?:[ \t,]*\n?(?:[ \t]*\/\/[^\n]*\n)*)*[ \t,]*([a-zA-Z0-9_-]+)\s*:/)
      if (keyMatch) {
        keys.push(keyMatch[1])
        i += keyMatch[0].length
        continue
      }
    }
    i++
  }
  return keys.length ? keys : ['standard']
}

function readCheckMetadata() {
  const meta = new Map()
  const suite = commit + ':tests/release-checks'
  for (const file of git('ls-tree', '--name-only', suite).split('\n')) {
    if (!file.endsWith('.mjs')) continue
    const text = git('show', suite + '/' + file)
    const idMatch = text.match(/export const id = '([^']+)'/)
    const screensMatch = text.match(/export const screens = \[([^\]]+)\]/)
    if (!idMatch || !screensMatch) continue
    const screens = [...screensMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1])
    meta.set(idMatch[1], { screens, settings: parseSettingKeys(text) })
  }
  return meta
}
const runner = git('show', commit + ':tests/release-checks/check.mjs')
const allChecks = runner.match(/checks: \{ type: 'string', default: '([^']+)'/)?.[1]
if (!allChecks) { console.error('The candidate has no readable list of release checks.'); process.exit(2) }
const checkMeta = readCheckMetadata()
let plan
if (mode) {
  if (args.some(arg => /^--(checks|screens|settings|try|only)(=|$)/.test(arg))) {
    console.error('A release comparison needs the complete screen and settings matrix. Remove manual filters.')
    process.exit(2)
  }
  const all = allChecks.split(',')
  plan = affectedChecks(repo, comparison, commit, all)
  for (const reason of plan.reasons) console.log('  ' + reason)
  console.log('Selected ' + plan.checks.join(', '))
  if (mode === '--compare') console.log('Comparison only. The full suite decides this release.')
  else args.push('--checks', plan.checks.join(','))
}
const requestedChecks = String(option('checks', allChecks)).split(',')
const requestedScreens = String(option('screens', 'laptop,ipad,iphone')).split(',')
const requestedSettings = String(option('settings', 'changed')).split(',')
const expected = []
for (const id of requestedChecks) {
  const entry = checkMeta.get(id)
  if (!entry && mode) { console.error('Cannot determine screens and settings for ' + id); process.exit(2) }
  const matched = requestedSettings.filter(name => entry?.settings.includes(name))
  for (const settings of matched.length ? matched : entry?.settings || ['standard']) {
    for (const screen of requestedScreens) {
      if (entry && !entry.screens.includes(screen)) continue
      for (let run = 1; run <= runs; run++) expected.push({ check: id, settings, screen, run })
    }
  }
}
const plannedRuns = tryout ? requestedScreens.length : expected.length
const turns = tryout ? Math.ceil(plannedRuns / together) * 2 : Math.ceil(Math.max(1, plannedRuns) / together)
// Individual marks screens previously took up to 26 minutes. A small
// selection needs enough time for all five parts, even on one worker.
const markRuns = tryout ? 0 : expected.filter(row => row.check === 'marks').length
const minutes = 12 + Math.max(turns * 5, Math.ceil(markRuns / together) * 30)
const timeLimit = timeOverride || `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:00`
const cpus = together * 6
const mem = `${8 + together * 4}G`
const remote = remoteResults ? `${root}/incoming` : `${root}/incoming/${commit.slice(0, 12)}-${process.pid}`

const given = tryout
  ? ['--script', 'your-script.mjs', '--screens', option('screens', 'laptop,ipad,iphone'), '--together', String(together), ...(folder ? ['--project', 'your-project', '--root', option('root')] : [])]
  : args

// qtm-run forwards stdin to srun. Unpack only on the allocated node, and
// reserve stdout for the completed JSON even when a check fails.
const streamedJob = `
  set -eu
  umask 077
  stage=$(mktemp -d "$PWD/check.XXXXXXXX")
  trap 'rm -r -- "$stage"' EXIT
  cd "$stage"
  cat > app.tar.gz
  tar -xzf app.tar.gz --strip-components=2 tests/release-checks
  status=0
  bash run.sh "$@" >&2 || status=$?
  if [ "$status" -gt 1 ]; then exit "$status"; fi
  cat results/results.json
  exit "$status"
`
const request = ['--remote-dir', remote, '--partition', partition, '--cpus', String(cpus), '--mem', mem, '--time', timeLimit,
    '--job-name', 'tlda-release-checks', '--', 'bash', ...(remoteResults ? ['-c', streamedJob, 'release-checks'] : ['run.sh']),
    root, commit, ...given]
const log = remoteResults && !dryRun ? console.error : console.log
log(`Checking ${commit.slice(0, 9)} ${git('log', '-1', '--format=%s', commit)}`)
log(`Slurm request: partition=${partition}, cpus=${cpus}, mem=${mem}, time=${timeLimit} (${plannedRuns} planned run(s), ${turns} turn(s), together=${together})`)
if (dryRun) {
  log(`Dry run: ${run} ${remoteResults ? '(streamed archive)' : '--sync <stage>'} --remote-dir ${remote} --partition ${partition} --cpus ${cpus} --mem ${mem} --time ${timeLimit} --job-name tlda-release-checks -- bash run.sh ${root} ${commit} ${given.join(' ')}`)
  process.exit(0)
}

// Overnight runs keep the source archive, browser recordings and build on
// the check machine. Only the completed result crosses back to the caller.
if (remoteResults) {
  if (mode || tryout || folder || option('only')) throw new Error('Remote results require complete, unfiltered steps')
  try {
    const job = spawnSync('bash', ['-o', 'pipefail', '-c',
      'commit=$1; shift; git archive --format=tar.gz "$commit" | "$@"',
      'release-checks', commit, run, ...request],
    { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 })
    if (![0, 1].includes(job.status)) throw job.error || new Error('Job exited ' + job.status + ' at ' + commit)
    const rows = JSON.parse(job.stdout)
    const missing = incompleteCases(expected, rows)
    if (!expected.length || missing.length) throw new Error('Incomplete results at ' + commit + ' ' + missing.join(', '))
    if (job.status && !rows.some(row => row.steps.some(step => !step.ok && !step.knownFault))) {
      throw new Error('Job failed without a corresponding failed step at ' + commit)
    }
    console.log(JSON.stringify(rows))
    process.exitCode = job.status
  } catch (error) {
    console.error(error.message)
    process.exitCode = 2
  }
} else {
  runWithRecordings()
}

function runWithRecordings() {
  const stage = mkdtempSync(join(tmpdir(), 'tlda-release-checks-'))
  let status = 2
  const startedAt = Date.now()
  try {
    // Run the same revision of the checks and the app, even in a dirty checkout.
    const suite = execFileSync('git', ['-C', repo, 'archive', '--format=tar', commit + ':tests/release-checks'], { maxBuffer: 32 * 1024 * 1024 })
    execFileSync('tar', ['-xf', '-', '-C', stage], { input: suite })
    if (tryout) cpSync(tryout, join(stage, 'your-script.mjs'))
    // The folder's files, without its history or anything Git ignores in it.
    if (folder) {
      console.log(`Sending ${resolve(folder)} to the check machine, which other people use. It should be made up or already public; if it isn't, press Ctrl-C now.`)
      execFileSync('sleep', ['5'])
      const files = spawnSync('git', ['-C', folder, 'ls-files', '-z', '-co', '--exclude-standard'], { encoding: 'utf8' })
      const names = files.status === 0 && files.stdout ? files.stdout.split('\0').filter(Boolean) : readdirSync(folder)
      for (const name of names) if (existsSync(join(folder, name))) cpSync(join(folder, name), join(stage, 'your-project', name), { recursive: true })
    }
    git('archive', '--format=tar.gz', '-o', join(stage, 'app.tar.gz'), commit)
    const job = spawnSync(run, ['--sync', stage, ...request], { stdio: 'inherit' })
    status = job.status ?? 2
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000)
    console.log(`Wall time (queue + run): ${Math.floor(elapsedSec / 60)}m ${elapsedSec % 60}s (requested ${timeLimit}, exit ${status})`)
    const kept = join(repo, '.scratch', 'release-checks', `${new Date().toISOString().replace(/[:.]/g, '-')}-${commit.slice(0, 9)}`)
    const fetched = spawnSync(run, ['--direct', '--remote-dir', remote, '--pull', `results/:${kept}/`, '--', 'test', '-d', 'results'], { stdio: ['ignore', 'ignore', 'inherit'] })
    if (fetched.status === 0) console.log(`Recordings and screenshots: ${kept}`)
    if (mode) {
      const file = join(kept, 'results.json')
      const rows = fetched.status === 0 && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
      const missing = incompleteCases(expected, rows)
      if (!expected.length || missing.length) {
        console.error('Incomplete comparison. Received ' + rows.length + ' of ' + plannedRuns + ' expected results.')
        for (const reason of missing) console.error(reason)
        status ||= 2
      }
      if (mode === '--compare') {
        const missed = compareSelection(rows, plan.checks)
        console.log('Full run compared with ' + rows.filter(row => plan.checks.includes(row.check)).length + ' selected cases.')
        for (const name of missed) console.error('The selection missed ' + name)
        if (missed.length) status ||= 1
      } else console.log('Selected cases only. The full run is still required for release.')
    }
    spawnSync(run, ['--direct', '--', 'rm', '-rf', remote], { stdio: 'ignore' })
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
  process.exitCode = status
}
