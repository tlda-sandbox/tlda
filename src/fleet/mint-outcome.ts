import { CLOUD_MACHINE } from './mint-input.ts'

export type MintOutcome = {
  status: 'spawning' | 'completed' | 'error' | 'unconfirmed'
  agentId?: string
  mailboxId?: string
  assignedName?: string
  progressMessage?: string
  errorMessage?: string
}

// A dispatcher acknowledgement reserves an identity; only the mailbox reports
// the launch outcome. Neither names nor models identify a particular request.
export function mintOutcome(result: any): MintOutcome {
  const identity = {
    agentId: result?.agent_id || result?.agentId || undefined,
    mailboxId: result?.mailbox_id || undefined,
    assignedName: result?.assigned_name || undefined,
  }
  if (result?.queued) return { ...identity, status: 'unconfirmed', errorMessage: 'Queued for delivery; launch not confirmed.' }
  if (identity.mailboxId && result?.launch_hold !== undefined && (result.status === 'pending' || result.status === 'expired')) {
    const deadline = result.status === 'expired' ? 'The mailbox deadline did not cancel this launch.' : ''
    return { ...identity, status: 'spawning', progressMessage: [result.launch_hold, deadline].filter(Boolean).join(' ') || undefined }
  }
  if (result?.status === 'expired' || result?.expired || result?.status === 'unknown' || result?.status === 'indeterminate') {
    return { ...identity, status: 'unconfirmed', errorMessage: `Launch not confirmed; the agent may still arrive.${result?.error ? ` ${result.error}` : ''}` }
  }
  if (result?.ok === false || result?.status === 'failed') {
    return { ...identity, status: 'error', errorMessage: result?.error || result?.reason || 'Mint failed before the agent joined.' }
  }
  if (result?.status === 'completed' && identity.agentId) return { ...identity, status: 'completed' }
  if (result?.status === 'pending' && identity.mailboxId) return { ...identity, status: 'spawning' }
  return { ...identity, status: 'unconfirmed', errorMessage: 'No launch confirmation was returned.' }
}

// The original socket can time out after replay has already returned the
// mailbox. Only that mailbox can advance the launch from then on.
export function applyMintReceipt<T extends MintOutcome & { optimisticId: string }>(rows: T[], operationId: string, outcome: MintOutcome): T[] {
  const target = rows.find(row => row.optimisticId === operationId)
  if (!target || target.mailboxId || target.status === 'completed' || target.status === 'error') return rows
  return rows.map(row => row === target ? { ...row, errorMessage: undefined, ...outcome } : row)
}

export function confirmedMintAgent(outcome: MintOutcome, agents: any[]): any | undefined {
  if (outcome.status !== 'completed' || !outcome.agentId) return undefined
  return agents.find(agent => agent.id === outcome.agentId && !agent.dead && !agent.human && !agent.metadata?.shell)
}

// What became of a cloud launch, said in the panel itself: the panel's filter
// can hide the new agent, and a hidden one can't confirm it.
export function cloudReceipt(row: MintOutcome & { machine?: string; name?: string }, visibleAgents: any[]): string | null {
  if (row.machine !== CLOUD_MACHINE || confirmedMintAgent(row, visibleAgents)) return null
  const status = row.errorMessage || (row.status === 'completed' ? 'Started' : row.status === 'spawning' ? 'Starting in the cloud' : 'Launch not confirmed')
  return `${row.assignedName || row.name} · ${status}`
}
