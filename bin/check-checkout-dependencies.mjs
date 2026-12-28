#!/usr/bin/env node
/**
 * CLI pre-check before removing or archiving any checkout, worktree, or parent
 * directory. Fails closed on binding-read or live-binding resolution errors.
 *
 * Usage:
 *   node bin/check-checkout-dependencies.mjs [options] <path> [<path> ...]
 *
 * Options:
 *   --json                       Output structured JSON report
 *   --config-dir <dir>           Config directory containing source-bindings.*.json
 *   --server-registry <path>     Path to server-source-bindings.json
 *   --server-registry-cmd <cmd>  Shell command printing server-source-bindings.json
 *   --local-only                 Skip server registry even if TLDA_SOURCE_BINDING_REGISTRY_PATH is set
 *   --ignore-project <name>      Exclude a project binding (repeatable)
 *   --strict-missing             Fail closed if any local binding directory is missing on disk
 *
 * Exit codes:
 *   0  all targets clear
 *   1  one or more targets held by live dependencies
 *   2  fail-closed error (binding file/registry unreadable or live binding unresolved)
 */

import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkCheckoutDependencies, formatDependencyCheckReport } from '../shared/checkout-dependency-check.mjs'

function parseArgs(argv) {
  const opts = {
    json: false,
    configDir: process.env.TLDA_CONFIG_DIR || path.join(os.homedir(), '.config', 'tlda'),
    serverRegistryPath: null,
    serverRegistryCommand: null,
    localOnly: false,
    envs: [],
    ignoreProjects: [],
    strictMissingBindings: false,
    targets: [],
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') { opts.json = true; continue }
    if (a === '--local-only') { opts.localOnly = true; continue }
    if (a === '--strict-missing') { opts.strictMissingBindings = true; continue }
    if (a === '--config-dir') { opts.configDir = argv[++i]; continue }
    if (a === '--env') { opts.envs.push(argv[++i]); continue }
    if (a === '--server-registry') { opts.serverRegistryPath = argv[++i]; continue }
    if (a === '--server-registry-cmd') { opts.serverRegistryCommand = ['/bin/sh', '-c', argv[++i]]; continue }
    if (a === '--ignore-project') { opts.ignoreProjects.push(argv[++i]); continue }
    if (a === '-h' || a === '--help') { opts.help = true; continue }
    if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`)
    opts.targets.push(a)
  }
  return opts
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help || opts.targets.length === 0) {
    console.error('Usage: check-checkout-dependencies.mjs [--json] [--config-dir DIR] [--env NAME] [--server-registry FILE] [--server-registry-cmd CMD] [--local-only] [--ignore-project NAME] [--strict-missing] <path>...')
    process.exit(opts.help ? 0 : 2)
  }

  let serverRegistryPath = opts.serverRegistryPath
  if (!opts.localOnly && !serverRegistryPath && !opts.serverRegistryCommand) {
    const envPath = process.env.TLDA_SOURCE_BINDING_REGISTRY_PATH
    if (envPath) {
      serverRegistryPath = envPath
    } else {
      const candidate = path.join(opts.configDir, 'server-source-bindings.json')
      if (existsSync(candidate)) serverRegistryPath = candidate
    }
  }

  const report = await checkCheckoutDependencies(opts.targets, {
    configDir: opts.configDir,
    envs: opts.envs.length ? opts.envs : null,
    serverRegistryPath,
    serverRegistryCommand: opts.localOnly ? null : opts.serverRegistryCommand,
    ignoreProjects: opts.ignoreProjects,
    strictMissingBindings: opts.strictMissingBindings,
  })

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatDependencyCheckReport(report))
  }

  if (report.bindingErrors.length > 0 || report.unresolvedBindings.length > 0 || report.targets.some(t => t.unresolved.length > 0)) {
    process.exit(2)
  }
  process.exit(report.ok ? 0 : 1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error(`FAIL-CLOSED: ${error?.message || error}`)
    process.exit(2)
  })
}
