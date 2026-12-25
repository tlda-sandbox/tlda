#!/usr/bin/env node

import { spawn } from 'node:child_process'
import os from 'node:os'

import { ROOT, discoverTests } from './lib/discover-tests.mjs'

const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_OUTPUT_LIMIT = 12_000

function parsePositiveInteger(name, fallback) {
  const value = Number(process.env[name])
  return Number.isInteger(value) && value > 0 ? value : fallback
}

// Every test process this runner currently has alive. It exists so that the
// runner dying does not leave them behind.
//
// WHEN THE RUNNER DIES, ITS TESTS DO NOT. Nothing reaps them: they reparent to
// PID 1 and keep running, and a hanging test file then burns a core forever.
// Measured 2026-10-31: five orphans from one suite run were still going
// **1h42m-1h45m later**, holding this machine at load average 26.5, and they
// were exactly the five files that had hung -- `test/index-chat-filter-commit`,
// `tests/build-error-pill-dismissal`, `tests/chat-anchored-flow-layout`,
// `tests/chat-arrival-settle`, `tests/chat-offscreen-growth-keeps-reading-position`.
// Reaping them dropped the load to 13.6 within seconds. The leak compounds:
// each orphan makes the NEXT run likelier to blow the budget, which leaks
// another, so a suite's timings degrade until somebody notices by hand.
//
// IT IS THE RUNNER'S DEATH, NOT THE TIMEOUT. The timeout path below is fine --
// measured, a SIGTERM to the spawned process takes its `--test-isolation=process`
// worker down with it and leaves nothing behind. What leaks is an unhandled
// signal to the runner itself: Ctrl-C, a `pkill`, a session ending. Measured
// both ways on a file known to hang: SIGTERM to an unhandled runner left 2
// processes at ppid 1, and so did SIGKILL. Spawning the children `detached`
// into their own process group does NOT help -- also measured, also 2 -- and it
// costs signal reach, because a detached child stops receiving the group's
// Ctrl-C. So the fix is to handle the signals that CAN be handled.
//
// SIGKILL remains unfixable here, as it must: the runner gets no chance to run
// anything. That case needs a sweep at startup, which is a bigger decision than
// this file should take on its own.
const live = new Set()

// SIGTERM FIRST, AND THAT ORDER IS THE WHOLE TRICK. The process this runner
// spawns is a supervisor; the test itself runs under it as a worker, because
// `node --test` isolates per file. On SIGTERM the supervisor takes its worker
// down with it and leaves nothing -- that is why the per-file timeout below has
// never leaked. SIGKILL gives it no such chance, so the worker is orphaned.
//
// Measured 2026-10-31 while writing this: killing the children with SIGKILL
// straight away left exactly one process at ppid 1 per hanging file, which is
// the worker. SIGTERM, a grace period, then SIGKILL for anything still there
// leaves none.
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }

for (const signal of Object.keys(SIGNAL_EXIT)) {
  process.on(signal, () => {
    for (const child of live) {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
    }
    // Let each supervisor reap its own worker, then take out whatever ignored
    // the polite request. The handler cannot await, so this is a timer and the
    // exit rides on the end of it.
    setTimeout(() => {
      for (const child of live) {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
      }
      live.clear()
      process.exit(SIGNAL_EXIT[signal])
    }, 2_000)
  })
}

function runOne(file, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, ['--import', 'tsx', '--test', file], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: process.env.NODE_ENV || 'test' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    live.add(child)
    let output = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 2_000).unref()
    }, timeoutMs)

    child.stdout.on('data', (chunk) => { output += chunk })
    child.stderr.on('data', (chunk) => { output += chunk })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      live.delete(child)
      resolve({
        file,
        code,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        output,
      })
    })
  })
}

function printResult(result) {
  const seconds = (result.durationMs / 1000).toFixed(1)
  if (!result.timedOut && result.code === 0) {
    console.log(`PASS ${result.file} (${seconds}s)`)
    return
  }

  const status = result.timedOut ? 'TIMEOUT' : `FAIL exit ${result.code ?? result.signal}`
  console.error(`\n${status} ${result.file} (${seconds}s)`)
  const trimmed = result.output.trim()
  if (trimmed) {
    const limit = parsePositiveInteger('TLDA_TEST_OUTPUT_LIMIT', DEFAULT_OUTPUT_LIMIT)
    console.error(trimmed.length > limit ? `${trimmed.slice(0, limit)}\n... output truncated by run-test-suite ...` : trimmed)
  }
}

const timeoutMs = parsePositiveInteger('TLDA_TEST_TIMEOUT_MS', DEFAULT_TIMEOUT_MS)
const concurrency = parsePositiveInteger('TLDA_TEST_CONCURRENCY', Math.max(1, Math.min(4, os.availableParallelism?.() || 1)))
const files = discoverTests()

console.log(`tlda-test-suite: ${files.length} test files discovered`)
console.log(`tlda-test-suite: concurrency ${concurrency}, timeout ${timeoutMs}ms`)

let next = 0
const results = []
async function worker() {
  while (next < files.length) {
    const file = files[next++]
    const result = await runOne(file, timeoutMs)
    results.push(result)
    printResult(result)
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()))

const passed = results.filter((r) => !r.timedOut && r.code === 0).length
const timedOut = results.filter((r) => r.timedOut).length
// A file killed at the budget is a FAILED file, and is counted as one here.
//
// It used to be counted only as `timed out`, in its own column, which left the
// `failed` column reading 0 while tests were failing: node's reporter emits its
// `# fail N` summary at the end, so a SIGTERMed process never gets to say what
// it had already found. Measured on daemon/ at load 36 -- four files blew the
// 120s budget and the suite reported `23 passed, 0 failed, 4 timed out`, with
// ten failing tests inside those four. Run serially they all completed.
//
// `0 failed` is the answer nobody re-reads. The timeout count is still shown,
// because how a file failed is worth knowing -- but it is shown as a subset of
// the failures rather than as an alternative to them.
const failed = results.length - passed
console.log(`\ntlda-test-suite: ${passed} passed, ${failed} failed (${timedOut} of them timed out before reporting), ${results.length} total`)

if (passed !== results.length) {
  console.error('\ntlda-test-suite failures:')
  for (const result of results.filter((r) => r.timedOut || r.code !== 0)) {
    const status = result.timedOut ? 'TIMEOUT' : `FAIL exit ${result.code ?? result.signal}`
    console.error(`  ${status} ${result.file}`)
  }
  process.exitCode = 1
}
