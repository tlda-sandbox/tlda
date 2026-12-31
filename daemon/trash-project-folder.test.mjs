/** Removing a project takes its folder only when the folder was made for it. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { moveToTrash } from '../shared/move-to-trash.mjs'
import { trashProjectFolder } from './trash-project-folder.mjs'

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { stdio: 'pipe' })

function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tlda-trash-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = name => {
    const dir = join(root, name)
    mkdirSync(dir)
    git(dir, 'init', '-q')
    writeFileSync(join(dir, 'a.md'), 'a')
    git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'a')
    return dir
  }
  const remove = async (sourceDir, { createdAt = new Date().toISOString(), others = [], trash } = {}) => {
    const unlinked = []
    const result = await trashProjectFolder({
      project: 'p', createdAt, trash: trash || (path => moveToTrash(path, { home: join(root, 'home'), system: 'darwin' })),
      sourceSync: { getSourceDir: () => sourceDir, bindingRecords: () => [{ project: 'p', sourceDir }, ...others] },
      unlinkSource: async params => { unlinked.push(params) },
    })
    assert.deepEqual(unlinked, [{ project: 'p', sourceDir }], 'the project is detached either way')
    return result
  }
  return { root, repo, remove }
}

test('a folder made for the project goes to the Trash whole, and a second of the same name does not replace it', async t => {
  const { root, repo, remove } = setup(t)
  const first = await remove(repo('made'))
  assert.equal(first.trashedTo, join(root, 'home', '.Trash', 'made'))
  assert.ok(existsSync(join(first.trashedTo, 'a.md')))
  const second = await remove(repo('made'))
  assert.notEqual(second.trashedTo, first.trashedTo)
  assert.ok(existsSync(join(first.trashedTo, '.git')) && existsSync(join(second.trashedTo, '.git')))
})

test('a clone of a folder on this machine goes', async t => {
  const { root, repo, remove } = setup(t)
  const original = repo('original')
  git(root, 'clone', '-q', original, join(root, 'copy'))
  assert.equal((await remove(join(root, 'copy'))).stays, null)
  assert.ok(existsSync(original))
})

test('a folder that is anybody else\'s stays', async t => {
  const { root, repo, remove } = setup(t)
  const stays = async (dir, reason, options) => {
    const result = await remove(dir, options)
    assert.match(result.stays, reason)
    assert.equal(result.trashedTo, null)
    assert.ok(existsSync(dir))
  }
  await stays(repo('older'), /older than the project/, { createdAt: new Date(Date.now() + 2 * 86400_000).toISOString() })
  const kept = repo('kept'); git(kept, 'remote', 'add', 'origin', 'git@example.com:me/kept.git')
  await stays(kept, /has the remote origin/)
  const shared = repo('shared'); mkdirSync(join(shared, 'sub'))
  await stays(shared, /project other uses it/, { others: [{ project: 'other', sourceDir: join(shared, 'sub') }] })
  await stays(join(shared, 'sub'), /part of the repository/)
  const main = repo('main'); git(main, 'worktree', 'add', '-q', join(root, 'tree'))
  await stays(join(root, 'tree'), /worktree of the repository/)
  await stays(main, /1 other worktree/)
  await stays(repo('stuck'), /could not be moved to the Trash \(no room\)/, { trash: async () => { throw new Error('no room') } })
})
