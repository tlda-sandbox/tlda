import { flattenAvailableSpawnModels } from '../../shared/spawn-model-options.mjs'
import { mintPerson } from './mint-person.mjs'

// The daemon knows owners by fleet id; a chooser shows their names.
async function nameAccountOwners(capabilities, fleetStore) {
  const claude = capabilities?.harnesses?.claude
  if (!claude?.accounts?.some(account => account.ownerIds?.length)) return capabilities
  const accounts = await Promise.all(claude.accounts.map(async account => {
    if (!account.ownerIds?.length) return account
    const people = await Promise.all(account.ownerIds.map(id => fleetStore.getAgent(id)))
    return { ...account, owners: people.map((person, i) => person?.friendly_name || person?.name || account.ownerIds[i]) }
  }))
  return { ...capabilities, harnesses: { ...capabilities.harnesses, claude: { ...claude, accounts } } }
}

export async function resolveFreshSpawnAvailabilityModels({
  userId,
  cwd = null,
  project = null,
  usage = false,
  // 'seat-usage' asks the caller's daemon for its held seat reading instead of
  // probing availability: answered from memory, never a probe (a mint reads it).
  operation = 'spawn-availability',
  // With operation 'seat-usage': the mint to judge (model, kind, account), so
  // the reply carries the verdict the daemon's mint will enforce.
  mint = null,
  // The person a mint is for, when the caller names one (mint-person.mjs).
  forPerson: requestedPerson = null,
  // A connected daemon the caller chose; omitted, the caller's usual route.
  machine = null,
  // A person who has only looked so far has no row (guest-people.mjs).
  guest = () => null,
  fleetStore,
  daemonConnections,
  sendDaemonEphemeral,
  resolveSpawnMachine,
  onDaemonMissing,
}) {
  if (!userId || typeof userId !== 'string') {
    return { ok: false, error: 'Missing ?user= param', aliases: [], defaultAlias: '' }
  }
  if (!fleetStore) {
    return { ok: false, error: 'fleet store unavailable', aliases: [], defaultAlias: '' }
  }
  const caller = await fleetStore.getAgent(userId) || guest(userId)
  if (!caller) {
    return { ok: false, error: `mint caller ${userId} is not registered`, aliases: [], defaultAlias: '' }
  }

  let route
  let forPerson
  try {
    forPerson = await mintPerson({ requested: requestedPerson, caller, fleetStore })
    route = await resolveSpawnMachine({
      caller,
      fresh: true,
      respawn: false,
      refresh: false,
      machine,
      fleetStore,
      daemonConnections,
      onDaemonMissing,
    })
  } catch (e) {
    return { ok: false, error: e.message || String(e), aliases: [], defaultAlias: '' }
  }

  try {
    // Route to the resolved daemon by its FULL key (machine_id + env_name). Passing
    // only route.machine_id drops the env — sendDaemonEphemeral then has no env_name and rejects
    // with "No fleet-daemon connected for <machine>:(unknown)", which surfaced as the
    // mint UI's "models unavailable" even though the daemon is connected at mini:default.
    if (operation === 'seat-usage') {
      const reading = await sendDaemonEphemeral(route.machine_id, 'seat-usage', {
        daemon_env_name: route.env_name,
        ...(cwd ? { cwd } : {}),
        ...(mint ? { mint: { ...mint, ...(cwd ? { cwd } : {}), requester: { id: caller.id, human: !!caller.human }, ...(forPerson ? { for: forPerson } : {}) } } : {}),
      })
      return {
        ok: reading?.ok !== false,
        machine_id: route.machine_id,
        daemon_key: `${route.machine_id}:${route.env_name}`,
        route: route.source || null,
        seats: reading?.seats ?? null,
        observedAt: reading?.observedAt ?? null,
        ...(reading?.mint ? { mint: reading.mint } : {}),
        ...(reading?.error ? { error: reading.error } : {}),
      }
    }
    const capabilities = await nameAccountOwners(await sendDaemonEphemeral(route.machine_id, 'spawn-availability', {
      daemon_env_name: route.env_name,
      ...(cwd ? { cwd } : {}),
      // The server keeps no checkout directories; the daemon finds the
      // project's own, so the reply carries that project's lane (its models and
      // Claude accounts). An older daemon ignores it.
      ...(!cwd && project ? { project } : {}),
      ...(usage ? { usage: true } : {}),
      ...(forPerson ? { for: forPerson } : {}),
    }), fleetStore)
    const flattened = flattenAvailableSpawnModels(capabilities)
    return {
      ok: true,
      machine_id: route.machine_id,
      daemon_key: `${route.machine_id}:${route.env_name}`,
      route: route.source || null,
      context: {
        project: project ?? null,
        cwd: cwd ?? null,
      },
      capabilities,
      aliases: flattened.aliases,
      defaultAlias: flattened.defaultAlias,
    }
  } catch (e) {
    return {
      ok: false,
      machine_id: route.machine_id,
      daemon_key: `${route.machine_id}:${route.env_name}`,
      route: route.source || null,
      error: e.message || String(e),
      aliases: [],
      defaultAlias: '',
    }
  }
}
