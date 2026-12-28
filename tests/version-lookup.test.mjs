import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initProjectStore, projectDir } from '../server/lib/project-store.mjs'
import { historicalRepoDir, versionAt } from '../server/lib/shadow-repo.mjs'

// Importing the project store starts a timer that never ends.
test.after(() => { setTimeout(() => process.exit(), 200) })

test('a version is looked up by the time or reference it is given, whatever that says', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-version-lookup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  initProjectStore(root)
  const repo = join(projectDir('paper'), 'shadow-repo'), git = (args, env = {}) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env } }).trim()
  mkdirSync(repo, { recursive: true }); git(['init', '-q'])
  for (const day of ['01', '05']) git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', `Build ${day}`], { GIT_AUTHOR_DATE: `2026-12-${day}T12:00:00Z`, GIT_COMMITTER_DATE: `2026-12-${day}T12:00:00Z` })
  assert.equal((await versionAt('paper', '2026-12-03T00:00:00Z')).message, 'Build 01')
  assert.equal((await versionAt('paper', Date.UTC(2026, 11, 6))).message, 'Build 05')
  assert.equal(await historicalRepoDir('paper', git(['rev-parse', 'HEAD'])), repo)

  const place = join(root, 'elsewhere'); mkdirSync(place)
  for (const text of [`now"; touch "${place}/a"; echo "`, `$(touch ${place}/b)`, `\`touch ${place}/c\``]) {
    await versionAt('paper', text)
    await historicalRepoDir('paper', text).catch(() => {})
  }
  assert.deepEqual(readdirSync(place), [], 'text is only ever text')
})
