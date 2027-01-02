import { isDeepStrictEqual } from 'node:util'

export function assertWakeModelPermissionRequest({ facts = {}, wakeParams = {}, ledgerGrant = null } = {}) {
  if (!wakeParams.model || wakeParams.model === facts.launchRecipe?.model) return
  const requestedGrants = ['permissionGrant', 'permission_grant']
    .filter(key => Object.hasOwn(wakeParams, key))
    .map(key => wakeParams[key])
  if (!ledgerGrant || requestedGrants.some(grant => !isDeepStrictEqual(grant, ledgerGrant))) {
    throw Object.assign(new Error('wake refused: model continuation must preserve the existing durable grant; change permissions in a separate operation'), { permanent: true })
  }
}

// A wake carrying a permission override cannot change the sandbox of a process
// that is already running; letting daemonWakeCore answer `{ ok: true,
// alreadyAlive: true }` made `tlda agent wake <name> --permissions <profile>`
// claim the change applied while the live process kept its old fence.
export async function assertWakePermissionChangeAllowed({ facts = {}, wakeParams = {}, processAlive } = {}) {
  const requested = wakeParams.permissionGrant ?? wakeParams.permission_grant
  if (requested === undefined || wakeParams.takeover_existing) return
  if (typeof processAlive !== 'function') return
  if (!await processAlive(facts)) return
  const label = facts.friendlyName || facts.fleetId || facts.mintId || 'agent'
  const grantLabel = typeof requested === 'string' ? requested : JSON.stringify(requested)
  throw Object.assign(
    new Error(`wake refused for "${label}": the existing runtime is still alive; changing permissions requires restarting it. Run: tlda agent permissions ${label} ${grantLabel}`),
    { permanent: true },
  )
}

// The durable grant is the daemon permission ledger row. The launch recipe holds
// what was ASKED FOR at mint and what the spawner clamp allowed at that instant,
// and it is never rewritten — so reading it ahead of the ledger made every later
// wake re-apply the mint-time clamp, and no operator command could move an
// agent's permissions. `ensureAgentWakeGrant` already treats the ledger as the
// durable grant for `agent move`; this makes wake agree with it.
export function compileWakePermissionProfile({
  facts = {},
  wakeParams = {},
  ledgerGrant = null,
  loadDaemonLaunchConfig,
  readDaemonConfigForCwd,
  withDaemonModelAliases,
  compilePermissionGrant,
} = {}) {
  assertWakeModelPermissionRequest({ facts, wakeParams, ledgerGrant })
  const cwd = facts.launchRecipe?.cwd || facts.processState?.cwd || process.cwd()
  const permissionGrant = wakeParams.permissionGrant
    || wakeParams.permission_grant
    || ledgerGrant
    || facts.launchRecipe?.permissionGrant
    || facts.processState?.permission_grant
  if (!permissionGrant) return { cwd, permissionGrant: null, permissionSet: null, config: null }
  const daemonConfig = readDaemonConfigForCwd(cwd)
  const config = withDaemonModelAliases(loadDaemonLaunchConfig(), daemonConfig)
  return {
    cwd,
    permissionGrant,
    permissionSet: compilePermissionGrant(config, permissionGrant, { cwd }),
    config,
  }
}
