#!/usr/bin/env node
// Attended only. Both Git tips stay put. The iMac waits for the Mini's
// verification before accepting the switch, and recovers on an early EOF.
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const full = /^[a-f0-9]{40}$/

export async function rollback(expected, local, remote, allowUnverified = false) {
  if (!full.test(expected)) throw new Error('Usage: node bin/rollback.mjs --expect <full-served-sha> [--allow-unverified-formats]')
  const unlock = local.lock(expected)
  let session, target, accepted, switched = false, decisionSent = false
  try {
    local.verify(expected)
    session = remote(expected, allowUnverified)
    const plan = await session.read('target')
    target = plan.sha
    accepted = plan.accepted
    if (!full.test(target) || !full.test(accepted) || target === expected || ![target, expected].includes(accepted)) {
      throw new Error('The retained pair does not match the accepted tip')
    }
    local.check(expected, target, accepted)
    session.send('switch')
    const served = await session.read('verified')
    if (served.sha !== target || served.accepted !== accepted) throw new Error('Server confirmed a different pair')
    local.check(expected, target, accepted)
    switched = true
    local.move(expected, target)
    local.verify(target)
    session.send('accept')
    decisionSent = true
    await session.finish()
    unlock()
    return { served: target, accepted }
  } catch (error) {
    if (!session) { unlock(); throw error }
    let failure
    try {
      if (switched && !decisionSent && local.current() === target) local.move(target, expected)
    } catch (problem) { failure = problem }
    session.abort()
    await session.finish().catch(() => {})
    try {
      // A lost SSH acknowledgement after acceptance can leave the pair
      // serving the target. Never undo just one side in that interval.
      local.verify(decisionSent ? target : expected)
      if (failure) throw failure
    } catch (problem) {
      local.hold()
      throw new Error(error.message + '. Recovery unverified, deploy lock held. ' + problem.message)
    }
    unlock()
    throw error
  }
}

function launcher(expected, allowUnverified) {
  const child = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'imac',
    '/opt/homebrew/bin/node "$HOME/apps/tlda/bin/role-deploy.mjs" rollback "$HOME/apps/tlda" ' + expected +
      (allowUnverified ? ' --allow-unverified-formats' : '')],
    { stdio: ['pipe', 'pipe', 'inherit'] })
  const closed = once(child, 'close').then(([status]) => status, () => -1)
  const lines = createInterface({ input: child.stdout, terminal: false })[Symbol.asyncIterator]()
  child.stdin.on('error', () => child.stdin.destroy())
  return {
    async read(phase) {
      const { value } = await lines.next()
      const [event, sha, accepted] = (value || '').split(' ')
      if (event !== phase) throw new Error('Receiver did not confirm ' + phase)
      return { sha, accepted }
    },
    send(message) {
      if (!child.stdin.writable) throw new Error('Receiver connection closed before ' + message)
      child.stdin.write(message + '\n')
    },
    abort() { child.stdin.end() },
    async finish() {
      child.stdin.end()
      const status = await closed
      if (status !== 0) throw new Error('Receiver exited ' + status)
    },
  }
}

function mini() {
  const root = process.env.TLDA_DEPLOY_DIR || join(homedir(), 'work/deploy')
  const lock = join(root, 'locks/imac-testing.lock')
  const hook = join(root, 'hooks/post-receive-deploy.sh')
  const link = join(root, 'testing-current')
  const runtime = sha => join(root, 'testing-releases', sha)
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()
  const current = () => readlinkSync(link)
  return {
    lock(sha) {
      // Match holder_signature exactly. macOS ps pads lstart with spaces.
      // Shell substitution removes only newlines, then tr leaves one space.
      const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8' })
        .replace(/ +/g, ' ').replace(/\n+$/, '')
      const token = [process.pid, started, 'rollback ' + sha].join('\t') + '\n'
      writeFileSync(lock, token, { flag: 'wx', mode: 0o600 })
      return () => {
        if (readFileSync(lock, 'utf8') !== token) throw new Error('Deployment lock changed at ' + lock)
        rmSync(lock)
      }
    },
    // The receive hook treats an empty lock as unresolved, independent of PID.
    hold() { writeFileSync(lock, '') },
    current() { return current().split('/').at(-1) },
    check(from, to, accepted) {
      const refs = git(join(root, 'testing'), 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/main', 'refs/heads/daemon')
      if (refs !== 'refs/heads/main ' + accepted || current() !== runtime(from)) {
        throw new Error('Mini deployment changed or has an override. Observed ' + refs + ' and ' + current())
      }
      if (!readFileSync(hook, 'utf8').includes('--switch-prebuilt')) throw new Error('Installed hook lacks prebuilt runtime support')
      for (const sha of [from, to]) {
        const tree = runtime(sha)
        if (!existsSync(join(tree, 'node_modules')) || git(tree, 'rev-parse', 'HEAD') !== sha ||
            git(tree, 'status', '--porcelain', '--untracked-files=all')) throw new Error('Missing or changed runtime at ' + tree)
      }
    },
    move(from, to) {
      execFileSync('bash', [hook, '--switch-prebuilt', from, to], { stdio: ['ignore', 'inherit', 'inherit'],
        env: { HOME: homedir(), PATH: process.env.PATH, DEPLOY_ROOT: root, DEPLOY_REPO_NAME: 'testing' } })
    },
    verify(sha) {
      execFileSync(process.execPath, [join(import.meta.dirname, 'verify-deploy.mjs'), sha, '--current-link', link], { stdio: 'inherit' })
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const start = Date.now()
  try {
    const [, , flag, expected, ...rest] = process.argv
    const override = rest.length === 1 && rest[0] === '--allow-unverified-formats'
    const result = await rollback(flag === '--expect' && (!rest.length || override) ? expected : '', mini(), launcher, override)
    console.log(`Verified ${result.served} in ${(Date.now() - start) / 1000}s. Accepted tip remains ${result.accepted}.`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
