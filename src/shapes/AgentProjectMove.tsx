// "gardener · Move to project…", the last line of the picker's lists: moving the
// agent a chat is with to another project. How it's going is on the agent's own
// record (server/lib/agent-project-moves.mjs), so the line here only shows it.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { stopEventPropagation } from 'tldraw'
import { fleetDurable, fleetEphemeral, getHumanId } from '../fleet/fleet-data.mjs'
import { agentDisplayLabel } from './agent-display-label.ts'

type MoveProject = { name: string; title: string; reason?: string }
type MoveOptions = { projects: MoveProject[]; cannot: MoveProject[]; uncommitted: string[] }
type ProjectMove =
  | { state: 'waiting'; project: string; title: string; by: string; reason: string | null }
  | { state: 'failed'; project: string; title: string; by: string; back: string | null; error: string }

const NOWHERE: MoveOptions = { projects: [], cannot: [], uncommitted: [] }

async function loadMoveOptions(agentId: string): Promise<MoveOptions> {
  return { ...NOWHERE, ...await fleetEphemeral('agent-move-options', { agent: agentId }) }
}

/** `open` while the picker shows more than its count. `agent` is who the chat is with, when that's one agent. */
export function useAgentProjectMove(agent: any | null, open: boolean) {
  const id: string | null = agent?.id ?? null
  const move: ProjectMove | null = agent?.metadata?.project_move ?? null
  const [options, setOptions] = useState(NOWHERE)
  const [choosing, setChoosing] = useState(false)
  const [unsaved, setUnsaved] = useState<{ project: MoveProject; files: string[] } | null>(null)
  const [problem, setProblem] = useState('')
  const [now, setNow] = useState('')

  useEffect(() => {
    setOptions(NOWHERE); setChoosing(false); setUnsaved(null); setProblem(''); setNow('')
    if (!id || !open) return
    let live = true
    loadMoveOptions(id).then(
      loaded => { if (live) setOptions(loaded) },
      // Nothing to offer, then. It's asked again when the picker next opens.
      (error: Error) => console.warn('[fleet] where the agent can move is unavailable:', error.message),
    )
    return () => { live = false }
  }, [id, open])

  // One that was waiting while somebody watched, and is over because the agent's there.
  const before = useRef<{ id: string | null; open: boolean; move: ProjectMove | null }>({ id, open, move })
  useEffect(() => {
    const last = before.current
    before.current = { id, open, move }
    if (last.id !== id) return
    if (open && last.move?.state === 'waiting' && !move && agent?.labels?.includes(`project:${last.move.project}`)) setNow(last.move.title)
    // Whoever asked has seen that it failed once they close the list it's in.
    if (last.open && !open && move?.state === 'failed' && move.by === getHumanId()) void clear(id)
  }, [agent, id, move, open])

  const ask = useCallback(async (project: MoveProject) => {
    setUnsaved(null); setNow(''); setProblem('')
    try {
      const answer = await fleetDurable('move-agent-project', { agent: id, project: project.name })
      // It was idle, and is there already.
      if (!answer.move) setNow(project.title)
    } catch (error) { setProblem((error as Error).message) }
  }, [id])
  const pick = useCallback(async (project: MoveProject) => {
    setChoosing(false); setProblem('')
    try {
      // What isn't committed now, not when the picker was opened.
      const files = (await loadMoveOptions(id!)).uncommitted
      if (files.length) setUnsaved({ project, files })
      else await ask(project)
    } catch (error) { setProblem((error as Error).message) }
  }, [ask, id])

  return {
    name: agent ? agentDisplayLabel(agent) : '',
    offered: options.projects.length > 0,
    options, choosing, setChoosing, unsaved, problem, now, move, pick, ask,
    keep: useCallback(() => setUnsaved(null), []),
    cancel: useCallback(() => {
      clear(id).catch((error: Error) => setProblem(error.message))
    }, [id]),
  }
}

const clear = (id: string | null) => fleetDurable('clear-agent-project-move', { agent: id })

export type AgentProjectMoveState = ReturnType<typeof useAgentProjectMove>

/** The projects to choose from. Typing also finds those it can't go to, which say why. */
export function moveProjectRows({ projects, cannot }: MoveOptions, finding: string): MoveProject[] {
  const all = [...projects, ...cannot]
  const same = (title: string) => all.filter(project => project.title === title).length > 1
  const byTitle = (a: MoveProject, b: MoveProject) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: 'base' })
  const matches = (project: MoveProject) => project.title.toLowerCase().includes(finding) || project.name.toLowerCase().includes(finding)
  const shown = finding ? [...projects.filter(matches).sort(byTitle), ...cannot.filter(matches).sort(byTitle)] : [...projects].sort(byTitle)
  return shown.map(project => (same(project.title) ? { ...project, title: `${project.title} (${project.name})` } : project))
}

export function AgentMoveProjects({ move, finding }: { move: AgentProjectMoveState; finding: string }) {
  const rows = useMemo(() => moveProjectRows(move.options, finding), [move.options, finding])
  return rows.map(project => (
    <button
      key={project.name}
      type="button"
      className="fleet-unread-rail-project"
      disabled={project.reason != null}
      onClick={(e) => { stopEventPropagation(e); void move.pick(project) }}
    >
      <span>{project.title}</span>
      {project.reason != null && <span className="fleet-unread-rail-why">{project.reason}</span>}
    </button>
  ))
}

const LAST_FILES = 3

export function AgentMoveLine({ move, onChoose, onStopChoosing }: { move: AgentProjectMoveState; onChoose: () => void; onStopChoosing: () => void }) {
  const act = (name: string, does: () => void) => (
    <button type="button" className="fleet-unread-rail-act" onClick={(e) => { stopEventPropagation(e); does() }}>{name}</button>
  )
  const { unsaved, problem, now, name } = move
  const going = move.move
  const line = () => {
    if (move.choosing) return <><span>Move {name} to…</span>{act('Cancel', onStopChoosing)}</>
    if (unsaved) {
      const more = unsaved.files.length - LAST_FILES
      return <>
        <span>Not committed: {unsaved.files.slice(0, LAST_FILES).join(', ')}{more > 0 && ` and ${more} more`}</span>
        {act('Move anyway', () => { void move.ask(unsaved.project) })}{act('Cancel', move.keep)}
      </>
    }
    if (going?.state === 'waiting') {
      if (!going.reason) return <span>Moving to <em>{going.title}</em>…</span>
      return <><span>Moving to <em>{going.title}</em> when {going.reason === 'machine-away' ? 'its machine is back' : 'it’s done'}</span>{act('Cancel', move.cancel)}</>
    }
    if (going?.state === 'failed') {
      return <span role="alert">Couldn’t start in <em>{going.title}</em>.{going.back && <> Back in <em>{going.back}</em>.</>} {going.error}</span>
    }
    if (problem) return <span role="alert">Couldn’t move {name}. {problem}</span>
    if (now) return <span>Now in <em>{now}</em></span>
    if (!move.offered) return null
    return <button type="button" className="fleet-unread-rail-act" data-rail-action="move" onClick={(e) => { stopEventPropagation(e); onChoose() }}>{name} · Move to project…</button>
  }
  const shown = line()
  return shown && (
    <div className="fleet-unread-rail-move" onPointerDown={stopEventPropagation} onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}>{shown}</div>
  )
}
