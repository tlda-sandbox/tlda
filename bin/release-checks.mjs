#!/usr/bin/env node
// Tries the real app before a release and says what passed and what failed.
//
//   node bin/release-checks.mjs <commit> [--screens laptop,ipad,iphone]
//     [--checks chat,writing] [--settings changed,standard] [--runs N] [--together N]
//
// Sends the commit's source to the check machine, builds it there the way a
// release does, starts a private copy with empty data and made-up people, and
// runs the checks in Chromium and WebKit. Exit 0 means nothing blocks the
// release; anything else means don't release. It never releases anything.
// tests/release-checks/README.md describes the checks and the machine.
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..')
const [commitish, ...rest] = process.argv.slice(2)
if (!commitish || commitish.startsWith('-')) {
  console.error('Usage: node bin/release-checks.mjs <commit> [--checks chat,writing] [--screens laptop,ipad,iphone] [--settings changed,standard] [--runs N] [--together N]')
  process.exit(2)
}
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
const commit = git('rev-parse', '--verify', `${commitish}^{commit}`)
const run = process.env.TLDA_CHECKS_RUN || join(homedir(), 'bin', 'qtm-run')
if (!existsSync(run)) { console.error(`No ${run}, which runs jobs on the check machine. Set TLDA_CHECKS_RUN to its path.`); process.exit(2) }
const root = process.env.TLDA_CHECKS_FOLDER || '/dev/shm/tlda-release-checks'
// Ask the machine for no more than the run needs: a big or long request waits
// longer for its turn, and holds up everyone behind it.
const option = (name, fallback) => { const at = rest.indexOf(`--${name}`); return at < 0 ? fallback : rest[at + 1] }
const count = (name, fallback) => String(option(name, fallback)).split(',').length
const together = Number(option('together', 3))
const turns = Math.ceil(count('checks', 'chat,writing') * count('screens', 'laptop,ipad,iphone') * count('settings', 'changed') * Number(option('runs', 1)) / together)
const minutes = 15 + turns * 12
const remote = `${root}/incoming/${commit.slice(0, 12)}-${process.pid}`

const stage = mkdtempSync(join(tmpdir(), 'tlda-release-checks-'))
let status = 2
try {
  cpSync(join(repo, 'tests', 'release-checks'), stage, { recursive: true })
  git('archive', '--format=tar.gz', '-o', join(stage, 'app.tar.gz'), commit)
  console.log(`Checking ${commit.slice(0, 9)} ${git('log', '-1', '--format=%s', commit)}`)
  const job = spawnSync(run, ['--sync', stage, '--remote-dir', remote, '--cpus', String(together * 6), '--mem', `${16 + together * 8}G`, '--time', `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:00`,
    '--job-name', 'tlda-release-checks', '--', 'bash', 'run.sh', root, commit, ...rest], { stdio: 'inherit' })
  status = job.status ?? 2
  const kept = join(repo, '.scratch', 'release-checks', `${new Date().toISOString().replace(/[:.]/g, '-')}-${commit.slice(0, 9)}`)
  const fetched = spawnSync(run, ['--direct', '--remote-dir', remote, '--pull', `results/:${kept}/`, '--', 'test', '-d', 'results'], { stdio: ['ignore', 'ignore', 'inherit'] })
  if (fetched.status === 0) console.log(`Recordings and screenshots: ${kept}`)
  spawnSync(run, ['--direct', '--', 'rm', '-rf', remote], { stdio: 'ignore' })
} finally {
  rmSync(stage, { recursive: true, force: true })
}
process.exit(status)
