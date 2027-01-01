// "gardener · Move to project…", the last line of the picker's lists: moving the
// agent a chat is with to another project. How it's going is on the agent's own
// record (server/lib/agent-project-moves.mjs), so the line here only shows it.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { stopEventPropagation } from 'tldraw'
import { fleetDurable, fleetEphemeral, getHumanId } from '../fleet/fleet-data.mjs'
import { agentDisplayLabel } from './agent-display-label.ts'
import type { FleetMachineProject } from '../fleet-data-adapter'

type MoveProject = FleetMachineProject & { title: string }
type MoveOptions = { projects: FleetMachineProject[]; uncommitted: string[]; pending?: boolean }
type ProjectMove =
  | { state: 'waiting'; project: string; title: string; by: string; reason: string | null; envelope?: object }
  | { state: 'failed'; project: string; title: string; by: string; back: string | null; error: string }

const NOWHERE: MoveOptions = { projects: [], uncommitted: [] }

async function loadMoveOptions(agentId: string): Promise<MoveOptions> {
  return { ...NOWHERE, ...await fleetEphemeral('agent-move-options', { agent: agentId }) }
}

/** `open` while the picker shows more than its count. `agent` is who the chat is with, when that's one agent. */
export function useAgentProjectMove(agent: any | null, open: boolean, request?: string) {
  const id: string | null = agent?.id ?? null
  const move: ProjectMove | null = agent?.metadata?.project_move ?? null
  const [options, setOptions] = useState(NOWHERE)
  const [choosing, setChoosing] = useState(false)
  const [unsaved, setUnsaved] = useState<{ project: MoveProject; files: string[] } | null>(null)
  const [problem, setProblem] = useState('')
  const [now, setNow] = useState('')
  const [busy, setBusy] = useState(false)
  const current = useRef(0)

  useEffect(() => {
    setOptions(NOWHERE); setChoosing(false); setUnsaved(null); setProblem(''); setNow(''); setBusy(false)
    if (!id || !open) return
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
        if (!request) return
        setBusy(false)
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
  }, [id, open, request])

  // One that was waiting while somebody watched, and is over because the agent's there.
  const before = useRef<{ id: string | null; open: boolean; move: ProjectMove | null }>({ id, open, move })
  useEffect(() => {
    const last = before.current
    before.current = { id, open, move }
    if (last.id !== id) return
    if (open && last.move?.state === 'waiting' && !move && agent?.labels?.includes(`project:${last.move.project}`)) {
      setProblem('')
      setNow(last.move.title)
    }
    // Whoever asked has seen that it failed once they close the list it's in.
    if (last.open && !open && last.move?.state === 'failed' && move === last.move && move.by === getHumanId()) void clear(id).catch(console.warn)
  }, [agent, id, move, open])

  const ask = useCallback(async (project: MoveProject) => {
    const turn = current.current
    setBusy(true)
    setUnsaved(null); setNow(''); setProblem('')
    try {
      const answer = await fleetDurable('move-agent-project', { agent: id, project: project.name })
      // It was idle, and is there already.
      if (turn === current.current && !answer.move) setNow(project.title)
    } catch (error) { if (turn === current.current) setProblem((error as Error).message) }
    finally { if (turn === current.current) setBusy(false) }
  }, [id])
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
  }, [ask, id])

  return {
    name: agent ? agentDisplayLabel(agent) : '',
    checking: !!id && open && options === NOWHERE,
    offered: options.projects.length > 0,
    here: options === NOWHERE ? agent?.metadata?.project : options.projects.filter(p => p.here).map(p => p.title || p.name).join(', '),
    busy,
    options, choosing, setChoosing, unsaved, problem, now, move, pick, ask,
    keep: useCallback(() => setUnsaved(null), []),
    cancel: useCallback(() => {
      clear(id).then((answer: { cleared: boolean }) => {
        if (!answer.cleared) setProblem('The move has already started.')
      }).catch((error: Error) => setProblem(error.message))
    }, [id]),
  }
}

const clear = (id: string | null) => fleetDurable('clear-agent-project-move', { agent: id })

export type AgentProjectMoveState = ReturnType<typeof useAgentProjectMove>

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

export function AgentMoveProjects({ move, finding }: { move: AgentProjectMoveState; finding: string }) {
  const rows = useMemo(() => moveProjectRows(move.options, finding), [move.options, finding])
  if (!rows.length) return <span className="fleet-unread-rail-failed">{finding ? 'No matching projects' : 'No other projects available'}</span>
  return rows.map(project => (
    <button
      key={project.name}
      type="button"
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
  const { unsaved, problem, now, name, here } = move
  const going = move.move
  const who = here ? `${name} in ${here}` : name
  const line = () => {
    if (going?.state === 'waiting') {
      if (problem) return <span role="alert">{problem}</span>
      if (!going.reason || going.envelope) return <span>Moving to <em>{going.title}</em>…</span>
      return <><span>Moving to <em>{going.title}</em> when {going.reason === 'machine-away' ? 'its machine is back' : 'it’s done'}</span>{act('Cancel', move.cancel)}</>
    }
    if (going?.state === 'failed') {
      return <span role="alert">Couldn’t start in <em>{going.title}</em>.{going.back && <> Back in <em>{going.back}</em>.</>} {going.error}</span>
    }
    if (move.choosing) return <><span>{who} · Move to…</span>{act('Cancel', onStopChoosing)}</>
    if (unsaved) {
      const more = unsaved.files.length - LAST_FILES
      return <>
        <span>Move {name}{here && ` from ${here}`} to <em>{unsaved.project.title}</em>?</span>
        {!!unsaved.files.length && <span>Not committed: {unsaved.files.slice(0, LAST_FILES).join(', ')}{more > 0 && ` and ${more} more`}</span>}
        {act(unsaved.files.length ? 'Move anyway' : 'Move', () => { void move.ask(unsaved.project) })}{act('Cancel', move.keep)}
      </>
    }
    if (problem) return <span role="alert">Couldn’t move {name}. {problem}</span>
    if (now) return <span>Now in <em>{now}</em></span>
    if (move.busy) return <span>Checking {name}…</span>
    if (move.checking) return <span aria-hidden="true" style={{ visibility: 'hidden' }}>{who} · Move to project…</span>
    if (!move.offered) return null
    return <button type="button" className="fleet-unread-rail-act" data-rail-action="move" onClick={(e) => { stopEventPropagation(e); onChoose() }}>{who} · Move to project…</button>
  }
  const shown = line()
  return shown && (
    <div className="fleet-unread-rail-move" onPointerDown={stopEventPropagation} onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}>{shown}</div>
  )
}
