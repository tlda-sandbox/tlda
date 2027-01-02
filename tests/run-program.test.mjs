import test from 'node:test'
import assert from 'node:assert/strict'
import { createDaemonGitExecutor } from '../daemon/git-executor.mjs'
import { runProgram, setProgramRunner } from '../shared/run-program.mjs'

const script = code => [['-e', code], { encoding: 'utf8' }]

test('a program gives the same output, failure and timeout through the daemon worker as directly', async t => {
  const executor = createDaemonGitExecutor({ niced: false })
  t.after(() => { setProgramRunner(null); return executor.close() })
  const all = async () => {
    const ok = await runProgram(process.execPath, ...script('console.log(process.env.X, process.cwd() === "/"); console.error("e")').map((v, i) => i ? { ...v, cwd: '/', env: { ...process.env, X: 'x' } } : v))
    const failed = await runProgram(process.execPath, ...script('console.log("partial"); process.exit(3)')).catch(error => error)
    const late = await runProgram(process.execPath, ['-e', 'setTimeout(() => {}, 9000)'], { timeout: 200 }).catch(error => error)
    const absent = await runProgram('no-such-program-here', []).catch(error => error)
    return { ok, failed: [failed.code, failed.stdout], late: [late.killed, late.signal], absent: absent.code }
  }
  const direct = await all()
  assert.deepEqual(direct, { ok: { stdout: 'x true\n', stderr: 'e\n' }, failed: [3, 'partial\n'], late: [true, 'SIGTERM'], absent: 'ENOENT' })
  let through = 0
  setProgramRunner((...call) => { through++; return executor.execFile(...call) })
  assert.deepEqual(await all(), direct)
  assert.equal(through, 4)
})

test('programs are not niced unless the executor is for source sync, and a closed executor is stood in for', async t => {
  const niceness = async options => {
    const executor = createDaemonGitExecutor(options)
    setProgramRunner(executor.execFile)
    const { stdout } = await runProgram(process.execPath, ...script('setTimeout(() => console.log(require("os").getPriority()), 200)'))
    await executor.close()
    return Number(stdout)
  }
  t.after(() => setProgramRunner(null))
  const own = (await import('node:os')).getPriority()
  assert.equal(await niceness({ niced: false }), own)
  assert.ok(await niceness({}) > own)
  assert.equal((await runProgram(process.execPath, ...script('console.log("still")'))).stdout, 'still\n')
})

test('letting go of the worker leaves a program under way to finish, and starts the next one directly', async t => {
  const executor = createDaemonGitExecutor({ niced: false })
  t.after(() => { setProgramRunner(null); return executor.close() })
  setProgramRunner(executor.execFile)
  const running = runProgram(process.execPath, ...script('setTimeout(() => console.log("finished"), 300)'))
  setProgramRunner(null)
  assert.equal((await runProgram(process.execPath, ...script('console.log("direct")'))).stdout, 'direct\n')
  assert.equal((await running).stdout, 'finished\n')
})
