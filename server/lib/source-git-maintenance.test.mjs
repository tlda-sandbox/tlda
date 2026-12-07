import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import express from 'express'
import { BuildQueueStore } from './build-queue-store.mjs'
import { adoptShadowHistoryRef } from './build-runner.mjs'
import { closeProjectStore, initProjectStore } from './project-store.mjs'
import {
  inspectSourceGitPrunePlan,
  listSourceGitRefs,
  measurePackFiles,
  pruneAndRepackSourceGit,
  pruneSourceGitRefsAndScheduleRepack,
  waitForSourceGitMaintenance,
} from './source-git-maintenance.mjs'
import { historySeedRef, proposalRef } from '../../shared/history-seed-ref.mjs'

const execFileAsync = promisify(execFile)
const RECLAIM_CLI = fileURLToPath(new URL('../../bin/reclaim-source-git.mjs', import.meta.url))

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function gitBare(gitDir, ...args) {
  return execFileSync('git', ['--git-dir', gitDir, ...args], { encoding: 'utf8' }).trim()
}

function initWorkRepo(dir) {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-b', 'main')
  git(dir, 'config', 'user.name', 'Test Author')
  git(dir, 'config', 'user.email', 'author@example.test')
  git(dir, 'config', 'commit.gpgsign', 'false')
}

test('pruning history-seeds + duplicate packs shrinks .source-lifecycle/git while keeping refs/tlda/source, shadow-repo fsck-clean, and fast subsequent push negotiation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-git-maint-'))
  const project = 'course-item-maint'
  const projectDir = join(root, 'projects', project)
  const gitDir = join(projectDir, '.source-lifecycle', 'git')
  const shadowDir = join(projectDir, 'shadow-repo')
  const sourceWork = join(root, 'work-unfiltered')
  const filteredWork = join(root, 'work-filtered')

  mkdirSync(projectDir, { recursive: true })
  execFileSync('git', ['init', '--bare', '-q', gitDir])
  await initProjectStore(join(root, 'projects'))
  t.after(async () => {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })

  // Unfiltered course checkout with a 2 MiB binary blob in history
  initWorkRepo(sourceWork)
  writeFileSync(join(sourceWork, 'big-course.bin'), randomBytes(2 * 1024 * 1024))
  writeFileSync(join(sourceWork, 'chapter.qmd'), '# Chapter 1\n\nv1\n')
  git(sourceWork, 'add', '-A')
  git(sourceWork, 'commit', '-qm', 'unfiltered course history')
  const primeSha = git(sourceWork, 'rev-parse', 'HEAD')

  // Filtered shadow-history seed with its own rewritten SHA + 1.5 MiB blob exclusive to the seed
  initWorkRepo(filteredWork)
  writeFileSync(join(filteredWork, 'chapter.qmd'), '# Chapter 1\n\nv1\n')
  writeFileSync(join(filteredWork, 'exclusive-seed.bin'), randomBytes(1536 * 1024))
  git(filteredWork, 'add', '-A')
  git(filteredWork, 'commit', '-qm', 'filtered shadow history')
  const filteredSeedSha = git(filteredWork, 'rev-parse', 'HEAD')

  const daemonId = 'mini:testing'
  const filteredRef = historySeedRef({ daemonId, revision: filteredSeedSha })
  const primeRef = historySeedRef({ daemonId, revision: primeSha })

  // Push both seeds (ordered filtered then prime, matching historySeedPushSpecs)
  git(filteredWork, 'push', '-q', gitDir, `${filteredSeedSha}:${filteredRef}`)
  git(sourceWork, 'push', '-q', gitDir, `${primeSha}:${primeRef}`)

  // Adopt filtered seed into shadow-repo
  assert.equal(await adoptShadowHistoryRef({ name: project, gitDir, ref: filteredRef, head: filteredSeedSha }), true)
  assert.equal(existsSync(join(shadowDir, '.git')), true)

  // Before the first proposal is accepted into refs/tlda/source/<project>,
  // history-seeds MUST be kept so the first proposal still negotiates against the prime!
  const beforeAcceptPlan = await inspectSourceGitPrunePlan({
    gitDir,
    project,
    archived: false,
    shadowAdopted: true,
  })
  assert.equal(beforeAcceptPlan.deleteSeedRefs.length, 0, 'must keep history-seeds until refs/tlda/source/<project> exists')

  // First proposal: parented on unfiltered checkout commit (just like filteredProjectCommit)
  writeFileSync(join(sourceWork, 'chapter.qmd'), '# Chapter 1\n\nv2\n')
  git(sourceWork, 'add', 'chapter.qmd')
  git(sourceWork, 'commit', '-qm', 'settled edit 1')
  const settled1 = git(sourceWork, 'rev-parse', 'HEAD')
  const prop1Sha = git(sourceWork, 'commit-tree', `${settled1}^{tree}`, '-p', settled1, '-m', `tlda project revision\n\nTlda-Build-Tree: ${settled1}`)
  const prop1Ref = proposalRef({ daemonId, branch: 'main', revision: prop1Sha })
  git(sourceWork, 'push', '-q', gitDir, `${prop1Sha}:${prop1Ref}`)
  gitBare(gitDir, 'update-ref', `refs/tlda/source/${project}`, prop1Sha)

  // Pack everything and create a duplicate packfile (simulating un-repacked receive-pack packs)
  gitBare(gitDir, 'repack', '-a', '-d', '-q')
  const packDir = join(gitDir, 'objects', 'pack')
  const existingPacks = readdirSync(packDir).filter(f => f.endsWith('.pack'))
  assert.equal(existingPacks.length, 1)
  const origPack = existingPacks[0]
  const origIdx = origPack.replace(/\.pack$/, '.idx')
  copyFileSync(join(packDir, origPack), join(packDir, 'pack-0000000000000000000000000000000000000001.pack'))
  copyFileSync(join(packDir, origIdx), join(packDir, 'pack-0000000000000000000000000000000000000001.idx'))

  const beforePacks = await measurePackFiles(gitDir)
  assert.equal(beforePacks.packCount, 2)
  assert.ok(beforePacks.packBytes > 6 * 1024 * 1024, `expected >6 MiB before prune/repack, got ${beforePacks.packBytes}`)

  // Prune & repack now that shadow is adopted AND refs/tlda/source/<project> exists
  const result = await pruneAndRepackSourceGit({
    gitDir,
    project,
    archived: false,
    shadowAdopted: true,
    pruneExpire: 'now',
  })

  assert.equal(result.deletedRefs.length, 2, 'both filtered and prime history-seed refs must be pruned')
  assert.equal(result.repacked, true)
  assert.equal(result.packCountAfter, 1)
  assert.ok(result.bytesAfter < beforePacks.packBytes * 0.45, `expected major shrinkage: ${beforePacks.packBytes} -> ${result.bytesAfter}`)

  const remainingRefs = (await listSourceGitRefs(gitDir)).map(r => r.ref)
  assert.equal(remainingRefs.some(r => r.startsWith('refs/tlda/history-seeds/')), false)
  assert.equal(remainingRefs.includes(`refs/tlda/source/${project}`), true)
  assert.equal(remainingRefs.includes(prop1Ref), true, 'current sourceHead proposal ref stays intact')

  // Both repositories pass strict git fsck
  gitBare(gitDir, 'fsck', '--full', '--strict')
  git(shadowDir, 'fsck', '--full', '--strict')

  // Subsequent daemon proposal push negotiates against refs/tlda/source/<project>
  // and transfers ONLY the tiny delta (not the 2 MiB course history!)
  writeFileSync(join(sourceWork, 'chapter.qmd'), '# Chapter 1\n\nv3\n')
  git(sourceWork, 'add', 'chapter.qmd')
  git(sourceWork, 'commit', '-qm', 'settled edit 2')
  const settled2 = git(sourceWork, 'rev-parse', 'HEAD')
  const prop2Sha = git(sourceWork, 'commit-tree', `${settled2}^{tree}`, '-p', prop1Sha, '-p', settled2, '-m', `tlda project revision\n\nTlda-Build-Tree: ${settled2}`)
  const prop2Ref = proposalRef({ daemonId, branch: 'main', revision: prop2Sha })

  const { stderr: pushStderr } = await execFileAsync('git', ['push', '--progress', gitDir, `${prop2Sha}:${prop2Ref}`], {
    cwd: sourceWork,
    encoding: 'utf8',
  })
  const totalMatch = pushStderr.match(/Total\s+(\d+)\b/)
  assert.ok(totalMatch, `expected git push Total count output, got: ${pushStderr}`)
  assert.ok(Number(totalMatch[1]) <= 6, `expected tiny delta push (<=6 objects), got ${totalMatch[1]} objects: ${pushStderr}`)
  assert.match(pushStderr, /\b\d+\s+bytes\b/, `expected sub-KiB delta push (not re-uploading 2 MiB course history): ${pushStderr}`)
})

test('proposal pruning deletes only strictly superseded unprotected proposals and online pruneExpire keeps fresh in-flight loose objects', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-git-props-'))
  const project = 'prop-safety'
  const gitDir = join(root, 'git')
  const work = join(root, 'work')

  execFileSync('git', ['init', '--bare', '-q', gitDir])
  initWorkRepo(work)
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const daemonId = 'mini:testing'
  const makeCommit = (file, content, msg) => {
    writeFileSync(join(work, file), content)
    git(work, 'add', '-A')
    git(work, 'commit', '-qm', msg)
    return git(work, 'rev-parse', 'HEAD')
  }

  const rev1 = makeCommit('a.txt', '1\n', 'rev1') // will be protected scope head
  const rev2 = makeCommit('a.txt', '2\n', 'rev2') // strictly superseded, unprotected -> DELETE
  const rev3 = makeCommit('a.txt', '3\n', 'rev3') // current accepted sourceHead -> KEEP

  // Side branch commit (NOT an ancestor of rev3) -> KEEP on active project
  git(work, 'checkout', '-qb', 'side', rev1)
  const revSide = makeCommit('side.txt', 'side\n', 'revSide')

  // Queued build commit descending from rev3 -> protected -> KEEP
  git(work, 'checkout', '-q', 'main')
  const revQueued = makeCommit('a.txt', '4\n', 'revQueued')

  for (const rev of [rev1, rev2, rev3, revSide, revQueued]) {
    git(work, 'push', '-q', gitDir, `${rev}:${proposalRef({ daemonId, branch: 'main', revision: rev })}`)
  }
  gitBare(gitDir, 'update-ref', `refs/tlda/source/${project}`, rev3)

  // Write a fresh unreachable loose object (simulating concurrent receive-pack / hash-object)
  const freshBlob = execFileSync('git', ['--git-dir', gitDir, 'hash-object', '-w', '--stdin'], {
    input: 'fresh in-flight upload payload\n',
    encoding: 'utf8',
  }).trim()

  const result = await pruneAndRepackSourceGit({
    gitDir,
    project,
    archived: false,
    shadowAdopted: true,
    protectedRevisions: new Set([rev1, revQueued]),
    pruneExpire: '1.hour.ago',
    forceRepack: true,
  })

  assert.deepEqual(
    result.deletedRefs.map(r => r.sha),
    [rev2],
    'only rev2 (strictly superseded and unprotected) may be deleted',
  )
  const keptShas = new Set((await listSourceGitRefs(gitDir)).map(r => r.sha))
  assert.equal(keptShas.has(rev1), true, 'protected scope head rev1 must remain')
  assert.equal(keptShas.has(rev3), true, 'accepted head rev3 must remain')
  assert.equal(keptShas.has(revSide), true, 'non-ancestor side proposal must remain on active project')
  assert.equal(keptShas.has(revQueued), true, 'queued build revision must remain')

  // Fresh in-flight loose object MUST survive online repack with 1.hour.ago grace window
  assert.equal(gitBare(gitDir, 'cat-file', '-t', freshBlob), 'blob')
})

test('archiving and completeBook clear history-seeds immediately and shrink archived repos cleanly', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-source-git-archive-'))
  const archivedZeroSrc = 'scratch-archived'
  const gitZero = join(root, archivedZeroSrc, '.source-lifecycle', 'git')
  const work = join(root, 'work')

  execFileSync('git', ['init', '--bare', '-q', gitZero])
  initWorkRepo(work)
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFileSync(join(work, 'big.bin'), randomBytes(1536 * 1024))
  git(work, 'add', '-A')
  git(work, 'commit', '-qm', 'abandoned scratch')
  const abandonedSha = git(work, 'rev-parse', 'HEAD')
  git(work, 'push', '-q', gitZero, `${abandonedSha}:${proposalRef({ daemonId: 'mini:testing', branch: 'main', revision: abandonedSha })}`)
  git(work, 'push', '-q', gitZero, `${abandonedSha}:${historySeedRef({ daemonId: 'mini:testing', revision: abandonedSha })}`)
  gitBare(gitZero, 'repack', '-a', '-d', '-q')

  const before = await measurePackFiles(gitZero)
  assert.ok(before.packBytes > 1024 * 1024)

  const res = await pruneSourceGitRefsAndScheduleRepack({
    gitDir: gitZero,
    project: archivedZeroSrc,
    archived: true,
    shadowAdopted: false,
    pruneExpire: 'now',
    forceRepack: true,
    log: null,
  })
  assert.equal(res.deletedRefs.length, 2, 'stale seed + proposal refs deleted immediately before repack finishes')
  assert.equal(res.scheduledRepack, true)
  assert.deepEqual(await listSourceGitRefs(gitZero), [])

  await waitForSourceGitMaintenance(gitZero)
  const after = await measurePackFiles(gitZero)
  assert.equal(after.packCount, 0)
  assert.equal(after.packBytes, 0)
})

test('bin/reclaim-source-git.mjs dry-run reports exact savings without mutating, and --apply reclaims while respecting active build queue rows', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-reclaim-cli-'))
  const projectsDir = join(root, 'projects')
  const work = join(root, 'work')
  const seedWork = join(root, 'seed-work')
  mkdirSync(projectsDir, { recursive: true })
  initWorkRepo(work)
  initWorkRepo(seedWork)
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // Build queue DB with one running build on 'active-building'
  const queueDbPath = join(projectsDir, '.build-queue.sqlite')
  const queueStore = new BuildQueueStore(queueDbPath)

  // Project 1: completedBook item with stale seed + superseded proposal + duplicate pack
  const compDir = join(projectsDir, 'book-item-done')
  const compGit = join(compDir, '.source-lifecycle', 'git')
  mkdirSync(join(compDir, 'shadow-repo', '.git'), { recursive: true })
  writeFileSync(join(compDir, 'project.json'), JSON.stringify({ name: 'book-item-done', archived: true, completedBook: { book: 'course', branch: 'tlda/book-item-done' } }))
  execFileSync('git', ['init', '--bare', '-q', compGit])

  writeFileSync(join(work, 'doc.qmd'), 'v1\n')
  git(work, 'add', '-A')
  git(work, 'commit', '-qm', 'v1')
  const v1 = git(work, 'rev-parse', 'HEAD')
  writeFileSync(join(work, 'doc.qmd'), 'v2\n')
  git(work, 'add', '-A')
  git(work, 'commit', '-qm', 'v2')
  const v2 = git(work, 'rev-parse', 'HEAD')

  writeFileSync(join(seedWork, 'exclusive.bin'), randomBytes(1536 * 1024))
  git(seedWork, 'add', '-A')
  git(seedWork, 'commit', '-qm', 'seed')
  const seedSha = git(seedWork, 'rev-parse', 'HEAD')

  git(seedWork, 'push', '-q', compGit, `${seedSha}:${historySeedRef({ daemonId: 'mini:testing', revision: seedSha })}`)
  git(work, 'push', '-q', compGit, `${v1}:${proposalRef({ daemonId: 'mini:testing', branch: 'main', revision: v1 })}`)
  git(work, 'push', '-q', compGit, `${v2}:${proposalRef({ daemonId: 'mini:testing', branch: 'main', revision: v2 })}`)
  gitBare(compGit, 'update-ref', 'refs/tlda/source/book-item-done', v2)
  gitBare(compGit, 'repack', '-a', '-d', '-q')

  // Project 2: active project with a running build on v1 (must NOT prune v1!)
  const activeDir = join(projectsDir, 'active-building')
  const activeGit = join(activeDir, '.source-lifecycle', 'git')
  mkdirSync(join(activeDir, 'shadow-repo', '.git'), { recursive: true })
  writeFileSync(join(activeDir, 'project.json'), JSON.stringify({ name: 'active-building', archived: false }))
  execFileSync('git', ['init', '--bare', '-q', activeGit])
  git(work, 'push', '-q', activeGit, `${v1}:${proposalRef({ daemonId: 'mini:testing', branch: 'main', revision: v1 })}`)
  git(work, 'push', '-q', activeGit, `${v2}:${proposalRef({ daemonId: 'mini:testing', branch: 'main', revision: v2 })}`)
  gitBare(activeGit, 'update-ref', 'refs/tlda/source/active-building', v2)
  const nowIso = new Date().toISOString()
  queueStore.db.prepare(
    "INSERT INTO build_submissions (project, revision, daemon_id, branch, kind, integer_priority, fractional_priority, priority, state, created_at, updated_at) VALUES (?, ?, 'mini:testing', 'main', 'build', 1, 0, 1, 'running', ?, ?)",
  ).run('active-building', v1, nowIso, nowIso)
  queueStore.close?.()

  // Dry run first: zero mutations
  const { stdout: dryStdout } = await execFileAsync(process.execPath, [RECLAIM_CLI, '--projects', projectsDir, '--json'])
  const dry = JSON.parse(dryStdout)
  assert.equal(dry.mode, 'dry-run')
  assert.equal(dry.queueDbAvailable, true)
  assert.equal(dry.seedRefsToDelete, 1)
  assert.equal(dry.proposalRefsToDelete, 2, 'book-item-done v1+v2 pruned; active-building v1 protected by running job, v2 is sourceHead')
  assert.ok(dry.totalEstimatedReclaimBytes > 1024 * 1024)
  // Verify nothing mutated on dry run
  assert.equal((await listSourceGitRefs(compGit)).length, 4)

  // Apply run: reclaims cleanly and preserves protected refs & refs/tlda/source/*
  const { stdout: applyStdout } = await execFileAsync(process.execPath, [RECLAIM_CLI, '--projects', projectsDir, '--apply', '--json'])
  const applied = JSON.parse(applyStdout)
  assert.equal(applied.mode, 'apply')
  assert.ok(applied.totalActualReclaimedBytes > 1024 * 1024)
  assert.deepEqual(
    (await listSourceGitRefs(compGit)).map(r => r.ref),
    ['refs/tlda/source/book-item-done'],
  )
  assert.equal(
    (await listSourceGitRefs(activeGit)).some(r => r.sha === v1 && r.ref.startsWith('refs/tlda/proposals/')),
    true,
    'running build revision v1 must stay protected on active-building',
  )
  gitBare(compGit, 'fsck', '--full', '--strict')
  gitBare(activeGit, 'fsck', '--full', '--strict')

  // Idempotency check: a second --apply run must skip clean single-pack archived repos
  const { stdout: secondStdout } = await execFileAsync(process.execPath, [RECLAIM_CLI, '--projects', projectsDir, '--apply', '--json'])
  const second = JSON.parse(secondStdout)
  assert.equal(second.projectsTouched, 0, 'second --apply run must be a no-op on already-clean repos')
  assert.equal(second.totalRefsToDelete, 0)
  assert.equal(second.entries.some(e => e.project === 'book-item-done' && e.repacked), false, 'clean single-pack archived repo must not be repacked again')
})

test('PATCH /api/projects/:name/archive prunes history-seeds immediately and repacks in background without breaking refs/tlda/source', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tlda-archive-route-maint-'))
  const previousConfig = process.env.TLDA_CONFIG_DIR
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'config', 'server.yaml'), 'primaryBook: book\n')
  process.env.TLDA_CONFIG_DIR = join(root, 'config')

  const { default: projectRoutes } = await import('../routes/projects.mjs')
  const store = await import('./project-store.mjs')
  const app = express()
  app.use(express.json())
  app.use('/api/projects', projectRoutes)
  const server = createServer(app)
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await store.closeProjectStore()
    if (previousConfig === undefined) delete process.env.TLDA_CONFIG_DIR
    else process.env.TLDA_CONFIG_DIR = previousConfig
    rmSync(root, { recursive: true, force: true })
  })

  await store.initProjectStore(join(root, 'projects'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/api/projects`

  store.createProject({ name: 'archived-item', documentRoots: [{ path: 'paper.qmd', format: 'qmd' }] })
  const lifecycle = await store.sourceLifecycleStore('archived-item')
  const gitRepo = await lifecycle.gitRepository()
  const work = join(root, 'work')
  initWorkRepo(work)
  writeFileSync(join(work, 'paper.qmd'), '# Paper\n')
  git(work, 'add', '-A')
  git(work, 'commit', '-qm', 'v1')
  const v1 = git(work, 'rev-parse', 'HEAD')
  git(work, 'push', '-q', gitRepo.gitDir, `${v1}:${historySeedRef({ daemonId: 'mini:testing', revision: v1 })}`)
  git(work, 'push', '-q', gitRepo.gitDir, `${v1}:${proposalRef({ daemonId: 'mini:testing', branch: 'main', revision: v1 })}`)
  gitBare(gitRepo.gitDir, 'update-ref', 'refs/tlda/source/archived-item', v1)

  const res = await fetch(`${base}/archived-item/archive`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ archived: true }),
  })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.ok, true)
  assert.equal(body.archived, true)

  // Stale history-seed and proposal refs are already gone when archive returns
  const refs = (await listSourceGitRefs(gitRepo.gitDir)).map(r => r.ref)
  assert.deepEqual(refs, ['refs/tlda/source/archived-item'])

  await waitForSourceGitMaintenance(gitRepo.gitDir)
  gitBare(gitRepo.gitDir, 'fsck', '--full', '--strict')
})
