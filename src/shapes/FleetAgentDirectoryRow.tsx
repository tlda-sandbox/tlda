// @ts-ignore — shared vanilla module
import { hostedWorkerLine } from '../../shared/hosted-worker-line.mjs'
import { webChatLine } from '../../shared/web-chat.mjs'
import React, { useEffect, useRef, useState } from 'react'
import { PrettyName } from './PrettyName'
import { useFleetAgentHoverActions } from './FleetAgentHoverCard'
import type { useAgentDirectoryFamilies } from './FleetAgentsShape'
import { agyStartLine, runtimeStatusName, sleepingStatusName } from '../../shared/fleet-runtime-status.mjs'
import { agentPanelSortDescription, clickColumn, fleetAgentProject, type AgentPanelSort, type AgentPanelView } from './fleet-agent-panel-order.ts'
import {
  fleetAgentLabelColor,
  fleetAgentMachineIconKind,
  fleetAgentVisibleName,
  placedActivityCell,
  isNativeFleetSubagent,
  projectFleetAgentAccountLoadResult,
  type FleetAgentAccounts,
  type FleetAgentAccountsReply,
  type FleetAgentDirectoryRowModel,
  type SpawnModelCatalogEntry,
} from './FleetAgentDirectoryModel'
export {
  type FleetAgentAccountChoice,
  type FleetAgentAccounts,
  type FleetAgentAccountsReply,
  type FleetAgentDirectoryRowModel,
  displayParentAgentId,
  fleetAgentCategory,
  fleetAgentLabelColor,
  formatFleetAgentActivityHealth,
  formatFleetAgentEffort,
  formatFleetAgentModel,
  formatFleetAgentSpawnOptions,
  formatFleetAgentPermission,
  formatFleetAgentRelativeTime,
  fleetAgentVisibleName,
  getFleetAgentDirectoryRows,
  getFleetAgentNickColor,
  isHumanPrincipalAgent,
  isNativeFleetSubagent,
  isPersistentBotAgent,
  isUnsupportedAgentAccountsError,
  orderFleetAgentsByParent,
  projectFleetAgentAccountLoadResult,
  projectFleetAgentDirectoryFolding,
  sortFleetAgentDirectoryRows,
  sortFleetAgentDirectoryRowsByRecency,
  toFleetAgentDirectoryRow,
} from './FleetAgentDirectoryModel'

function stopEventPropagation(e: { stopPropagation: () => void }) {
  e.stopPropagation()
}

// The box an agent runs on, as one small glyph in the text's own color beside
// its model. The machine's name is the hover text; the glyph only says which
// kind of box, compactly, in the agents panel alone.
function FleetAgentMachineIcon({ machine }: { machine: string }) {
  const kind = fleetAgentMachineIconKind(machine)
  if (!kind) return null
  return (
    <span className="fleet-agents-machine-icon" data-machine={machine} title={`machine: ${machine}`} aria-label={`machine: ${machine}`}>
      <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {kind === 'mini' && <><rect x="2" y="5" width="12" height="6.5" rx="1.5" /><path d="M5 14h6" /></>}
        {kind === 'laptop' && <><rect x="3" y="3.5" width="10" height="7" rx="1" /><path d="M1.5 13.5h13" /></>}
        {kind === 'desktop' && <><rect x="2" y="2.5" width="12" height="8.5" rx="1" /><path d="M8 11v2.5M4.5 13.5h7" /></>}
        {kind === 'cloud' && <path d="M5 13a3 3 0 0 1-.5-5.95A4.5 4.5 0 0 1 13.3 8 2.75 2.75 0 0 1 11.5 13Z" />}
        {kind === 'server' && <><rect x="2.5" y="3" width="11" height="4" rx="1" /><rect x="2.5" y="9" width="11" height="4" rx="1" /><circle cx="5" cy="5" r="0.7" fill="currentColor" stroke="none" /><circle cx="5" cy="11" r="0.7" fill="currentColor" stroke="none" /></>}
      </svg>
    </span>
  )
}

const TYPED_LABEL_PREFIXES = ['project:', 'cwd:', 'machine:', 'model:', 'effort:', 'profile:', 'permission:']

function isOrdinaryFleetAgentLabel(label: string): boolean {
  return !TYPED_LABEL_PREFIXES.some((prefix) => label.startsWith(prefix))
}

function prettyFleetAgentLabel(label: string): { value: string; title: string } {
  const idx = label.indexOf(':')
  if (idx <= 0) return { value: label, title: label }
  return { value: label.slice(idx + 1), title: label }
}

type FleetAgentMetadataChip = {
  kind: 'model' | 'option' | 'permission' | 'subscription' | 'status' | 'account'
  glyph: string
  value: string
  title: string
  policy?: string
}

function fleetAgentMetadataChips(row: FleetAgentDirectoryRowModel): FleetAgentMetadataChip[] {
  return [
    row.model && { kind: 'model' as const, glyph: '◌', value: row.model, title: `model: ${row.modelExact || row.model}` },
    ...row.spawnOptions.map((option): FleetAgentMetadataChip => ({ kind: 'option', glyph: '+', value: option, title: `mint option: ${option}` })),
    row.permission && { kind: 'permission' as const, glyph: '◇', value: row.permission, title: `permission: ${row.permission}` },
    // The query as written, which is the form the agent subscribed in and the
    // form the server matches against. The delivery policy is the chip's colour,
    // and the title says which policy that colour is.
    ...row.subscriptions.map((subscription): FleetAgentMetadataChip => ({
      kind: 'subscription',
      glyph: '◈',
      value: subscription.query,
      title: `subscription: ${subscription.query}${subscription.policy ? ` — ${subscription.policy}` : ''}`,
      policy: subscription.policyKind || undefined,
    })),
  ].filter(Boolean) as FleetAgentMetadataChip[]
}

function FleetAgentMetadataChipView({ chip, compact = false }: { chip: FleetAgentMetadataChip; compact?: boolean }) {
  return (
    <span
      className={`fleet-agents-metadata-chip${compact ? ' compact' : ''}`}
      data-kind={chip.kind}
      data-policy={chip.policy}
      title={chip.title}
      aria-label={chip.title}
    >
      <span className="fleet-agents-metadata-glyph" aria-hidden="true">{chip.glyph}</span>
      <span className="fleet-agents-metadata-value">{chip.value}</span>
    </span>
  )
}

type FleetAgentLabelChip = {
  label: string
  value: string
  title: string
  glyph?: string
  special?: boolean
}

export type FleetAgentDirectoryTask = {
  id?: string
  title?: string
  description?: string
}

function fleetAgentFolderLabel(row: FleetAgentDirectoryRowModel, knownProjects: readonly string[] = []): FleetAgentLabelChip | null {
  const cwdLabel = row.labels.find((label) => label.startsWith('cwd:'))?.slice('cwd:'.length).trim()
  const cwd = row.cwd || cwdLabel || ''
  const project = fleetAgentProject(row.agent, knownProjects)
  if (project) {
    return {
      label: `project:${project}`,
      value: project,
      title: `project:${project}`,
      glyph: '▣',
      special: true,
    }
  }
  if (cwd) {
    return {
      label: `cwd:${cwd}`,
      value: row.cwdLabel || cwd,
      title: `cwd:${cwd}`,
      glyph: '~',
      special: true,
    }
  }
  return null
}

function FleetAgentLabelChipView({
  chip,
  compact = false,
  row,
  onLabelPointerDown,
  onLabelPointerUp,
}: {
  chip: FleetAgentLabelChip
  compact?: boolean
  row: FleetAgentDirectoryRowModel
  onLabelPointerDown?: (e: React.PointerEvent, label: string, row: FleetAgentDirectoryRowModel) => void
  onLabelPointerUp?: (e: React.PointerEvent, label: string, row: FleetAgentDirectoryRowModel) => void
}) {
  const chipStyle = { '--fleet-label-color': fleetAgentLabelColor(chip.label) } as React.CSSProperties
  return (
    <span
      className={`fleet-agents-detail-label-chip${chip.special ? ' is-folder-label' : ''}${compact ? ' compact' : ''}`}
      data-label={chip.label}
      data-mode="agent"
      title={chip.title}
      aria-label={chip.title}
      style={chipStyle}
      onPointerDown={(e) => onLabelPointerDown?.(e, chip.label, row)}
      onPointerUp={(e) => onLabelPointerUp?.(e, chip.label, row)}
    >
      <span className="fleet-agents-detail-label-content">
        {chip.glyph && <span className="fleet-agents-detail-label-glyph" aria-hidden="true">{chip.glyph}</span>}
        <span>{chip.value}</span>
      </span>
    </span>
  )
}

type FleetAgentMoveReply = { ok?: boolean; queued?: boolean; action?: string; error?: string; reason?: string }

// The account an agent bills to, among the ones its daemon can launch it on.
// The current one reads as a chip; another is a button. Moving restarts the
// agent's process (its conversation is kept), so the first press arms the move
// and says so, and only the second performs it.
function FleetAgentAccountChips({ row, accounts, pending = false, onMove }: {
  row: FleetAgentDirectoryRowModel
  accounts: FleetAgentAccounts
  pending?: boolean
  onMove: (account: string) => void
}) {
  const [armed, setArmed] = useState<string | null>(null)
  useEffect(() => {
    if (pending) setArmed(null)
  }, [pending])
  return (
    <>
      {accounts.accounts.map(choice => {
        if (choice.name === accounts.current) {
          return <FleetAgentMetadataChipView key={choice.name} chip={{ kind: 'account', glyph: '$', value: choice.name, title: `account: ${choice.name}` }} />
        }
        const title = choice.available
          ? pending
            ? `Moving ${row.exactName}…`
            : armed === choice.name
              ? `Press again to move ${row.exactName} to account ${choice.name}. It restarts and keeps its conversation.`
              : `Move ${row.exactName} to account ${choice.name}`
          : `account ${choice.name} is unavailable: ${choice.reason || 'no reason given'}`
        return (
          <button
            key={choice.name}
            type="button"
            className="fleet-agents-metadata-chip fleet-agents-account-choice"
            data-kind="account"
            data-armed={armed === choice.name ? 'true' : undefined}
            disabled={!choice.available || pending}
            aria-busy={pending || undefined}
            title={title}
            aria-label={title}
            onPointerDown={(e) => { e.stopPropagation() }}
            onClick={(e) => {
              e.stopPropagation()
              if (pending) return
              if (armed !== choice.name) { setArmed(choice.name); return }
              setArmed(null)
              onMove(choice.name)
            }}
          >
            <span className="fleet-agents-metadata-glyph" aria-hidden="true">{armed === choice.name ? '→' : '$'}</span>
            <span className="fleet-agents-metadata-value">{armed === choice.name ? `${choice.name}?` : choice.name}</span>
          </button>
        )
      })}
    </>
  )
}

export function FleetAgentDirectoryRow({
  row,
  spawnModels,
  compact = false,
  taskDesc = '',
  taskTitle = '',
  tasks = [],
  unreadCount = 0,
  expanded = false,
  isChild = false,
  childCount = 0,
  childrenFolded = false,
  knownProjects = [],
  onCycleState,
  onControlPointerDown,
  onHibernate,
  onLoadAccounts,
  onMoveAccount,
  onAgentPointerDown,
  onAgentPointerUp,
  onLabelPointerDown,
  onLabelPointerUp,
}: {
  row: FleetAgentDirectoryRowModel
  spawnModels?: readonly SpawnModelCatalogEntry[]
  compact?: boolean
  taskDesc?: string
  taskTitle?: string
  tasks?: readonly FleetAgentDirectoryTask[]
  unreadCount?: number
  expanded?: boolean
  isChild?: boolean
  childCount?: number
  childrenFolded?: boolean
  knownProjects?: readonly string[]
  onCycleState?: (e: React.PointerEvent | PointerEvent) => void
  onControlPointerDown?: (e: React.PointerEvent) => void
  onHibernate?: (e: React.SyntheticEvent) => Promise<any>
  onLoadAccounts?: () => Promise<FleetAgentAccountsReply>
  onMoveAccount?: (account: string) => Promise<FleetAgentMoveReply>
  onAgentPointerDown?: (e: React.PointerEvent, row: FleetAgentDirectoryRowModel) => void
  onAgentPointerUp?: (e: React.PointerEvent, row: FleetAgentDirectoryRowModel) => void
  onLabelPointerDown?: (e: React.PointerEvent, label: string, row: FleetAgentDirectoryRowModel) => void
  onLabelPointerUp?: (e: React.PointerEvent, label: string, row: FleetAgentDirectoryRowModel) => void
}) {
  const [hibernatePending, setHibernatePending] = useState(false)
  const [hibernateMessage, setHibernateMessage] = useState('')
  const hibernateInFlight = useRef(false)
  const requestHibernate = async (event: React.SyntheticEvent) => {
    event.stopPropagation()
    if (!onHibernate || hibernateInFlight.current) return
    hibernateInFlight.current = true
    setHibernatePending(true)
    setHibernateMessage('')
    try {
      const result = await onHibernate(event)
      if (result?.queued) setHibernateMessage('Hibernation queued; waiting for connection.')
      else if (result?.held || result?.unknown || result?.ok !== true) {
        setHibernateMessage(`Could not hibernate ${row.exactName}: ${result?.error || result?.reason || 'no confirmed result'}`)
      } else setHibernateMessage('Hibernation requested; waiting for status.')
    } catch (error) {
      setHibernateMessage(`Could not hibernate ${row.exactName}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      hibernateInFlight.current = false
      setHibernatePending(false)
    }
  }
  const [accounts, setAccounts] = useState<FleetAgentAccounts | null>(null)
  const [accountMessage, setAccountMessage] = useState('')
  const [movePending, setMovePending] = useState(false)
  const moveInFlight = useRef(false)
  const onLoadAccountsRef = useRef(onLoadAccounts)
  onLoadAccountsRef.current = onLoadAccounts
  const onMoveAccountRef = useRef(onMoveAccount)
  onMoveAccountRef.current = onMoveAccount
  const canChooseAccount = expanded && !!onLoadAccounts && !!onMoveAccount && !row.human && !row.agent?.dead && !isNativeFleetSubagent(row.agent)
  useEffect(() => {
    setAccounts(null)
    setAccountMessage('')
    setMovePending(false)
    moveInFlight.current = false
    if (!canChooseAccount || !onLoadAccountsRef.current) return
    let live = true
    onLoadAccountsRef.current().then((result) => {
      if (!live) return
      const projected = projectFleetAgentAccountLoadResult(row.exactName, result)
      setAccounts(projected.accounts)
      setAccountMessage(projected.message)
    }).catch((error: unknown) => {
      if (!live) return
      const projected = projectFleetAgentAccountLoadResult(row.exactName, null, error)
      setAccounts(projected.accounts)
      setAccountMessage(projected.message)
    })
    return () => { live = false }
  }, [canChooseAccount, row.id, row.exactName])
  const moveAccount = async (account: string) => {
    if (!onMoveAccountRef.current || moveInFlight.current) return
    moveInFlight.current = true
    setMovePending(true)
    setAccountMessage(`Moving ${row.exactName} to account ${account}…`)
    try {
      const result = await onMoveAccountRef.current(account)
      if (result?.queued) setAccountMessage(`Move to account ${account} queued; waiting for connection.`)
      else if (result?.ok !== true) setAccountMessage(`Could not move ${row.exactName} to account ${account}: ${result?.error || result?.reason || 'no confirmed result'}`)
      else {
        setAccountMessage(result.action === 'unchanged' ? `${row.exactName} is already on account ${account}.` : `${row.exactName} restarted on account ${account}.`)
        setAccounts(current => current && { ...current, current: account })
      }
    } catch (error) {
      setAccountMessage(`Could not move ${row.exactName} to account ${account}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      moveInFlight.current = false
      setMovePending(false)
    }
  }
  const isNativeChild = isNativeFleetSubagent(row.agent)
  const worker = hostedWorkerLine(row.agent)
  const agyStart = agyStartLine(row.agent)
  const webChat = webChatLine(row.agent)
  const isChildRow = isChild || isNativeChild
  const hasChildren = childCount > 0
  const stateLabel = expanded ? 'details' : hasChildren && !childrenFolded ? 'subtree' : 'collapsed'
  const nextLabel = expanded ? 'collapse' : hasChildren && childrenFolded ? 'show subagents' : 'show details'
  const controlGlyph = expanded ? '▴' : hasChildren && childrenFolded ? '▸' : hasChildren ? '▾›' : '›'
  const canHibernate = !!onHibernate && !isNativeChild && !row.dimmed && !row.agent?.dead
  const folderLabel = fleetAgentFolderLabel(row, knownProjects)
  const folderAliases = new Set(
    [folderLabel?.label, folderLabel?.value, row.project, row.cwdLabel, row.cwd].filter(Boolean),
  )
  const ordinaryLabels = row.labels.filter((label) =>
    isOrdinaryFleetAgentLabel(label) && !folderAliases.has(label)
  )
  const metadataChips = fleetAgentMetadataChips(row)
  // The project is a label like any other, so it belongs in the labels column
  // rather than only in the expansion row. The collapsed row carries the two
  // most salient — the project first, since it is the one an agent always has
  // — and the expansion row is what a third label and beyond are for.
  const salientLabels: FleetAgentLabelChip[] = [
    ...(folderLabel ? [folderLabel] : []),
    ...ordinaryLabels.map((label) => ({ label, ...prettyFleetAgentLabel(label) })),
  ]
  const compactLabels = salientLabels.slice(0, 2)
  const detailLabels = compact ? salientLabels : salientLabels.slice(2)
  const firstDetailTask = compact ? 0 : 2
  return (
    <div
      className={`fleet-agents-row${isChildRow ? ' native-child' : ''}${row.dimmed ? ' dimmed' : ''}${expanded ? ' expanded' : ''}`}
      data-agent-id={row.id}
      data-agent-name={row.exactName}
      data-agent-row-state={stateLabel}
      data-runtime-status={row.agent?.dead ? 'dead' : runtimeStatusName(row.agent)}
    >
      <div
        className="fleet-agents-row-main"
        onPointerDown={(e) => stopEventPropagation(e)}
        onPointerUp={(e) => e.stopPropagation()}
      >
        <span className={`fleet-agents-unread-dot${unreadCount > 0 ? ' active' : ''}`} />
        <span className="fleet-agents-row-controls">
          <span
            className={`fleet-agents-fold-btn${hasChildren ? ' has-children' : ''}`}
            data-child-count={hasChildren ? childCount : undefined}
            onPointerDown={(e) => {
              if (onControlPointerDown) onControlPointerDown(e)
              else e.stopPropagation()
            }}
            onPointerUp={(e) => {
              e.stopPropagation()
              if (!onControlPointerDown) onCycleState?.(e)
            }}
            title={hasChildren
              ? `${nextLabel}; drag to filter parent + team`
              : nextLabel}
          >
            {controlGlyph}
          </span>
        </span>
        <FleetAgentDirectoryNameColumn
          row={row}
          spawnModels={spawnModels}
          onAgentPointerDown={onAgentPointerDown}
          onAgentPointerUp={onAgentPointerUp}
        />
        {/* The agents table lists each agent's model.
            The model was already a chip, but only in the expansion — so
            finding it meant opening rows one at a time, and people worked for
            hours with a model they had not chosen without knowing.

            An unrecorded model reads as a dash, not as a model name. It
            used to read as `sonnet`, on the premise that a blank means the mint
            took the daemon default, which was `sonnet` for every agent that then
            had one. That premise died twice: the default moved off sonnet the
            same era, and a mint that never launches leaves a blank that means
            nothing at all. The panel then called a never-launched agent sonnet
            and the name was acted on. The comment that installed the inference
            said it had to change with the default; this is that change. The
            store backfill already filled the historical blanks it could guess,
            so a surviving blank is unknown, and the cell says so.

            And it is an inference about AGENTS. A human's model is not
            blank because a mint defaulted it — humans are not minted and do not
            have one — so reading `sonnet` off the default is false rather than
            merely dim. A person's own row once listed them as a sonnet agent;
            nothing had set a model, this cell supplied it. The same distinction
            is already drawn a file over, where
            formatFleetAgentActivityHealthForAgent returns '' for a human. */}
        <span
          className={`fleet-agents-col-model${row.model ? '' : ' unrecorded'}`}
          data-agy-start={agyStart || undefined}
          title={row.human
            ? ''
            : row.model
              ? `model: ${row.modelExact || row.model}`
              : 'no model recorded — the agent never reported one'}
        >
          <span className="fleet-agents-model-text">{row.human ? '' : (row.model || '–')}</span>
          {!row.human && <FleetAgentMachineIcon machine={row.machine} />}
          {agyStart && <span className="fleet-agents-start" title={agyStart}>
            {agyStart === 'Starting' ? agyStart : "Can't resume"}
          </span>}
        </span>
        <span className="fleet-directory-scroll-cell fleet-directory-scroll-blank" aria-hidden="true" />
        <span className="fleet-agents-col-seen fleet-directory-scroll-cell" title={row.agoTitle}>
          {row.ago}
          {row.agoStarred && <span className="fleet-agents-seen-star" aria-hidden="true">*</span>}
        </span>
        <span className="fleet-agents-col-task" title={worker ? [worker.state, worker.job].filter(Boolean).join(': ') : [webChat, taskTitle].filter(Boolean).join(': ')}>
          {worker ? <>
            <span className="fleet-agents-health">{worker.state} </span>
            {worker.link && <a href={worker.link} target="_blank" rel="noopener noreferrer" onPointerDown={e => e.stopPropagation()}>open </a>}
            <span>{worker.job}</span>
          </> : <>
            {webChat && <span className="fleet-agents-health">{webChat} </span>}
            {row.dimmed && !webChat && !agyStart && <span className="fleet-agents-health">{sleepingStatusName(row.agent)} </span>}
            {row.activityHealth && <span className="fleet-agents-health">{row.activityHealth}</span>}
            <span>{taskDesc ? taskDesc.substring(0, 50) : ''}</span>
          </>}
        </span>
        <span
          className="fleet-agents-col-labels"
          data-compact-label-count={compactLabels.length}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {compactLabels.map((chip) => (
            <FleetAgentLabelChipView
              key={chip.label}
              chip={chip}
              compact
              row={row}
              onLabelPointerDown={onLabelPointerDown}
              onLabelPointerUp={onLabelPointerUp}
            />
          ))}
        </span>
      </div>
      {expanded && (
        <div className="fleet-agents-row-detail" onPointerDown={(e) => stopEventPropagation(e)}>
          <div className="fleet-agents-detail-top">
            <div className="fleet-agents-detail-meta">
              {metadataChips.map((chip, index) => <FleetAgentMetadataChipView key={`${chip.kind}:${chip.value}:${index}`} chip={chip} />)}
              {canChooseAccount && accounts && <FleetAgentAccountChips row={row} accounts={accounts} pending={movePending} onMove={moveAccount} />}
            </div>
            {!compact && tasks[1] && (
              <FleetAgentTaskRow task={tasks[1]} index={1} />
            )}
            {canHibernate && (
              <button
                className="fleet-agents-detail-hibernate"
                style={{ color: row.color }}
                // Cancelled on the pointer, WebKit makes no click of a finger's tap.
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={requestHibernate}
                disabled={hibernatePending}
                aria-busy={hibernatePending}
                aria-label={hibernatePending ? 'Hibernating agent' : 'Hibernate agent'}
                title={hibernatePending ? 'Hibernating agent' : 'Hibernate agent'}
              >
                {hibernatePending ? '…' : 'Zz'}
              </button>
            )}
          </div>
          {agyStart && agyStart !== 'Starting' && <div className="fleet-agents-detail-message" style={{ whiteSpace: 'normal' }}>{agyStart}</div>}
          {hibernateMessage && !row.dimmed && (
            <div className="fleet-agents-detail-message" role="status" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
              {hibernateMessage}
            </div>
          )}
          {accountMessage && (
            <div className="fleet-agents-detail-message" role="status" style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
              {accountMessage}
            </div>
          )}
          {tasks.slice(firstDetailTask).map((task, index) => (
            <div className="fleet-agents-detail-task-row" key={task.id || `${task.title || task.description}:${index + firstDetailTask}`}>
              <FleetAgentTaskRow task={task} index={index + firstDetailTask} />
            </div>
          ))}
          {detailLabels.length > 0 && (
            <div className="fleet-agents-detail-labels" aria-label="agent labels">
              {detailLabels.map((chip) => (
                <FleetAgentLabelChipView
                  key={chip.label}
                  chip={chip}
                  row={row}
                  onLabelPointerDown={onLabelPointerDown}
                  onLabelPointerUp={onLabelPointerUp}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function FleetAgentTaskRow({ task, index }: { task: FleetAgentDirectoryTask; index: number }) {
  const taskText = task.title || task.description || task.id || `Task ${index + 1}`
  return (
    <div
      className="fleet-agents-detail-task"
      data-task-id={task.id}
      title={task.description || taskText}
    >
      {taskText}
    </div>
  )
}

// Agent lists show many names in a column, so the card waits longer before
// opening than it does over a single name in chat.
export const AGENT_DIRECTORY_HOVER_SHOW_DELAY_MS = 2000

export function FleetAgentDirectoryNameColumn({
  row,
  spawnModels,
  onAgentPointerDown,
  onAgentPointerUp,
}: {
  row: FleetAgentDirectoryRowModel
  spawnModels?: readonly SpawnModelCatalogEntry[]
  onAgentPointerDown?: (e: React.PointerEvent, row: FleetAgentDirectoryRowModel) => void
  onAgentPointerUp?: (e: React.PointerEvent, row: FleetAgentDirectoryRowModel) => void
}) {
  const agentHover = useFleetAgentHoverActions()
  return (
    <span
      className="fleet-agents-col-name fleet-agents-pill"
      style={{ color: row.color, display: 'flex', alignItems: 'center' }}
      data-agent-id={row.id || undefined}
      data-agent-name={row.exactName}
      data-label={row.exactName}
      data-mode="dm"
      onMouseEnter={(e) => {
        agentHover.schedule(e.currentTarget, {
          agentId: row.id || row.exactName,
          agentName: row.displayName || row.exactName,
          agent: row.agent,
          spawnModels,
        }, AGENT_DIRECTORY_HOVER_SHOW_DELAY_MS)
      }}
      onMouseLeave={(e) => {
        const related = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null
        if (related?.closest('.fleet-skill-hover-pane, .fleet-agent-task-hover-popover')) return
        agentHover.scheduleHide()
      }}
      onPointerDown={(e) => {
        agentHover.dismiss()
        onAgentPointerDown?.(e, row)
      }}
      onPointerUp={(e) => onAgentPointerUp?.(e, row)}
    >
      <PrettyName prettyName={row.prettyName} slotWidth={15} />
      {row.agent?.dead && <FleetAgentMetadataChipView compact chip={{ kind: 'status', glyph: '', value: 'dead', title: 'Dead agent; retained for browsing its history and children' }} />}
    </span>
  )
}

const SORT_COLUMNS: ReadonlyArray<readonly [AgentPanelSort, string, string]> = [
  ['name', 'fleet-agents-col-name', 'Agent'],
  ['model', 'fleet-agents-col-model', 'Model'],
  ['active', 'fleet-agents-col-seen', 'Active'],
  ['task', 'fleet-agents-col-task', 'Task'],
  ['project', 'fleet-agents-col-labels', 'Label'],
]

export function FleetAgentDirectoryHeader({ view, sortBy, hasMore = false, compact = false }: {
  view: AgentPanelView
  sortBy: (sort: AgentPanelSort) => void
  hasMore?: boolean
  compact?: boolean
}) {
  return (
    <div
      className="fleet-agents-header"
      onPointerDown={(e) => stopEventPropagation(e)}
    >
      <span className="fleet-agents-unread-dot" />
      <span className="fleet-agents-row-controls" />
      {SORT_COLUMNS.filter(([sort]) => !compact || sort !== 'task').map(([sort, className, label]) => (
        <React.Fragment key={sort}>
          {sort === 'active' && <span className="fleet-directory-scroll-blank" aria-hidden="true" />}
          <button
            type="button"
            className={`${className} fleet-agents-sort-header${view.sort === sort ? ' is-sorted' : ''}`}
            aria-sort={view.sort === sort ? (view.asc ? 'ascending' : 'descending') : 'none'}
            title={(view.sort === sort || (compact && sort === 'active') ? `Sorted by ${agentPanelSortDescription(view)}. ` : '')
              + `Click to sort by ${agentPanelSortDescription(clickColumn(view, sort))}.`
              + (hasMore ? ' Sorts loaded matches; more agents remain to search.' : '')}
            aria-label={view.sort === sort ? `Sorted by ${agentPanelSortDescription(view)}` : `Sort by ${label}`}
            onClick={(e) => { e.stopPropagation(); sortBy(sort) }}
          >{label}{view.sort === sort ? (view.asc ? ' ▴' : ' ▾') : ''}</button>
        </React.Fragment>
      ))}
    </div>
  )
}

export function FleetAgentDirectoryList({
  rows,
  spawnModels,
  families: { childFolding, placementLeads, expandedId, cycleAgentState },
  knownProjects,
  getTasksForAgent,
  onTeamPointerDown,
  onAgentPointerDown,
  onAgentPointerUp,
  onLabelPointerDown,
  onLabelPointerUp,
}: {
  rows: FleetAgentDirectoryRowModel[]
  spawnModels?: readonly SpawnModelCatalogEntry[]
  families: ReturnType<typeof useAgentDirectoryFamilies>
  knownProjects: readonly string[]
  getTasksForAgent: (id: string) => FleetAgentDirectoryTask[]
  onTeamPointerDown: (e: React.PointerEvent, row: FleetAgentDirectoryRowModel, cycle: () => void) => void
  onAgentPointerDown?: (e: React.PointerEvent, row: FleetAgentDirectoryRowModel) => void
  onAgentPointerUp?: (e: React.PointerEvent, row: FleetAgentDirectoryRowModel) => void
  onLabelPointerDown?: (e: React.PointerEvent, label: string, row: FleetAgentDirectoryRowModel) => void
  onLabelPointerUp?: (e: React.PointerEvent, label: string, row: FleetAgentDirectoryRowModel) => void
}) {
  if (!childFolding.visibleAgents.length) return <div className="fleet-agents-empty">No agents</div>
  const rowsById = new Map(rows.map(row => [row.id, row]))
  return (
    <>
      {childFolding.visibleAgents.map(({ id }) => {
        const row = rowsById.get(id)!
        const expanded = expandedId === id
        const childCount = childFolding.childCounts.get(id) || 0
        const folded = childFolding.foldedParentIds.has(id)
        const cycle = () => cycleAgentState(id, expanded, childCount, folded)
        const lead = placementLeads.get(id)
        const placed = lead?._ts ? placedActivityCell(row.ago, lead._ts, fleetAgentVisibleName(lead)) : null
        return (
          <FleetAgentDirectoryRow
            compact
            key={id}
            spawnModels={spawnModels}
            row={placed ? { ...row, ago: placed.text, agoStarred: placed.starred, agoTitle: placed.title } : row}
            knownProjects={knownProjects}
            tasks={getTasksForAgent(id)}
            expanded={expanded}
            isChild={childFolding.parentByChildId.has(id)}
            childCount={childCount}
            childrenFolded={folded}
            onCycleState={cycle}
            onControlPointerDown={childCount ? e => onTeamPointerDown(e, row, cycle) : undefined}
            onAgentPointerDown={onAgentPointerDown}
            onAgentPointerUp={onAgentPointerUp}
            onLabelPointerDown={onLabelPointerDown}
            onLabelPointerUp={onLabelPointerUp}
          />
        )
      })}
    </>
  )
}
