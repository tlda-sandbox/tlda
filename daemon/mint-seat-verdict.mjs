// Which seat a mint lands on, and what the seat-usage policy says about it, from
// a daemon's held reading. rpcMint enforces this; the `seat-usage` RPC answers it
// for a caller asking before it reserves anything. Same function, same answer.
import { claudeAccounts, defaultClaudeAccount, resolveClaudeCenterLaunch, usesClaudeLogin } from '../agent-launch/claude-center.mjs'
import { readClaudeTokenFile } from '../agent-launch/claude-token-file.mjs'
import { heldClaudeUsage } from '../agent-launch/provider-usage.mjs'
import { claudeUsageForModel, seatMintVerdict, seatUsageSummary } from '../shared/spawn-model-options.mjs'

// Never infer the running account from today's switch or the transcript
// directory. A resume can retain both the session and its original directory.
export function claudeSessionLogin(facts, evidence, accounts, env = process.env) {
  const state = facts?.processState
  const recipe = facts?.launchRecipe
  if (state?.harness !== 'claude' || !state.tmux_session) return null
  if (evidence.tmuxSession && evidence.tmuxSession !== state.tmux_session) return null
  if (evidence.sessionId && evidence.sessionId !== (facts.sessionId || state.provisional_session_id)) return null
  const recorded = state.claude_seat
  const name = recorded === undefined ? recipe?.claudeCenter : recorded?.account
  const startedAt = recorded?.startedAt ?? Date.parse(facts.createdAt)
  if (!name || !Number.isFinite(startedAt) || evidence.atMs < startedAt) return null
  try {
    const account = claudeAccounts({ accounts }).values.find(a => a.name === name)
    if (!account) return null
    if (recorded) return { ...recorded, file: account.token }
    // Already running at upgrade: accept only an explicitly recorded source
    // that has remained unchanged since before the original mint.
    if (!usesClaudeLogin(recipe.modelSpec, env) || !usesClaudeLogin({ id: state.model }, env)) return null
    const original = claudeAccounts({ accounts: recipe.config?.accounts }).values.find(a => a.name === name)
    if (original?.token !== account.token) return null
    const { identity } = readClaudeTokenFile(account, undefined, startedAt)
    return identity && { ...identity, file: account.token }
  } catch { return null }
}

// Resolve the source of a center-selected token without reading its contents.
// A login inherited from a shell or lane is not identified by the daemon's
// Keychain reading. An explicit center without a lane cannot launch.
function claudeMintAccount(plan, env) {
  const config = plan.spawnConfig
  const model = plan.modelSpec
  if (!config || !usesClaudeLogin(model, env)) return null
  const { accounts, agentConfigDir } = config
  const requested = plan.mintClaudeCenter
  if (requested !== undefined && !agentConfigDir) return null
  try {
    if (!agentConfigDir) return defaultClaudeAccount({ accounts })
    const selected = resolveClaudeCenterLaunch({ agentConfigDir, accounts, center: requested, tokenFileOnly: true })
    return selected && { name: selected.center, token: selected.tokenFile }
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
  const reading = seat.harness === 'claude' ? claudeUsageForModel(heldClaudeUsage(held, tokenFile, now, fresh), plan.modelSpec) : held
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
