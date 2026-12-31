#!/usr/bin/env node
// One full run of the pinned main revision. No deploy or live server access.
import { execFileSync, spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { firstFailure, outcomes, regressions } from './release-regressions.mjs'

const repo = resolve(import.meta.dirname, '..')
const runner = join(repo, 'bin/release-checks.mjs')
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const sha = git('rev-parse', '--verify', 'refs/heads/main^{commit}')
const remote = process.env.TLDA_CHECKS_RUN || join(homedir(), 'bin', 'qtm-run')
const saved = (script, input) => execFileSync(remote,
  ['--direct', '--remote-dir', 'qtm-runs/release-checks', '--', 'bash', '-ec', script],
  { encoding: 'utf8', input, maxBuffer: 16 * 1024 * 1024 })

function run(commit, step) {
  const filters = step ? ['--checks', step.check, '--screens', step.screen, '--settings', step.settings] : []
  const result = spawnSync(process.execPath, [runner, commit, '--remote-results', ...filters],
    { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (![0, 1].includes(result.status) || !result.stdout) {
    throw result.error || new Error('Checks did not finish at ' + commit + '\n' + result.stderr.slice(-1500))
  }
  return outcomes(JSON.parse(result.stdout))
}

function nightly() {
  if (process.argv.length === 3 && process.argv[2] === '--dry-run') {
    execFileSync(process.execPath, [runner, sha, '--remote-results', '--dry-run'], { stdio: 'inherit' })
    return
  }
  if (process.argv.length !== 2) throw new Error('Usage: node bin/nightly-release-checks.mjs [--dry-run]')
  const raw = saved('if test -f nightly.json; then cat nightly.json; fi')
  const last = raw && JSON.parse(raw)
  const current = run(sha)
  const failures = last ? regressions(new Map(last.steps), current) : []
  if (failures.length) {
    const path = [last.sha, ...git('rev-list', '--first-parent', '--reverse', last.sha + '..' + sha).split('\n').filter(Boolean)]
    const linear = path.length === 1 ? last.sha === sha : git('rev-parse', path[1] + '^1') === last.sha
    // Reuse each repeat for other failures on the same screen.
    const repeats = new Map()
    for (const step of failures) {
      const counts = new Map()
      const diagnosis = linear ? firstFailure(path, step, commit => {
        const n = counts.get(commit) || 0
        counts.set(commit, n + 1)
        const key = JSON.stringify([commit, step.check, step.screen, step.settings, n])
        if (!repeats.has(key)) repeats.set(key, run(commit, step))
        return repeats.get(key)
      }) : 'baseline outside first-parent history'
      console.log([sha, step.check, step.screen, step.settings, step.name, step.problem, diagnosis].filter(Boolean).join(' — '))
    }
  }
  // Replace the previous complete result only after the run and probes finish.
  saved('umask 077; file=$(mktemp ./nightly.XXXXXXXX); cat > "$file"; mv "$file" nightly.json',
    JSON.stringify({ sha, steps: [...current].map(([key, { ok }]) => [key, { ok }]) }))
  if (failures.length) process.exitCode = 1
}

try { nightly() } catch (error) {
  console.error('Incomplete overnight run at ' + sha + '\n' + error.message)
  process.exitCode = 2
}
