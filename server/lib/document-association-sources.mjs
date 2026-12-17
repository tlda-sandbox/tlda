// Resolve file references against the current chat version. Keep the original
// sender and sending machine. An amendment supplies its own provenance and
// replaces the attachment list when present, as the chat and event read do.
export async function readCurrentMessageEvent(fleetStore, eventId) {
  let original = await fleetStore?.getEventById?.(eventId)
  if (original?.type === 'amend') {
    const target = await fleetStore.getEventById(original.metadata?.amends)
    if (target?.type !== 'chat' || target.from !== original.from) return null
    original = target
  }
  if (original?.type !== 'chat') return original
  const amend = await fleetStore.getLatestAmendForEvent?.(original.id)
  if (!amend) return original
  if (amend.from !== original.from) return null
  return {
    ...original,
    text: amend.text,
    metadata: {
      ...original.metadata,
      source: amend.metadata?.source,
      inline_attachments: amend.metadata?.inline_attachments ?? original.metadata?.inline_attachments,
      amended_by_event_id: amend.id,
    },
  }
}

export async function readSharedDocumentThroughOwner({ fleetStore, sendDaemonEphemeral, document }) {
  const agentId = String(document?.authorId || '')
  const filePath = String(document?.path || '')
  const route = agentId && fleetStore ? await fleetStore.getAgentDaemonRoute(agentId) : null
  if (!route) {
    const error = new Error(`shared document ${document?.id || filePath} has no owning daemon route`)
    error.code = 'NO_ROUTE'
    throw error
  }
  return sendDaemonEphemeral(route.daemon_key, 'read-document-text', {
    agent_id: agentId,
    path: filePath,
  })
}

// A person has no daemon of their own, so a path in a person's message is read
// on the machine the message was sent from (the `machine` the server stamped on
// its context from the sender's tailnet address), and failing that on the
// machine that person's agents are minted on. Each machine tried is reported.
export async function readHumanMessagePath({ fleetStore, sendDaemonEphemeral, daemonConnections, resolveSpawnMachine, sender, machine, path: filePath, senderOnly = false }) {
  const tried = []
  const fromHeader = machine ? daemonKeysForMachine(daemonConnections, machine) : []
  if (machine && !fromHeader.length) tried.push(`${machine} (sent from): no connected daemon`)
  let fallback = null
  // An upload came from a specific machine. A bare path can have been sent
  // from a phone, with the person's mint machine holding the named file.
  if (senderOnly) {
    if (!machine) tried.push('message has no sending machine')
  } else {
    try {
      const route = await resolveSpawnMachine({ caller: sender, fresh: true, fleetStore, daemonConnections })
      fallback = `${route.machine_id}:${route.env_name}`
    } catch (error) {
      tried.push(`${sender.id}'s mint machine: ${error.message}`)
    }
  }
  const keys = [...fromHeader.map(key => ({ key, role: 'sent from' })), ...(fallback ? [{ key: fallback, role: `${sender.id}'s mint machine` }] : [])]
  const seen = new Set()
  for (const { key, role } of keys) {
    if (seen.has(key)) continue
    seen.add(key)
    try {
      return await sendDaemonEphemeral(key, 'read-document-text', { path: filePath })
    } catch (error) {
      tried.push(`${key} (${role}): ${error.message}`)
    }
  }
  const error = new Error(`not read on any machine tried — ${tried.join('; ')}`)
  error.code = 'NO_ROUTE'
  throw error
}

// The stamped machine is the tailnet device name, the first DNS label Tailscale
// derives from the hostname. A daemon reports its machine id and its hostname at
// hello, so either one names it.
function daemonKeysForMachine(daemonConnections, machine) {
  const want = tailnetLabel(machine)
  return [...(daemonConnections?.entries?.() || [])]
    .filter(([, ws]) => tailnetLabel(ws?._machineId) === want || tailnetLabel(ws?._hostname) === want)
    .map(([key]) => key)
    .sort()
}

function tailnetLabel(name) {
  return String(name || '').split('.')[0].toLowerCase().replace(/[^a-z0-9-]+/g, '-')
}

// A person's path is read only when that person's message names it: as text
// the chat renders as a file chip, or as a resolved inline attachment. The
// chip's path is the literal text between the boundaries chat uses for file
// paths (src/fleet/reference-preview.mjs FILE_PATH_RE), less a `:line` suffix,
// so the text is matched exactly: no home expansion, and the trailing
// punctuation the chip leaves out is a boundary here too.
export function messageNamesPath(event, filePath) {
  if (event?.metadata?.source?.file === filePath) return true
  const attachments = event?.metadata?.inline_attachments
  if (Array.isArray(attachments) && attachments.some(att => att?.path === filePath)) return true
  const text = String(event?.text || '')
  for (let at = text.indexOf(filePath); at !== -1; at = text.indexOf(filePath, at + 1)) {
    const before = text[at - 1] || ''
    const after = text.slice(at + filePath.length)
    if (/[\w/:.~&#@;"'-]/.test(before)) continue
    if (/^(?::\d+(?:-\d+)?)?(?![\w/-])/.test(after) && !/^\.\w/.test(after)) return true
  }
  return false
}
