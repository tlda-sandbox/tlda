import fs from 'node:fs'
import path from 'node:path'
import { claudeAccountLaneDir } from './claude-center.mjs'
import { projectDaemonOverridePath } from './permission-ledger.mjs'

// Only the project override can supply agentConfigDir. Use the same resolved
// workspace and account as the launch, before either a seat or a ledger write.
export function mintGuidanceRefusal({ cwd, config, kind, claudeCenter }) {
  if (kind === 'bot') return null
  const refuse = detail => ({
    ok: false, code: 'missing-project-guidance', reason: 'missing-project-guidance',
    error: `Mint refused for ${cwd}. ${detail} Choose a project or cwd whose .tlda-daemon.yaml sets agentConfigDir to a configured ${kind} guidance bundle.`,
  })
  const dir = config.agentConfigDir
  if (!dir) {
    const file = projectDaemonOverridePath(cwd)
    return refuse(file ? `${file} has no agentConfigDir.` : 'No project .tlda-daemon.yaml governs this directory.')
  }
  const lane = kind === 'claude'
    ? claudeAccountLaneDir(dir, { center: claudeCenter, accounts: config.accounts }) || dir
    : dir
  const file = path.join(lane, kind, kind === 'claude' ? 'CLAUDE.md' : 'AGENTS.md')
  try {
    if (!fs.statSync(cwd).isDirectory()) return refuse('The selected workspace is not a directory.')
    const stat = fs.statSync(file)
    if (!stat.isFile() || !stat.size) return refuse(`Expected a nonempty guidance file at ${file}.`)
    fs.accessSync(file, fs.constants.R_OK)
  } catch (error) {
    return refuse(`Cannot access ${error.path || file} (${error.code}).`)
  }
  return null
}
