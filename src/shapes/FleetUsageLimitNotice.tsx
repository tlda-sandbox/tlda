import { useEffect, useRef, useState } from 'react'

import { isActualFleetActivity } from '../../shared/fleet-event-activity.mjs'
import type { UsageLimitedTarget } from '../fleet/usage-limited-target'
import { usageLimitPeriod, usageLimitReset } from '../fleet/usage-limit-text'

type Account = { name: string; available: boolean; limited?: boolean | null; reason?: string; owner?: string }
type Reply = { ok?: boolean; queued?: boolean; error?: string; reason?: string; action?: string; startedAt?: string; usage_limit_move?: string | null; usage_limit_moves?: Account[] } | null | undefined
type MoveState = { id: string; at: string; scope: string; state: 'pending' | 'done' | 'error'; message: string; answered?: boolean }
type ChatEvent = { from?: string; type?: string; timestamp?: string; text?: string; _isText?: boolean; metadata?: unknown }

export type FleetUsageLimitNoticeProps = {
  target: UsageLimitedTarget | null
  scope?: string
  events?: readonly ChatEvent[]
  loadOffer: (agentId: string) => Promise<Reply>
  move: (agentId: string, account: string) => Promise<Reply>
}

// Local time, with the date only when it is not the day of `reference`.
const clockTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const datedTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
function localTime(ms: number, reference: number) {
  return (new Date(ms).toDateString() === new Date(reference).toDateString() ? clockTime : datedTime).format(ms)
}

// Keep the in-flight request with the chat, even while its measured footer
// scrolls off screen. A second refusal isn't a second move.
export function useUsageLimitStatus({ target, loadOffer, move, scope = '', events = [] }: FleetUsageLimitNoticeProps) {
  const [offer, setOffer] = useState<{ key: string; accounts: Account[] } | null>(null)
  // Why no account can be offered, when the owning daemon says so: an agent
  // with no recorded account has no known current account to move away from.
  const [offerError, setOfferError] = useState<{ key: string; message: string } | null>(null)
  const [moveState, setMoveState] = useState<MoveState | null>(null)
  // "Today" for the observation's date, fixed when the notice first shows.
  const [shownAt] = useState(() => Date.now())
  const targetId = target?.id
  const latestTarget = useRef(target)
  latestTarget.current = target
  const targetKey = target ? `${target.id}\n${target.at}` : ''
  useEffect(() => {
    if (!targetId) return
    let live = true
    loadOffer(targetId).then(reply => {
      if (!live) return
      const accounts = reply?.usage_limit_moves ?? (reply?.usage_limit_move ? [{ name: reply.usage_limit_move, available: true }] : [])
      setOffer(reply?.ok === false ? null : { key: targetKey, accounts })
      setOfferError(reply?.ok === false && reply.error ? { key: targetKey, message: reply.error } : null)
    }).catch(() => { if (live) { setOffer(null); setOfferError(null) } })
    return () => { live = false }
  }, [targetKey, targetId, loadOffer])

  // A move that worked answers the refusal it moved away from, so the notice
  // goes as soon as the move is done. A newer refusal still supersedes it, as
  // do this agent's next words or work, including work that beats the reply.
  const superseded = moveState && (moveState.scope !== scope || (target && (
    target.id !== moveState.id || (moveState.state !== 'pending' && target.at > moveState.at)
  )) || events.some(event =>
    event.from === moveState.id && (event.type === 'activity' || event.type === 'chat' || event.type === 'report' || event.type === 'delegate') &&
    event.timestamp && event.timestamp > moveState.at &&
    isActualFleetActivity(event.type, event._isText ? { tool: '_text' } : event.metadata, event.text)))
  useEffect(() => {
    if (superseded) setMoveState(null)
  }, [superseded])
  const activeMove = superseded ? null : moveState
  // The server keeps naming the old refusal until the agent acts again; a
  // completed move has already answered it, so show nothing for that refusal.
  if (activeMove?.state === 'done' && activeMove.answered &&
    (!target || (target.id === activeMove.id && !(target.at > activeMove.at)))) return null
  if (!target && (!activeMove || activeMove.state === 'error')) return null
  const accounts = target && offer?.key === targetKey ? offer.accounts : []
  const single = accounts.length === 1 && accounts[0].available && accounts[0].limited === undefined && !accounts[0].owner ? accounts[0].name : null
  const noOffer = target && offerError?.key === targetKey ? offerError.message : null
  const observed = target ? Date.parse(target.at) : NaN
  const period = target ? usageLimitPeriod(target.text) : null
  const reset = target ? usageLimitReset(target.text, target.at) : null

  const trigger = async (account: string) => {
    if (!target || !account || (activeMove && activeMove.state !== 'error')) return
    const pending: MoveState = { id: target.id, at: target.at, scope, state: 'pending', message: `Moving ${target.name} to ${account}…` }
    setMoveState(pending)
    const finish = (state: 'done' | 'error', message: string, startedAt?: string, answered = false) =>
      setMoveState(current => current === pending ? { ...pending, at: startedAt ?? latestTarget.current?.at ?? pending.at, state, message, answered } : current)
    try {
      const reply = await move(target.id, account)
      if (reply?.ok === true) {
        finish('done', reply.action === 'unchanged' ? `${target.name} is already on ${account}` : `${target.name} restarted on ${account}`, reply.startedAt, reply.action !== 'unchanged')
      } else {
        finish('error', reply?.queued ? 'queued' : reply?.error || reply?.reason || 'move-account returned no result')
      }
    } catch (err) {
      finish('error', err instanceof Error ? err.message : String(err || 'move-account failed'))
    }
  }

  // One paragraph, written from what is known: who, when, when it resets,
  // and the move on offer.
  const notice = (
    <div className={'fleet-dead-agent-notice fleet-usage-limit-notice' + (activeMove?.state === 'error' ? ' fleet-dead-agent-notice-error' : '')}>
      {target && (!activeMove || activeMove.state === 'error') && (
        <>
          {target.name} hit its {period ? `${period} ` : ''}usage limit
          {Number.isFinite(observed) && <> at <time dateTime={target.at}>{localTime(observed, shownAt)}</time></>}
          {reset?.kind === 'time'
            ? <>; it resets at <time dateTime={new Date(reset.atMs).toISOString()}>{localTime(reset.atMs, observed)}</time>.</>
            : reset?.kind === 'stated'
              ? <>; Claude says it resets {reset.text}.</>
              : reset?.kind === 'retry'
                ? <>; Codex says to try again {reset.text}.</>
                : <>; its reset time was not stated.</>}
        </>
      )}
      {single && (!activeMove || activeMove.state === 'error') && (
        <>
          {' '}You can{' '}
          <span
            className="fleet-dead-reanimate"
            role="button"
            tabIndex={0}
            onPointerUp={e => {
              e.stopPropagation()
              if (e.button === 0) void trigger(single)
            }}
            onKeyDown={e => {
              if (e.key !== 'Enter' && e.key !== ' ') return
              e.preventDefault()
              e.stopPropagation()
              if (!e.repeat) void trigger(single)
            }}
          >move it to {single}</span>
          {' '}now; remaining usage on {single} is unknown.
        </>
      )}
      {!single && accounts.length > 0 && (!activeMove || activeMove.state === 'error') && (
        <> Move to {accounts.map((row, index) => (
          <span key={row.name}>
            {index > 0 && ' · '}
            {row.available ? (
              <span
                className="fleet-dead-reanimate fleet-usage-limit-choice"
                role="button"
                tabIndex={0}
                aria-label={`Move to ${row.name}`}
                onPointerUp={e => {
                  e.stopPropagation()
                  if (e.button === 0) void trigger(row.name)
                }}
                onKeyDown={e => {
                  if (e.key !== 'Enter' && e.key !== ' ') return
                  e.preventDefault()
                  e.stopPropagation()
                  if (!e.repeat) void trigger(row.name)
                }}
              >{row.name}{row.owner ? ` (${row.owner})` : ''}{row.limited ? ' — appears full' : ''}</span>
            ) : (
              <span className="fleet-usage-limit-choice is-unavailable" aria-disabled="true"
                title={row.reason || `${row.name} is unavailable`}
              >{row.name}{row.owner ? ` (${row.owner})` : ''} — unavailable</span>
            )}
          </span>
        ))}.</>
      )}
      {!accounts.length && !activeMove && noOffer && <> <span className="fleet-dead-reanimate-status">No account move can be offered: {noOffer}</span></>}
      {activeMove && <> <span className="fleet-dead-reanimate-status">{activeMove.message}</span></>}
    </div>
  )
  return { id: target?.id ?? activeMove!.id, notice }
}
