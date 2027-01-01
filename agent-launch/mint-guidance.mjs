import fs from 'node:fs'
import path from 'node:path'
import { claudeAccountLaneDir } from './claude-center.mjs'
import { projectDaemonOverridePath } from './permission-ledger.mjs'

// A machine whose daemon.yaml sets requireGuidance starts a new agent only
// where the project configures guidance for its harness. `config` is the daemon
// config for `cwd`, the project's override joined in; only that override can
// set agentConfigDir. Called before a seat or a ledger row exists.
export function mintGuidanceRefusal({ cwd, config, kind, claudeCenter, checkout = false }) {
  if ((!checkout && config?.requireGuidance !== true) || kind === 'bot') return null
  const guidance = path.join(kind, kind === 'claude' ? 'CLAUDE.md' : 'AGENTS.md')
  const refuse = missing => ({
    ok: false, code: 'missing-project-guidance', reason: 'missing-project-guidance',
    error: `Cannot start a new ${kind} agent in ${cwd}: ${missing} `
      + (checkout ? 'A cloned checkout needs a .tlda-daemon.yaml, ' : `This machine's daemon.yaml sets requireGuidance: true, so a new agent needs a .tlda-daemon.yaml, `)
      + `in its folder or one above, whose agentConfigDir contains ${guidance}.`,
  })
  const dir = config.agentConfigDir
  if (!dir) {
    const file = projectDaemonOverridePath(cwd)
    return refuse(file ? `${file} does not set agentConfigDir.` : 'no .tlda-daemon.yaml applies to that folder.')
  }
  const lane = kind === 'claude'
    ? claudeAccountLaneDir(dir, { center: claudeCenter, accounts: config.accounts }) || dir
    : dir
  const file = path.join(lane, guidance)
  try {
    if (!fs.statSync(cwd).isDirectory()) return refuse('it is not a folder.')
    const stat = fs.statSync(file)
    if (!stat.isFile() || !stat.size) return refuse(`${file} is empty or not a file.`)
    fs.accessSync(file, fs.constants.R_OK)
  } catch (error) {
    return refuse(`${error.path || file} could not be read (${error.code}).`)
  }
  return null
}
