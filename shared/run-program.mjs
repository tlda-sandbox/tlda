// Run a program and await its output, as `promisify(execFile)` does.
//
// Starting a program holds up the thread that starts it. On the loaded Mini
// that was 25% of the daemon's time (2027-01-02), and nothing else ran in it
// meanwhile. So the daemon has its programs started on a worker thread, by
// giving that runner here. Every other process starts its own, as before.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const direct = promisify(execFile)
let runner = null

export function setProgramRunner(next) { runner = next }

export async function runProgram(file, args = [], options = {}) {
  if (!runner) return direct(file, args, options)
  try { return await runner(file, args, options) }
  catch (error) {
    // Never dispatched: the runner is closed or broken, and nothing was started.
    if (error?.code === 'ERR_DAEMON_GIT_EXECUTOR_UNAVAILABLE' && error.outcomeUnknown === false) return direct(file, args, options)
    throw error
  }
}
