// Actionable silent-agent diagnosis (Row 7).
//
// Classifies why an awake/addressed agent has gone silent into concrete,
// actionable causes so alerts name the real blocker inline instead of sending
// an operator fishing for the pane:
//   - 'machine unreachable'  (owning daemon disconnected / unreachable)
//   - 'process gone'         (tmux session / harness process no longer running)
//   - 'out of credits'       (AI credits / usage / spend limit exhausted)
//   - 'waiting at a prompt'  (signed-out login screen or interactive prompt)
//   - 'unresponsive'         (reachable live process, no credit/prompt blocker)

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g

const OUT_OF_CREDITS_PATTERNS = [
  /out of (?:ai )?credits/i,
  /you['’]ve hit your (?:usage|weekly|monthly|spend|session) limit/i,
  /usage limit (?:reached|exceeded)/i,
  /purchase more credits/i,
  /stop and wait for limit to reset/i,
  /insufficient (?:ai )?(?:credits|quota)/i,
  /(?:ai )?quota (?:exhausted|exceeded)/i,
  /hit your (?:monthly|weekly) spend limit/i,
]

const SIGNED_OUT_PATTERNS = [
  /you are currently not signed in/i,
  /not signed in[;,.]?\s*(?:run\s+['"]?[\w\s-]+login|please\s+sign\s*in)?/i,
  /session expired\.?\s*please run \/login/i,
  /sign in with google/i,
  /please (?:sign|log)\s*in to continue/i,
  /run\s+['"]?(?:agy|claude|codex)\s+login['"]?/i,
]

const INTERACTIVE_PROMPT_PATTERNS = [
  /waiting for approval/i,
  /allow this (?:command|action)\?\s*\(y\/n\)/i,
  /allow the tlda mcp server to run tool/i,
  /(?:do you want to|allow this)[^\n]*[\n\r]+[\s\S]{0,300}[❯>]\s*1\.\s*yes/i,
  /[❯>]\s*1\.\s*(?:yes|allow once)\b/i,
  /would you like to proceed\?/i,
  /press enter to continue/i,
]

const MACHINE_UNREACHABLE_ERROR_RE = /no fleet-daemon connected|daemon.*disconnected|daemon.*unreachable|not connected for|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|host is down|no route to host/i
const PROCESS_GONE_ERROR_RE = /no terminal binding|can't find session|no session|no server running|session.*(?:absent|gone|not found)|terminal_unresolved|exited/i

const STOOD_DOWN_LABELS = new Set([
  'stood-down',
  'stand-down',
  'stood_down',
  'paused',
  'retired',
  'decommissioned',
])

export function stripPaneAnsi(text) {
  return String(text || '').replace(ANSI_RE, '')
}

function matchingLine(text, pattern) {
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed && pattern.test(trimmed)) return trimmed.slice(0, 200)
  }
  const hit = text.match(pattern)
  return hit ? hit[0].replace(/\s+/g, ' ').trim().slice(0, 200) : null
}

/**
 * Inspect pane text for a concrete blocker: out of credits, signed-out login
 * screen, or interactive prompt.
 */
export function classifyPaneBlockReason(paneText) {
  const cleaned = stripPaneAnsi(paneText)
  if (!cleaned.trim()) return null

  for (const pattern of OUT_OF_CREDITS_PATTERNS) {
    if (pattern.test(cleaned)) {
      return {
        cause: 'out of credits',
        subcause: 'credits-or-limit',
        detail: matchingLine(cleaned, pattern),
      }
    }
  }

  for (const pattern of SIGNED_OUT_PATTERNS) {
    if (pattern.test(cleaned)) {
      return {
        cause: 'waiting at a prompt',
        subcause: 'not signed in',
        detail: matchingLine(cleaned, pattern),
      }
    }
  }

  for (const pattern of INTERACTIVE_PROMPT_PATTERNS) {
    if (pattern.test(cleaned)) {
      return {
        cause: 'waiting at a prompt',
        subcause: 'interactive prompt',
        detail: matchingLine(cleaned, pattern),
      }
    }
  }

  return null
}

export function isStoodDownAgent(agent) {
  if (!agent || typeof agent !== 'object') return false
  if (agent.dead === true || agent.retired === true || agent.stood_down === true) return true
  const status = agent.runtime_status?.status || agent.status || null
  if (status === 'dead' || status === 'hibernating') return true
  const meta = agent.metadata && typeof agent.metadata === 'object' ? agent.metadata : {}
  if (meta.stoodDown === true || meta.stood_down === true || meta.retired === true || meta.paused === true) {
    return true
  }
  const labels = Array.isArray(agent.labels) ? agent.labels : []
  for (const label of labels) {
    if (STOOD_DOWN_LABELS.has(String(label || '').trim().toLowerCase())) return true
  }
  return false
}

export function routeForSilentCause(cause, { daemonKey = null, ownerId = null } = {}) {
  switch (cause) {
    case 'machine unreachable':
      return {
        role: 'ops',
        guidance: daemonKey
          ? `Restore daemon/network reachability for \`${daemonKey}\` (ops / machine owner).`
          : 'Restore daemon/network reachability for the agent’s host machine (ops).',
      }
    case 'out of credits':
      return {
        role: ownerId ? 'owner' : 'on-call',
        guidance: 'Move agent to an account with remaining credits/quota or top up AI credits.',
      }
    case 'waiting at a prompt':
      return {
        role: ownerId ? 'owner' : 'on-call',
        guidance: 'Open the agent terminal to sign in or answer the waiting prompt.',
      }
    case 'process gone':
      return {
        role: 'on-call',
        guidance: 'Wake or reanimate the agent, or retire its stale seat if the work is finished.',
      }
    default:
      return {
        role: 'on-call',
        guidance: 'Inspect the agent’s terminal and MCP connection; restart if wedged.',
      }
  }
}

/**
 * Diagnose why a silent agent is not producing output.
 */
export function diagnoseSilentAgent({
  agent = null,
  daemonKey = null,
  daemonConnected = null,
  processAlive = null,
  paneText = null,
  paneError = null,
  usageLimit = null,
  terminalAttention = null,
  cloudSeat = false,
} = {}) {
  const effectiveDaemonKey = daemonKey || agent?.daemon_key || agent?.metadata?.daemon_key || null
  const effectiveUsageLimit = usageLimit || agent?.usage_limit || null
  const errorText = typeof paneError === 'string' ? paneError : paneError?.message || ''
  const ownerId = agent?.metadata?.owner_id || agent?.owner_id || null

  // 1. Machine / daemon unreachable.
  if (!cloudSeat && (daemonConnected === false || (errorText && MACHINE_UNREACHABLE_ERROR_RE.test(errorText)))) {
    const route = routeForSilentCause('machine unreachable', { daemonKey: effectiveDaemonKey, ownerId })
    return {
      cause: 'machine unreachable',
      subcause: 'daemon-disconnected',
      detail: errorText || (effectiveDaemonKey ? `daemon \`${effectiveDaemonKey}\` is not connected` : 'host daemon is not connected'),
      actionableBy: route.role,
      guidance: route.guidance,
    }
  }

  // 2. Process gone (confirmed not alive, or tmux session/binding absent).
  // A live `processAlive === true` probe takes precedence over stale projected
  // runtime_status/liveness so an awake process with lagging status isn't
  // misclassified as gone.
  const liveness = agent?.runtime_status?.evidence?.liveness || null
  const runtimeStatus = agent?.runtime_status?.status || agent?.status || null
  if (!cloudSeat && (
    processAlive === false
    || (processAlive !== true && (liveness === 'dead' || runtimeStatus === 'hibernating'))
    || (errorText && PROCESS_GONE_ERROR_RE.test(errorText))
  )) {
    const route = routeForSilentCause('process gone', { daemonKey: effectiveDaemonKey, ownerId })
    return {
      cause: 'process gone',
      subcause: 'no-live-process',
      detail: errorText || (effectiveDaemonKey ? `no live process or tmux session on \`${effectiveDaemonKey}\`` : 'no live process or tmux session'),
      actionableBy: route.role,
      guidance: route.guidance,
    }
  }

  // 3. Out of credits / usage limit (recorded on agent row OR visible on pane).
  const paneBlock = classifyPaneBlockReason(paneText)
  if (effectiveUsageLimit || paneBlock?.cause === 'out of credits') {
    const route = routeForSilentCause('out of credits', { daemonKey: effectiveDaemonKey, ownerId })
    const detail = paneBlock?.cause === 'out of credits'
      ? paneBlock.detail
      : (effectiveUsageLimit?.text || (effectiveUsageLimit?.at ? `usage limit recorded at ${effectiveUsageLimit.at}` : 'usage limit reached'))
    return {
      cause: 'out of credits',
      subcause: paneBlock?.subcause || 'usage-limit',
      detail: String(detail).slice(0, 200),
      actionableBy: route.role,
      guidance: route.guidance,
    }
  }

  // 4. Waiting at a prompt (including signed-out login screens).
  if (paneBlock?.cause === 'waiting at a prompt' || terminalAttention) {
    const route = routeForSilentCause('waiting at a prompt', { daemonKey: effectiveDaemonKey, ownerId })
    const subcause = paneBlock?.subcause || (terminalAttention && /sign\s*in|login/i.test(String(terminalAttention)) ? 'not signed in' : 'interactive prompt')
    const detail = paneBlock?.detail || String(terminalAttention).slice(0, 200)
    return {
      cause: 'waiting at a prompt',
      subcause,
      detail,
      actionableBy: route.role,
      guidance: route.guidance,
    }
  }

  // 5. Reachable live process with no credit limit or prompt detected.
  const route = routeForSilentCause('unresponsive', { daemonKey: effectiveDaemonKey, ownerId })
  return {
    cause: 'unresponsive',
    subcause: errorText ? 'pane-capture-error' : 'no-output',
    detail: errorText || 'process is running with no credit limit or prompt visible on pane',
    actionableBy: route.role,
    guidance: route.guidance,
  }
}
