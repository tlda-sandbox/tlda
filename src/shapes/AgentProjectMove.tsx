// Moving the agent a chat is with to another project. The machine owns the move.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { stopEventPropagation } from 'tldraw'
import { fleetDurable, fleetEphemeral } from '../fleet/fleet-data.mjs'
import { agentDisplayLabel } from './agent-display-label.ts'
import type { FleetMachineProject } from '../fleet-data-adapter'
import type { PickerProject } from './FrontInboxContext'

type MoveProject = FleetMachineProject & { title: string }
type MoveOptions = { projects: FleetMachineProject[]; uncommitted: string[]; pending?: boolean; move?: ProjectMove }
const waitingLines = {
  turn: 'when it finishes what it’s doing',
  job: 'when its background job finishes',
  terminal: 'once its terminal is closed',
  idle: 'once it’s been idle a while',
}
type ProjectMove = { state: 'waiting' | 'moving' | 'failed' | 'moved'; project: string; title: string; id?: string; canMoveNow?: boolean; waitFor?: keyof typeof waitingLines; error?: string }
const NOWHERE: MoveOptions = { projects: [], uncommitted: [] }

async function loadMoveOptions(agentId: string): Promise<MoveOptions> {
  return { ...NOWHERE, ...await fleetEphemeral('agent-move-options', { agent: agentId }) }
}

/** `open` while the picker shows more than its count. `agent` is who the chat is with, when that's one agent. */
export function useAgentProjectMove(agent: any | null, open: boolean, request?: string, onDemand = false) {
  const id: string | null = agent?.id ?? null
  // A lost reply leaves the outcome unknown (undefined) until the machine
  // reports a move or confirms there isn't one (null).
  const [move, setMove] = useState<ProjectMove | null | undefined>(null)
  const [options, setOptions] = useState(NOWHERE)
  const [choosing, showChoices] = useState(false)
  const [asked, setAsked] = useState<string | null>(null)
  const setChoosing = useCallback((value: boolean) => {
    showChoices(value)
    if (value && onDemand) setAsked(id)
  }, [onDemand, id])
  const [unsaved, setUnsaved] = useState<{ project: MoveProject; files: string[] } | null>(null)
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const current = useRef(0)

  useEffect(() => {
    setOptions(NOWHERE); showChoices(false); setAsked(null); setUnsaved(null); setProblem(''); setMove(null); setBusy(false)
  }, [id, open, request])
  const checkingOptions = open && (!onDemand || asked === id)
  useEffect(() => {
    if (!id || !checkingOptions) return
    const turn = ++current.current
    if (request) setBusy(true)
    let retry: ReturnType<typeof setTimeout> | undefined
    const check = () => loadMoveOptions(id).then(
      loaded => {
        if (turn !== current.current) return
        // Only an explicit wait for the machine or its session merits another
        // read. An unsupported agent or an old daemon answers once.
        if (loaded.pending) {
          retry = setTimeout(check, 2000)
          return
        }
        setOptions(loaded)
        setMove(loaded.move ?? null)
        setBusy(false)
        if (!request || loaded.move?.state === 'waiting' || (loaded.move?.project === request && loaded.move.state === 'moved')) return
        const row = loaded.projects.find(p => p.name === request)
        if (!row?.canStart) setProblem(row?.reason || 'This project is unavailable on the agent’s machine.')
        else setUnsaved({ project: { ...row, title: row.title || row.name }, files: loaded.uncommitted })
      },
      (error: Error) => {
        if (turn !== current.current) return
        setBusy(false)
        setProblem(error.message)
      },
    )
    void check()
    return () => { ++current.current; clearTimeout(retry) }
  }, [id, checkingOptions, request])

  const showStatus = useCallback((status: ProjectMove | null) => {
    setMove(status)
    if (status) setProblem('')
    if (status?.state !== 'moved') return
    // Refresh destinations independently. A failed refresh doesn't undo a move.
    const turn = current.current
    void loadMoveOptions(id!).then(loaded => {
      if (turn === current.current && !loaded.pending) setOptions(loaded)
    }, () => {})
  }, [id])

  const waiting = move === undefined || move?.state === 'waiting' || move?.state === 'moving'
  useEffect(() => {
    if (!open || !id || !waiting || busy) return
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    async function check() {
      try {
        const answer = await fleetEphemeral('agent-move-status', { agent: id })
        if (closed) return
        showStatus(answer.move ?? null)
      } catch {
        if (!closed) setMove(previous => previous && { ...previous, canMoveNow: false, waitFor: undefined })
      }
      if (!closed) timer = setTimeout(check, 2000)
    }
    timer = setTimeout(check, 1500)
    return () => { closed = true; clearTimeout(timer) }
  }, [id, open, waiting, busy, showStatus])

  const send = useCallback(async (type: string, payload: object) => {
    const turn = current.current
    setBusy(true)
    setUnsaved(null); setProblem('')
    try {
      const answer = await fleetDurable(type, { agent: id, ...payload })
      if (turn !== current.current) return
      if (type === 'move-agent-now') {
        setMove(previous => previous && { ...previous, canMoveNow: false })
      } else if (answer.queued) setMove(undefined)
      else showStatus(answer.move ?? null)
    } catch (error) {
      if (turn !== current.current) return
      setMove(undefined)
      setProblem((error as Error).message)
    } finally { if (turn === current.current) setBusy(false) }
  }, [id, showStatus])
  const ask = useCallback((project: MoveProject) => send('move-agent-project', { project: project.name }), [send])
  const pick = useCallback(async (project: MoveProject) => {
    const turn = current.current
    setChoosing(false); setProblem(''); setBusy(true)
    try {
      // What isn't committed now, not when the picker was opened.
      const loaded = await loadMoveOptions(id!)
      if (turn !== current.current) return
      if (loaded.pending) throw new Error('The agent’s machine is still getting ready.')
      const target = loaded.projects.find(p => p.name === project.name)
      if (!target?.canStart) throw new Error(target?.reason || 'The project is no longer available.')
      if (loaded.uncommitted.length) setUnsaved({ project, files: loaded.uncommitted })
      else await ask(project)
    } catch (error) { if (turn === current.current) setProblem((error as Error).message) }
    finally { if (turn === current.current) setBusy(false) }
  }, [ask, id, setChoosing])

  const local = options.projects.filter(p => p.here)
  const project = agent?.metadata?.project ?? agent?.labels?.find((label: string) => label.startsWith('project:'))?.slice('project:'.length)
  const here = local.find(p => p.name === project) ?? (local.length === 1 ? local[0] : undefined)
  return {
    name: agent ? agentDisplayLabel(agent) : '',
    checking: !!id && checkingOptions && options === NOWHERE && !problem,
    offered: !onDemand && !request && options.projects.length > 0,
    here: options === NOWHERE ? project : here?.title || here?.name,
    busy,
    options, choosing, setChoosing, unsaved, problem, move, pick, ask,
    keep: useCallback(() => setUnsaved(null), []),
    cancel: () => void send('clear-agent-project-move', { move_id: move?.id }),
    now: () => void send('move-agent-now', { move_id: move?.id }),
  }
}

export type AgentProjectMoveState = ReturnType<typeof useAgentProjectMove>

export function AgentMoveHeading({ move: { name } }: { move: AgentProjectMoveState }) {
  return <span className="fleet-move-heading">Move <span title={name}>{name}</span> to…</span>
}

/** The projects to choose from. Typing also finds those it can't go to, which say why. */
export function moveProjectRows({ projects }: MoveOptions, finding: string): MoveProject[] {
  const titles = new Map<string, number>()
  for (const { title, name } of projects) titles.set(title || name, (titles.get(title || name) || 0) + 1)
  return projects.flatMap(project => {
    const title = project.title || project.name
    if (finding ? ![title, project.name].some(s => s.toLowerCase().includes(finding)) : !project.canStart) return []
    return [{ ...project, title: titles.get(title)! > 1 ? `${title} (${project.name})` : title }]
  }).sort((a, b) => Number(b.canStart) - Number(a.canStart) || a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' }))
}

export function AgentMoveProjects({ move, finding, known }: { move: AgentProjectMoveState; finding: string; known?: PickerProject[] }) {
  // Roomy has a project list before the machine replies. The machine can
  // enable a destination or explain it, never insert or move one under a tap.
  const [visible] = useState(() => known && moveProjectRows({
    uncommitted: [],
    projects: known.map(p => ({ ...p, local: false, here: false, canStart: true })),
  }, ''))
  const rows = useMemo(() => {
    if (!visible) return moveProjectRows(move.options, finding)
    const available = new Map(move.options.projects.map(p => [p.name, p]))
    return visible.filter(p => !finding || [p.name, p.title].some(s => s.toLowerCase().includes(finding))).map(p => {
      const allowed = available.get(p.name)
      const canStart = !!allowed?.canStart && !move.busy && !move.checking && !move.problem
      return { ...p, canStart, reason: canStart || move.checking || move.problem ? undefined : allowed?.reason || 'Unavailable' }
    })
  }, [visible, move.options, move.busy, move.checking, move.problem, finding])
  if (!rows.length) return <span className="fleet-unread-rail-failed">{finding ? 'No matching projects' : 'No other projects available'}</span>
  return rows.map(project => (
    <button
      key={project.name}
      type="button"
      title={visible ? [project.title, project.reason].filter(Boolean).join(' · ') : undefined}
      className="fleet-unread-rail-project"
      disabled={!project.canStart}
      onClick={(e) => { stopEventPropagation(e); void move.pick(project) }}
    >
      <span>{project.title}</span>
      {project.reason != null && <span className="fleet-unread-rail-why">{project.reason}</span>}
    </button>
  ))
}

const LAST_FILES = 3

/** A request in a message only opens a review. The person sees the same
 * destination and local changes as in the picker before authorizing it. */
export function AgentMoveReview({ agent, project, close }: { agent: any; project: string; close: () => void }) {
  const move = useAgentProjectMove(agent, true, project)
  return (
    <div className="fleet-unread-agent-rail fleet-move-review" data-rail-mode="enlarged">
      {!agent ? <span>This agent is unavailable.</span> :
        <AgentMoveLine move={{ ...move, keep: close }} onChoose={close} onStopChoosing={close} />}
      {(!move.unsaved || move.move) && <button type="button" className="fleet-unread-rail-act" onClick={close}>Close</button>}
    </div>
  )
}

export function AgentMoveLine({ move, onChoose, onStopChoosing }: { move: AgentProjectMoveState; onChoose: () => void; onStopChoosing: () => void }) {
  const act = (name: string, does: () => void) => (
    <button type="button" className="fleet-unread-rail-act" onClick={(e) => { stopEventPropagation(e); does() }}>{name}</button>
  )
  const { unsaved, problem, name, here } = move
  const going = move.move
  const who = here ? `${name} in ${here}` : name
  const line = () => {
    if (going?.state === 'moving') return <span>{name} is moving to <em>{going.title}</em>…</span>
    if (going?.state === 'waiting') return <>
      <span className="fleet-move-wait">
        {Object.entries(waitingLines).map(([reason, line]) => (
          <span key={reason} aria-hidden={reason !== (going.waitFor ?? 'idle')}>
            {name} moves to <em>{going.title}</em> {line}
          </span>
        ))}
      </span>
      <span>{!move.busy && going.canMoveNow ? act('Move now', move.now) : <span aria-hidden="true" style={{ visibility: 'hidden' }}>Move now</span>}</span>
      <button type="button" className="fleet-unread-rail-act" disabled={move.busy} onClick={(e) => { stopEventPropagation(e); move.cancel() }}>Cancel</button>
      {problem && <span role="alert">{problem}</span>}
    </>
    if (move.choosing) return <>
      {problem ? <span role="alert">{problem}</span> : move.checking && <span>Checking {name}…</span>}
      {act('Cancel', onStopChoosing)}
    </>
    if (unsaved) {
      const more = unsaved.files.length - LAST_FILES
      return <>
        <span>Move {name}{here && ` from ${here}`} to <em>{unsaved.project.title}</em>?</span>
        {!!unsaved.files.length && <span>Not committed: {unsaved.files.slice(0, LAST_FILES).join(', ')}{more > 0 && ` and ${more} more`}</span>}
        {act(unsaved.files.length ? 'Move anyway' : 'Move', () => { void move.ask(unsaved.project) })}{act('Cancel', move.keep)}
      </>
    }
    if (move.busy || going === undefined) return <span>Checking {name}…</span>
    if (move.checking) return <span aria-hidden="true" style={{ visibility: 'hidden' }}>{who} · Move to project…</span>
    if (!going && !move.offered && !problem) return null
    const moved = going?.state === 'moved'
    return <>
      {problem && <span role="alert">{problem}</span>}
      {going?.state === 'failed' && <span role="alert">{name} couldn’t move to <em>{going.title}</em>. {going.error}</span>}
      {moved && <span>{name} is now in <em>{going.title}</em></span>}
      {move.offered && <button type="button" className="fleet-unread-rail-act" data-rail-action="move" onClick={(e) => { stopEventPropagation(e); onChoose() }}>{!moved && `${who} · `}Move to project…</button>}
    </>
  }
  const shown = line()
  return shown && (
    <div className="fleet-unread-rail-move" onPointerDown={stopEventPropagation} onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}>{shown}</div>
  )
}
