import { AGY_CLOUD_MODELS, DEFAULT_AGY_CLOUD_MODEL, isAgyAccount } from '../../shared/agy-cloud-model.mjs'
import { CLOUD_MACHINE, parseMintInput } from './mint-input.ts'
import { confirmedMintAgent, mintOutcome, type MintOutcome } from './mint-outcome.ts'

// Only the picker can bind a cloud destination. The token in the editable
// field is a single positional word, never a routing decision or a checkout.
export const AGY_CLOUD_TOKEN = 'AGY/Cloud'
export const AGY_CLOUD_CHOICE = Symbol('AGY Cloud')
export const cloudModels = [...AGY_CLOUD_MODELS]
export { DEFAULT_AGY_CLOUD_MODEL }

type Account = { name: string; available: boolean; reason?: string }
export type CloudOffer = { machine: string; defaultAccount: string; accounts: Account[] }
export type CloudSelection = { humanId: string; machine: string; account: string }
export type CloudLaunch = {
  humanId: string
  request: { machine: { name: string; account: string }; name: string; model: string }
}

export function cloudOffer(data: any): CloudOffer | null {
  if (typeof data?.machine !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(data.machine) || !Array.isArray(data.accounts)) return null
  const handles = new Set<string>()
  for (const account of data.accounts) {
    if (!isAgyAccount(account?.name) || typeof account.available !== 'boolean' ||
        (account.reason != null && typeof account.reason !== 'string')) return null
    const handle = account.name.replaceAll('.', '')
    if (handles.has(handle)) return null
    handles.add(handle)
  }
  return data.accounts.some((account: Account) => account.name === data.defaultAccount) ? data : null
}

// Only an unbound draft is local. An invalid cloud draft stays in the picker.
export function cloudMint(input: string, selection: CloudSelection | null, offer: CloudOffer | null, humanId: string | null) {
  if (!selection) return null
  const { project, name, model: typedModel, options } = parseMintInput(input)
  const model = typedModel || DEFAULT_AGY_CLOUD_MODEL
  if (!offer || offer.machine !== selection.machine || !humanId || humanId !== selection.humanId ||
      project !== AGY_CLOUD_TOKEN) return { error: 'Select an available Mint destination in the project picker.' }
  const account = options.account ?? selection.account
  const entry = offer.accounts.find(item => item.name === account)
  if (!entry) return { error: 'Select a configured AGY Cloud account.' }
  if (!entry.available) return { error: `${account} — ${entry.reason || 'Account unavailable'}` }
  if (!name) return { error: 'AGY Cloud needs an agent name.' }
  if (!cloudModels.includes(model)) return { error: 'Choose an AGY Cloud model with its effort.' }
  // The usual Mint parser accepts extra words and repeated keywords. Neither
  // may silently discard a choice when spending a provider session.
  if (Object.keys(options).some(key => key !== 'account') ||
      input.trim().split(/\s+/).length !== 2 + Number(!!typedModel) + Number('account' in options)) {
    return { error: 'AGY Cloud accepts only a name, a model with effort and one account.' }
  }
  const request = { machine: { name: selection.machine, account }, name, model }
  return { launch: { humanId, request } }
}

// Only a matched mailbox can complete a cloud launch. An older server, a
// missing echo, or a lost acknowledgement gives us no safe retry.
export function cloudMintOutcome(result: any, expected: CloudLaunch | { account: string; agentId: string; mailboxId: string }): MintOutcome {
  const matches = result?.ok === true && !result.queued && ('mailboxId' in expected
    ? result.cloud_provider === 'agy' && result.account === expected.account &&
      result.mailbox_id === expected.mailboxId && result.agent_id === expected.agentId
    : result.pending === true && result.status === 'pending' &&
      result.account === expected.request.machine.account && result.model === expected.request.model &&
      result.name === expected.request.name && result.launched_by === expected.humanId &&
      typeof result.mailbox_id === 'string' && result.mailbox_id.trim() && typeof result.agent_id === 'string' && result.agent_id.trim())
  if (matches) return mintOutcome(result)
  return { status: 'unconfirmed', errorMessage: result?.error || 'AGY Cloud launch not confirmed.' }
}

// A dropped status read leaves the original mailbox usable. Only the read
// can be repeated. A server refusal or an unmatched reply ends polling.
export function cloudMailboxReadError(error: any): MintOutcome {
  const reason = error?.message || String(error)
  return error?.fleetServerRejected
    ? { status: 'unconfirmed', errorMessage: `AGY Cloud launch not confirmed. ${reason}` }
    : { status: 'spawning', errorMessage: `Awaiting AGY Cloud confirmation. ${reason}` }
}

// Cloud agents have no local project. A filtered-out agent can't serve as
// the person's confirmation, and a visible shell can't confirm a launch.
export function cloudReceipt(row: MintOutcome & { cloud?: CloudLaunch; machine?: string; name?: string }, humanId: string | null, visibleAgents: any[]) {
  if (confirmedMintAgent(row, visibleAgents)) return null
  if (row.machine === CLOUD_MACHINE) {
    const status = row.errorMessage || (row.status === 'completed' ? 'Started' : row.status === 'spawning' ? 'Starting in the cloud' : 'Launch not confirmed')
    return `${row.assignedName || row.name} · ${status}`
  }
  if (!row.cloud || row.cloud.humanId !== humanId) return null
  const status = row.status === 'completed' ? 'Launched'
    : row.errorMessage || (row.status === 'spawning' ? 'Minting' : 'Launch not confirmed')
  return `${row.cloud.request.name} · ${status}`
}
