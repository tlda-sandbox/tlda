// Which seat a mint lands on, and what the seat-usage policy says about it, from
// a daemon's held reading. rpcMint enforces this; the `seat-usage` RPC answers it
// for a caller asking before it reserves anything. Same function, same answer.
import { existsSync } from 'node:fs'
import path from 'node:path'
import { claudeAccountApplies, claudeAccountLaneDir, readClaudeCenter } from '../agent-launch/claude-center.mjs'
import { claudeAccountTokens } from '../agent-launch/launch-credentials.mjs'
import { claudeUsageMatchesTokenFile } from '../agent-launch/provider-usage.mjs'
import { seatMintVerdict, seatUsageSummary } from '../shared/spawn-model-options.mjs'

// Resolve the source of a center-selected token without reading its contents.
// A login inherited from a shell or lane is not identified by the daemon's
// Keychain reading. An explicit center without a lane cannot launch.
function claudeMintAccount(plan, env) {
  const config = plan.spawnConfig
  const model = plan.modelSpec
  if (!config || !claudeAccountApplies({ model: model?.id, harnessOptions: model?.harnessOptions })) return null
  const overrides = model?.harnessOptions?.env
  if (['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].some(key => env[key] || overrides?.[key])) return null
  const { accounts, agentConfigDir } = config
  const requested = plan.mintClaudeCenter
  if (requested !== undefined && !agentConfigDir) return null
  try {
    const center = requested === undefined ? readClaudeCenter(undefined, accounts) : requested
    const declared = claudeAccountTokens(config, undefined, { includeWithoutLane: true }).accounts
      .find(account => account.name === center)
    if (!declared) return null
    if (agentConfigDir) {
      const lane = claudeAccountLaneDir(agentConfigDir, { center, accounts })
      if (!lane || (path.resolve(agentConfigDir) !== path.resolve(lane) && !existsSync(path.join(lane, 'claude')))) return null
    }
    return declared
  } catch { return null }
}

function mintSeatSelection(plan, env) {
  const harness = plan?.explicitKind || plan?.modelSpec?.harness || null
  if (!harness || harness === 'bot') return null
  if (harness === 'claude') {
    const account = claudeMintAccount(plan, env)
    return { seat: { harness, account: account?.name ?? null }, tokenFile: account?.token }
  }
  if (harness === 'agy' && plan?.modelSpec?.id && !/^gemini/i.test(String(plan.modelSpec.id))) {
    return { seat: { harness, account: '3p' } }
  }
  return { seat: { harness, account: null } }
}

export function mintSeatOf(plan) {
  return mintSeatSelection(plan, process.env)?.seat ?? null
}

// A seat with no reading gives no verdict: an unread seat never refuses.
export function mintSeatVerdictFrom(plan, heldSeats, { force = false, now = Date.now(), fresh = false, env = process.env } = {}) {
  const selected = mintSeatSelection(plan, env)
  if (!selected) return { seat: null, verdict: null }
  const { seat, tokenFile } = selected
  const held = (heldSeats || []).find(s => s.harness === seat.harness && (s.account || null) === seat.account) || null
  const matched = seat.harness !== 'claude' || (fresh && !held?.stale && claudeUsageMatchesTokenFile(held, tokenFile, now))
  const reading = matched ? held : null
  const seatTag = seat.account
    ? (seat.harness === 'claude' ? ` (claude account ${seat.account})` : ` (${seat.harness} ${seat.account})`)
    : ''
  const label = `${plan.modelSpec?.alias || plan.modelSpec?.id || seat.harness}'s${seatTag}`
  const verdict = seatMintVerdict(reading, { force, label, now })
  if (seat.harness !== 'claude') return { seat, verdict }
  const usage = reading ? { ...reading, windows: reading.windows.filter(w => w.resetsAtMs == null || w.resetsAtMs > now) }
    : { ...seat, status: 'unknown', signedIn: null, windows: [], extraUsageEnabled: null,
        reason: 'no current usage reading matched to the launch account' }
  const summary = seatUsageSummary(reading, now)
  if (summary && !summary.known) {
    usage.status = 'unknown'
    usage.reason = summary.detail
  }
  return { seat, verdict, usage }
}
