import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createGitProjectSync } from './git-project-sync.mjs'

const execFile = promisify(execFileCb)
const REMOTE = 'https://server.example.test/git/workspace'

test('cross-linked markdown roots do not demote each other into a dependency cycle', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-md-cycle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  const git = args => execFile('git', args, { cwd: checkout, encoding: 'utf8' })
  await execFile('git', ['init', '-b', 'main', checkout])
  await git(['config', 'user.name', 'author'])
  await git(['config', 'user.email', 'author@example.test'])
  writeFileSync(join(checkout, 'index.md'), '# Start\n\nSee [Roadmap](roadmap.md).\n')
  writeFileSync(join(checkout, 'roadmap.md'), '# Roadmap\n\nBack to [Start](index.md).\n')
  await git(['add', '-A'])
  await git(['commit', '-m', 'base'])

  let pushed = 0
  const runGit = async (args, options = {}) => {
    if (args.includes('push')) {
      pushed += 1
      return { stdout: `To ${REMOTE}\n*\tHEAD:refs/tlda/proposals/x\t[new reference]\nDone\n`, stderr: '' }
    }
    if (args.includes('fetch') || args.includes('ls-remote')) return { stdout: '', stderr: '' }
    return execFile('git', args, { cwd: checkout, encoding: 'utf8', timeout: 30000, ...options })
  }

  const sync = createGitProjectSync({
    sourceDir: checkout,
    project: 'workspace',
    daemonId: 'daemon',
    bindingId: 'workspace',
    remote: REMOTE,
    documentRoots: ['index.md', 'roadmap.md'],
    runGit,
    log: { info() {}, warn() {} },
  })
  await sync.standOnWorkBranch()

  writeFileSync(join(checkout, 'roadmap.md'), '# Roadmap\n\nUpdated. Back to [Start](index.md).\n')
  const settled = await sync.editClusterSettled({ explicitOperation: 'edit' })
  assert.equal(pushed, 1, 'cross-linked markdown workspace must settle and push cleanly')
  assert.deepEqual(settled.dropped, [], 'neither root should be dropped')
})
