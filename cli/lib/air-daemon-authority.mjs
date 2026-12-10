import { execFileSync } from 'node:child_process'
import { userInfo } from 'node:os'
import process from 'node:process'
import { readDaemonConfig } from '../../agent-launch/permission-ledger.mjs'
import { CONFIG_DIR, getActiveEnvName, getMachineId } from '../../shared/config.mjs'
import { fleetDaemonEnvironmentNames } from '../../shared/daemon-config-schema.mjs'
import { requireTeachingOperation } from '../../shared/teaching-guard.mjs'
import { assertOwnerCapableLaunchdManager } from './config-apply-transition.mjs'

// The Air testing daemon's staged apply: who may run it, on which machine and
// launchd manager, and whether a quiet window refuses it. The teaching
// authority it used to install and inspect is deleted (2026-12-10); quiet
// windows replace it, as for every config apply.
const configDir = '/Users/skip/.config/tlda'
const stdio = { encoding: 'utf8', cwd: '/', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] }

function checkAirRole(config) {
  if (getMachineId() !== 'air' || config.machineId !== 'air'
      || !fleetDaemonEnvironmentNames(config.environments?.values).includes('testing')) {
    throw new Error('Expected the installed air machine declaration and testing daemon')
  }
}

function requireAirOwner(envName) {
  if (envName !== 'testing') throw new Error('This selector inspects only the Air testing daemon')
  if (process.platform !== 'darwin' || process.getuid() !== 501 || process.geteuid() !== 501 || userInfo().username !== 'skip') {
    throw new Error('Air authority inspection requires the unprivileged Darwin owner Skip (UID 501)')
  }
  if (CONFIG_DIR !== configDir || userInfo().homedir !== '/Users/skip') throw new Error('Air authority requires the fixed owner configuration')
  checkAirRole(readDaemonConfig(configDir + '/daemon.yaml'))
  assertOwnerCapableLaunchdManager(execFileSync('/bin/launchctl', ['managername'], stdio))
}

export async function inspectAirDaemonAuthority(envName = getActiveEnvName()) {
  requireAirOwner(envName)
  return 'Air staged apply of com.tlda.fleet-daemon.testing: ' + await requireTeachingOperation('config-apply')
}
