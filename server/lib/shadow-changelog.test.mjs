import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { closeProjectStore, createProject, initProjectStore, outputDir, updateProject } from './project-store.mjs'
import { readShadowChangelog } from './shadow-changelog.mjs'
import { getShadowRepoDir } from './shadow-repo.mjs'

function initShadowGitRepo(repoDir, fileName) {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
  writeFileSync(join(repoDir, fileName), 'line 1\nline 2\nline 3\n')
  execFileSync('git', ['add', fileName], { cwd: repoDir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], {
    cwd: repoDir,
    env: { ...process.env, GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000' },
  })
  writeFileSync(join(repoDir, fileName), 'line 1\nline 2 modified\nline 3\n')
  execFileSync('git', ['add', fileName], { cwd: repoDir })
  execFileSync('git', ['commit', '-q', '-m', 'edit line 2'], {
    cwd: repoDir,
    env: { ...process.env, GIT_AUTHOR_DATE: '1700000060 +0000', GIT_COMMITTER_DATE: '1700000060 +0000' },
  })
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
}

test('readShadowChangelog omits -U0 when no lookup table exists and passes -U0 when lookup table maps pages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shadow-changelog-test-'))
  const binDir = join(root, 'bin')
  const argsLogPath = join(root, 'git-args.jsonl')
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  mkdirSync(binDir, { recursive: true })
  const wrapperPath = join(binDir, 'git')
  writeFileSync(
    wrapperPath,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${argsLogPath}"\nexec "${realGit}" "$@"\n`,
  )
  chmodSync(wrapperPath, 0o755)
  const originalPath = process.env.PATH

  try {
    await initProjectStore(join(root, 'projects'))

    await createProject({ name: 'qmd-doc', documentRoots: [{ path: 'chapters/intro.qmd', format: 'qmd' }] })
    await updateProject('qmd-doc', { pages: 1 })
    const qmdHead = initShadowGitRepo(getShadowRepoDir('qmd-doc'), 'intro.qmd')

    await createProject({ name: 'tex-doc', documentRoots: [{ path: 'main.tex', format: 'svg' }] })
    await updateProject('tex-doc', { pages: 3 })
    const texHead = initShadowGitRepo(getShadowRepoDir('tex-doc'), 'main.tex')
    mkdirSync(outputDir('tex-doc'), { recursive: true })
    writeFileSync(
      join(outputDir('tex-doc'), 'main-lookup.json'),
      JSON.stringify({
        meta: { texFile: 'main.tex' },
        lines: {
          '1': { page: 1 },
          '2': { page: 2 },
          '3': { page: 3 },
        },
      }),
    )

    process.env.PATH = `${binDir}:${originalPath}`

    const qmdChangelog = await readShadowChangelog('qmd-doc', { limit: null })
    assert.equal(qmdChangelog.totalPages, 1)
    assert.deepEqual(qmdChangelog.commits, [
      {
        hash: qmdHead,
        timestamp: 1700000060000,
        changedPages: [],
      },
    ])

    const texChangelog = await readShadowChangelog('tex-doc', { limit: null })
    assert.equal(texChangelog.totalPages, 3)
    assert.deepEqual(texChangelog.commits, [
      {
        hash: texHead,
        timestamp: 1700000060000,
        changedPages: [2],
      },
    ])

    const recordedInvocations = readFileSync(argsLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
    assert.equal(recordedInvocations.length, 2)
    assert.equal(recordedInvocations[0].includes('-U0'), false, 'unmapped project must not pass -U0 to git log')
    assert.equal(recordedInvocations[0].includes('--diff-filter=M'), true)
    assert.equal(recordedInvocations[1].includes('-U0'), true, 'lookup-mapped project must pass -U0 to git log')
    assert.equal(recordedInvocations[1].includes('--diff-filter=M'), true)
  } finally {
    process.env.PATH = originalPath
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})

test('readShadowChangelog maps hunks in every root to global pages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shadow-changelog-multi-'))
  try {
    await initProjectStore(join(root, 'projects'))
    await createProject({ name: 'two-root', documentRoots: [{ path: 'manuscript.tex', format: 'svg' }] })
    await updateProject('two-root', {
      pages: 8,
      targets: [
        { texBase: 'manuscript', mainFile: 'manuscript.tex', pages: 3 },
        { texBase: 'supplementary_appendix', mainFile: 'supplementary_appendix.tex', pages: 5 },
      ],
    })
    mkdirSync(outputDir('two-root'), { recursive: true })
    writeFileSync(join(outputDir('two-root'), 'manuscript-lookup.json'), JSON.stringify({
      meta: { texFile: 'manuscript.tex' },
      lines: { 1: { page: 1 }, 2: { page: 2 }, 3: { page: 3 } },
    }))
    writeFileSync(join(outputDir('two-root'), 'supplementary_appendix-lookup.json'), JSON.stringify({
      meta: { texFile: 'supplementary_appendix.tex' },
      lines: { 1: { page: 1 }, 2: { page: 1 }, 3: { page: 2 } },
    }))
    const repoDir = getShadowRepoDir('two-root')
    mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'manuscript.tex'), 'line 1\nline 2\nline 3\n')
    writeFileSync(join(repoDir, 'supplementary_appendix.tex'), 'line 1\nline 2\nline 3\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-q', '-m', 'init'], {
      cwd: repoDir,
      env: { ...process.env, GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000' },
    })
    writeFileSync(join(repoDir, 'manuscript.tex'), 'line 1\nline 2 edited\nline 3\n')
    writeFileSync(join(repoDir, 'supplementary_appendix.tex'), 'line 1\nline 2\nline 3 edited\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-q', '-m', 'edit both roots'], {
      cwd: repoDir,
      env: { ...process.env, GIT_AUTHOR_DATE: '1700000060 +0000', GIT_COMMITTER_DATE: '1700000060 +0000' },
    })
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()

    const changelog = await readShadowChangelog('two-root', { limit: null })
    assert.equal(changelog.totalPages, 8)
    assert.deepEqual(changelog.commits, [{
      hash: head,
      timestamp: 1700000060000,
      changedPages: [2, 5],
    }])
  } finally {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a change is on the page where its text is now, whatever its line and file were then', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shadow-changelog-moved-'))
  try {
    await initProjectStore(join(root, 'projects'))
    await createProject({ name: 'moved', documentRoots: [{ path: 'main.tex', format: 'svg' }] })
    await updateProject('moved', { pages: 9 })
    mkdirSync(outputDir('moved'), { recursive: true })
    const repoDir = getShadowRepoDir('moved')
    mkdirSync(join(repoDir, 'sections'), { recursive: true })
    const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim()
    git('init', '-q'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'Test')
    let text = Array.from({ length: 300 }, (_, i) => `sentence ${i}`)
    let file = 'sections/start.tex', at = 1700000000
    const commit = () => {
      writeFileSync(join(repoDir, file), `${text.join('\n')}\n`)
      git('add', '-A')
      execFileSync('git', ['commit', '-q', '-m', 'build'], { cwd: repoDir, env: { ...process.env, GIT_AUTHOR_DATE: `${at += 60} +0000`, GIT_COMMITTER_DATE: `${at} +0000` } })
      return git('rev-parse', 'HEAD')
    }
    const edit = (index, words) => { text = text.with(text.findIndex(line => line.startsWith(`sentence ${index}`)), `sentence ${index} ${words}`) }
    commit()
    // What looks like a header in the text is text.
    edit(250, 'first'); text = text.toSpliced(251, 0, '++ b/other.tex', '@@ -1 +1 @@')
    const late = commit()
    git('mv', file, 'sections/part.tex'); file = 'sections/part.tex'; edit(10, 'as it moved')
    const moving = commit()
    // Everything after it goes 200 lines down.
    text = [...text.slice(0, 100), ...Array.from({ length: 200 }, (_, i) => `new ${i}`), ...text.slice(100)]
    const added = commit()
    edit(120, 'changed'); edit(20, 'changed')
    const both = commit()
    text = text.filter(line => !line.startsWith('sentence 200'))
    const cut = commit()

    const page = line => Math.ceil(line / 60)
    writeFileSync(join(outputDir('moved'), 'main-lookup.json'), JSON.stringify({
      meta: { texFile: 'main.tex' },
      // Only every tenth line has a place of its own.
      lines: Object.fromEntries(text.map((_, i) => i + 1).filter(line => line % 10 === 0).map(line => [`part.tex:${line}`, { page: page(line) }])),
    }))
    const pages = Object.fromEntries((await readShadowChangelog('moved', { limit: null })).commits.map(({ hash, changedPages }) => [hash, changedPages]))
    assert.deepEqual(pages[cut], [page(400)])
    assert.deepEqual(pages[both], [page(20), page(320)])
    assert.deepEqual(pages[added], [2, 3, 4, 5])
    assert.deepEqual(pages[moving], [1])
    assert.deepEqual(pages[late], [page(450)])
  } finally {
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  }
})
