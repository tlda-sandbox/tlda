import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { isOverleafRemote, pushApprovalReference } from '../bin/overleaf-pre-push.mjs'

const helper = fileURLToPath(new URL('../bin/overleaf-pre-push.mjs', import.meta.url))
const quote = value => `'${value.replaceAll("'", "'\\''")}'`
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')

test('remote and reference recognition, without contacting any service', () => {
  for (const destination of ['https://git.overleaf.com/project', 'ssh://git@git.overleaf.com/project', 'git@git.overleaf.com:project', 'git.overleaf.com:project']) {
    assert.equal(isOverleafRemote('alias', destination), true)
  }
  for (const destination of ['./git.overleaf.com:project', '/tmp/git.overleaf.com:project', 'folder/git.overleaf.com:project', 'git.overleaf.com/project', 'C:/git.overleaf.com:project']) {
    assert.equal(isOverleafRemote('alias', destination), false)
  }
  assert.equal(isOverleafRemote('overleaf', '/local/bare.git'), true)
  assert.equal(isOverleafRemote('origin', 'https://git.overleaf.com.example.org/project'), false)
  assert.equal(isOverleafRemote('origin', 'https://example.org/git.overleaf.com'), false)
  assert.equal(pushApprovalReference('12345'), 'chat#12345')
  assert.equal(pushApprovalReference('chat#12345'), 'chat#12345')
  for (const value of ['', 'yes', 'get it done', 'report#12345', 'chat#0', '-1', 'chat#9007199254740992']) {
    assert.equal(pushApprovalReference(value), null)
  }
})

test('real local git pushes refuse missing approval and preserve existing hooks and primary tracking', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'tlda-overleaf-approval-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const AGENT_KEYS = new Set(['FLEET_ID', 'FLEET_MINT_ID', 'FLEET_LOCAL_ID', 'FLEET_HARNESS', 'TLDA_AGENT_CONFIG_DIR', 'TLDA_FENCED_SHELL', 'CLAUDECODE', 'ANTIGRAVITY_AGENTAPI_EXE', 'TLDA_REMOTE_PUSH'])
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && !AGENT_KEYS.has(key) && key !== 'TLDA_PUSH_APPROVAL_ID' && key !== 'OVERLEAF_PUSH_APPROVED'))
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' })
  const repo = path.join(root, 'paper')
  const run = (cwd, args, extra = {}) => {
    const result = spawnSync('git', args, { cwd, env: { ...env, ...extra }, encoding: 'utf8' })
    assert.ifError(result.error)
    return result
  }
  const git = (...args) => {
    const result = run(repo, args)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const checked = (cwd, args) => {
    const result = run(cwd, args)
    assert.equal(result.status, 0, result.stderr)
  }
  checked(root, ['init', '--initial-branch=main', repo])
  for (const name of ['origin', 'overleaf', 'coauthor']) {
    const bare = path.join(root, `${name}.git`)
    checked(root, ['init', '--bare', bare])
    git('remote', 'add', name, bare)
  }
  git('config', 'user.name', 'Local approval control')
  git('config', 'user.email', 'control@example.invalid')
  writeFileSync(path.join(repo, 'paper.txt'), 'Local control only. No paper content.\n')
  git('add', 'paper.txt')
  git('commit', '-m', 'Local control')
  git('push', '--set-upstream', 'origin', 'main')
  const config = path.join(repo, '.git/config')
  const initialConfig = readFileSync(config, 'utf8')
  const initialTracking = [git('config', 'branch.main.remote'), git('config', 'branch.main.merge')]
  const oldHook = path.join(repo, '.git/hooks/pre-push.existing')
  const argsLog = path.join(root, 'existing-hook-args')
  const stdinLog = path.join(root, 'existing-hook-stdin')
  const refuse = path.join(root, 'existing-hook-refusal')
  writeFileSync(oldHook, `#!/bin/sh\nprintf '%s\\n' "$@" > ${quote(argsLog)}\ncat > ${quote(stdinLog)}\nif [ -f ${quote(refuse)} ]; then echo 'Existing hook refused' >&2; exit 23; fi\n`, { mode: 0o755 })
  const oldHookHash = digest(oldHook)
  writeFileSync(path.join(repo, '.git/hooks/pre-push'), `#!/bin/sh\n${quote(process.execPath)} ${quote(helper)} "$@" || exit "$?"\nexec ${quote(oldHook)} "$@"\n`, { mode: 0o755 })
  const head = git('rev-parse', 'HEAD')
  const targetHead = name => run(root, ['--git-dir', path.join(root, `${name}.git`), 'rev-parse', '--verify', 'refs/heads/main'])
  const push = (name, approval) => run(repo, ['push', name, 'main'], approval === undefined ? {} : { TLDA_PUSH_APPROVAL_ID: approval })
  const outcomes = []
  for (const approval of [undefined, 'yes', 'get it done', 'report#12345']) {
    const result = push('overleaf', approval)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /explicitly approving pushing this work/)
    assert.match(result.stderr, /request to have the work done is not approval to push/)
    assert.notEqual(targetHead('overleaf').status, 0)
    outcomes.push({ action: 'overleaf push', approval: approval ?? 'absent', exit: result.status, remoteUnchanged: true })
  }
  // This deliberately fabricated id is a syntax control on a local remote, not human authorization.
  const approved = push('overleaf', 'chat#12345')
  assert.equal(approved.status, 0, approved.stderr)
  assert.match(approved.stderr, /caller asserts.*does not verify/)
  assert.equal(targetHead('overleaf').stdout.trim(), head)
  assert.equal(readFileSync(argsLog, 'utf8'), `overleaf\n${path.join(root, 'overleaf.git')}\n`)
  assert.equal(readFileSync(stdinLog, 'utf8'), `refs/heads/main ${head} refs/heads/main ${'0'.repeat(40)}\n`)
  outcomes.push({ action: 'overleaf push with explicit chat reference', exit: approved.status, existingHookReceivedExactArgsAndRefStream: true })
  writeFileSync(path.join(repo, 'paper.txt'), 'Second local control.\n')
  git('commit', '-am', 'Next local push')
  const secondHead = git('rev-parse', 'HEAD')
  const next = push('overleaf')
  assert.notEqual(next.status, 0)
  assert.equal(targetHead('overleaf').stdout.trim(), head)
  outcomes.push({ action: 'next overleaf push without reference', exit: next.status, approvalNotPersisted: true })
  const ordinary = push('origin')
  assert.equal(ordinary.status, 0, ordinary.stderr)
  assert.equal(targetHead('origin').stdout.trim(), secondHead)
  assert.deepEqual([git('config', 'branch.main.remote'), git('config', 'branch.main.merge')], initialTracking)
  assert.equal(readFileSync(config, 'utf8'), initialConfig)
  outcomes.push({ action: 'ordinary primary push without reference', exit: ordinary.status, configAndTrackingUnchanged: true })
  // Classification is confined to this disposable test checkout; no real remote is reconfigured.
  git('config', 'remote.coauthor.tldaApprovalRequired', 'true')
  const coauthorDenied = push('coauthor')
  assert.notEqual(coauthorDenied.status, 0)
  assert.notEqual(targetHead('coauthor').status, 0)
  const coauthorAllowed = push('coauthor', '12345')
  assert.equal(coauthorAllowed.status, 0, coauthorAllowed.stderr)
  assert.equal(targetHead('coauthor').stdout.trim(), secondHead)
  outcomes.push({ action: 'classified coauthor push', missingReferenceExit: coauthorDenied.status, explicitReferenceExit: coauthorAllowed.status })
  writeFileSync(refuse, 'Existing hook still controls the push.\n')
  const existingDenied = push('overleaf', 'chat#12345')
  assert.notEqual(existingDenied.status, 0)
  assert.match(existingDenied.stderr, /Existing hook refused/)
  assert.equal(targetHead('overleaf').stdout.trim(), head)
  assert.equal(digest(oldHook), oldHookHash)
  assert.equal(readFileSync(stdinLog, 'utf8'), `refs/heads/main ${secondHead} refs/heads/main ${head}\n`)
  assert.deepEqual([git('config', 'branch.main.remote'), git('config', 'branch.main.merge')], ['origin', 'refs/heads/main'])
  outcomes.push({ action: 'explicit reference plus existing hook refusal', exit: existingDenied.status, remoteUnchanged: true, existingHookBytesUnchanged: true })
  rmSync(refuse)
  // bash-guard's variable and format are accepted too; its malformed values are not.
  for (const approval of ['yes', 'chat#', 'report#12345']) {
    const refused = run(repo, ['push', 'overleaf', 'main'], { OVERLEAF_PUSH_APPROVED: approval })
    assert.notEqual(refused.status, 0)
    assert.equal(targetHead('overleaf').stdout.trim(), head)
  }
  // Deliberately fabricated syntax control on a local remote, as above.
  const guardNamed = run(repo, ['push', 'overleaf', 'main'], { OVERLEAF_PUSH_APPROVED: '#12345' })
  assert.equal(guardNamed.status, 0, guardNamed.stderr)
  assert.equal(targetHead('overleaf').stdout.trim(), secondHead)
  outcomes.push({ action: 'overleaf push with OVERLEAF_PUSH_APPROVED=#<id>', exit: guardNamed.status })

  // Agent sessions must never run raw `git push` to Overleaf, even with an approval env var.
  writeFileSync(path.join(repo, 'paper.txt'), 'Third local control.\n')
  git('commit', '-am', 'Third local push')
  const thirdHead = git('rev-parse', 'HEAD')
  for (const extra of [
    { FLEET_ID: 'fleet:test-agent', TLDA_PUSH_APPROVAL_ID: 'chat#12345' },
    { CLAUDECODE: '1', OVERLEAF_PUSH_APPROVED: 'chat#12345' },
  ]) {
    const rawAgentPush = run(repo, ['push', 'overleaf', 'main'], extra)
    assert.notEqual(rawAgentPush.status, 0)
    assert.match(rawAgentPush.stderr, /agents may not run raw `git push`/i)
    assert.match(rawAgentPush.stderr, /tlda project remote push overleaf/)
    assert.equal(targetHead('overleaf').stdout.trim(), secondHead)
  }
  const tldaRemotePush = run(repo, ['push', 'overleaf', 'main'], {
    FLEET_ID: 'fleet:test-agent',
    TLDA_REMOTE_PUSH: '1',
    TLDA_PUSH_APPROVAL_ID: 'chat#12345',
  })
  assert.equal(tldaRemotePush.status, 0, tldaRemotePush.stderr)
  assert.equal(targetHead('overleaf').stdout.trim(), thirdHead)
  outcomes.push({ action: 'agent raw push refused; TLDA_REMOTE_PUSH=1 with approval accepted', exit: tldaRemotePush.status })
  t.diagnostic(JSON.stringify({ surface: 'real git push to disposable local bare remotes only', outcomes }))
})

test('createGitRemotes.push refuses detached off-branch commits not reachable from HEAD', async t => {
  const { createGitRemotes } = await import('../shared/git-remotes.mjs')
  const root = mkdtempSync(path.join(tmpdir(), 'tlda-remote-offbranch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = path.join(root, 'paper')
  const bare = path.join(root, 'overleaf.git')
  const cleanEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' }
  const runGit = (cwd, args) => {
    const res = spawnSync('git', args, { cwd, env: cleanEnv, encoding: 'utf8' })
    assert.equal(res.status, 0, res.stderr)
    return res.stdout.trim()
  }
  runGit(root, ['init', '--initial-branch=main', repo])
  runGit(root, ['init', '--bare', bare])
  runGit(repo, ['remote', 'add', 'overleaf', bare])
  runGit(repo, ['config', 'user.name', 'Test'])
  runGit(repo, ['config', 'user.email', 'test@example.invalid'])
  writeFileSync(path.join(repo, 'a.txt'), 'v1\n')
  runGit(repo, ['add', 'a.txt'])
  runGit(repo, ['commit', '-m', 'base'])
  const tree = runGit(repo, ['rev-parse', 'HEAD^{tree}'])
  const synthetic = runGit(repo, ['commit-tree', tree, '-m', 'detached synthetic'])
  const remotes = createGitRemotes({ sourceDir: repo })
  await assert.rejects(
    remotes.push('overleaf', 'main', synthetic),
    /not an ancestor of HEAD/,
  )
})
