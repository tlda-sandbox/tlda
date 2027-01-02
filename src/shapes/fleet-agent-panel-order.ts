/** A sortable column of the agents table: the header that sorts by it names it. */
export type AgentPanelSort = 'active' | 'name' | 'model' | 'task' | 'project'
export type AgentPanelView = { sort: AgentPanelSort; asc: boolean }

const SORTS: readonly AgentPanelSort[] = ['active', 'name', 'model', 'task', 'project']

/** The direction a column sorts in on its first click: names read A→Z, quantities biggest first. */
export function firstClickAscending(sort: AgentPanelSort): boolean {
  return sort === 'name' || sort === 'model' || sort === 'project'
}

/**
 * The stored view, read as the current shape. Views stored before the table
 * sorted by its own headers named sorts the table no longer has (`priority`,
 * `contact`, `status`) and a `foldProjects` flag; they read as the default
 * Active sort, newest first, over all agents.
 */
export function normalizeAgentsView(value: unknown): AgentPanelView {
  const stored = value && typeof value === 'object' ? value as Record<string, unknown> : {}
  const sort = SORTS.includes(stored.sort as AgentPanelSort) ? stored.sort as AgentPanelSort : 'active'
  return {
    sort,
    asc: sort === stored.sort && typeof stored.asc === 'boolean' ? stored.asc : firstClickAscending(sort),
  }
}

/** Each header selects its column; a second click reverses the direction. */
export function clickColumn(view: AgentPanelView, sort: AgentPanelSort): AgentPanelView {
  return view.sort === sort ? { ...view, asc: !view.asc } : { ...view, sort, asc: firstClickAscending(sort) }
}

/** The header hover description uses the measured field, not a generic up/down label. */
export function agentPanelSortDescription(view: Pick<AgentPanelView, 'sort' | 'asc'>): string {
  switch (view.sort) {
    case 'name': return `Agent · ${view.asc ? 'A–Z' : 'Z–A'}`
    case 'model': return `Model · catalog ${view.asc ? 'first–last' : 'last–first'} (group, then level; unknown last)`
    case 'project': return `Label · ${view.asc ? 'A–Z' : 'Z–A'}`
    case 'task': return `Task · ${view.asc ? 'hibernating' : 'awake'} first, then title`
    default: return `Active · ${view.asc ? 'oldest' : 'newest'} first`
  }
}

type ActivityOrderAgent = { id: string; _ts?: number }

export function fleetAgentActivityBin(ts: number | undefined, now = Date.now()): number | null {
  if (!ts || !Number.isFinite(ts)) return null
  const delta = now - ts
  if (delta < 60_000) return 0
  if (delta < 3_600_000) return Math.floor(delta / 60_000)
  if (delta < 86_400_000) return Math.floor(delta / 3_600_000) * 60
  return Math.floor(delta / 86_400_000) * 1440
}

export function compareFleetAgentActivityBins(a: number | null, b: number | null, direction: number): number {
  if (a === null || b === null) return emptyLast(a === null, b === null)
  return direction * (b - a)
}

export type AgentPanelActivitySort = {
  now: number
  prevOrder?: ReadonlyMap<string, number>
  previousTimes?: ReadonlyMap<string, number>
}

const ACTIVE_PAUSE_MS = 3 * 60_000

/** Keep working agents in place. Only a new spell of work can move a row
 * past quiet rows. Two "now" labels aging into different minutes cannot. */
export function updateActivityOrder<T extends ActivityOrderAgent & { last_active?: unknown }>(
  agents: T[], asc: boolean, activity: AgentPanelActivitySort,
): T[] {
  const { now, prevOrder, previousTimes } = activity
  const rank = (a: T) => prevOrder?.get(a.id) ?? Infinity
  const bin = (a: T) => a._ts && now - a._ts < ACTIVE_PAUSE_MS ? 0 : fleetAgentActivityBin(a._ts, now)
  const rows = [...agents].sort((a, b) => rank(a) - rank(b)
    || agentPanelActivityOrder(a, b, asc ? 1 : -1, activity))
  // Existing rows advance toward the newer end. Insert arrivals from the
  // bottom in either direction. Stop at the first tie in the displayed list.
  const insert = (i: number, step: number, direction: number, end: number) => {
    const agent = rows[i]
    const current = bin(agent)
    let j = i
    while (j - step >= 0 && j - step < end && compareFleetAgentActivityBins(current, bin(rows[j - step]), direction) < 0) {
      rows[j] = rows[j - step]
      j -= step
    }
    rows[j] = agent
  }
  const step = asc ? -1 : 1
  const firstNew = rows.findIndex(a => !prevOrder?.has(a.id))
  const kept = firstNew < 0 ? rows.length : firstNew
  for (let i = asc ? kept - 1 : 0; i >= 0 && i < kept; i += step) {
    const agent = rows[i]
    // A presence update can refresh last_seen. A late log can advance
    // last_active without the agent having acted just now. Any fresh work
    // advances past quiet rows (>= ACTIVE_PAUSE_MS) and stops behind ongoing
    // work (< ACTIVE_PAUSE_MS), so a steady worker is never trapped below a
    // row that has since gone quiet.
    if (!agent.last_active || !agent._ts || now - agent._ts >= ACTIVE_PAUSE_MS) continue
    if (agent._ts > (previousTimes?.get(agent.id) ?? 0)) insert(i, step, -1, kept)
  }
  for (let i = kept; i < rows.length; i++) insert(i, 1, asc ? 1 : -1, rows.length)
  return rows
}

/** Rows in the same displayed bin retain their previous rendered order. */
export function agentPanelActivityOrder(a: ActivityOrderAgent, b: ActivityOrderAgent, direction = -1, activity?: AgentPanelActivitySort): number {
  const now = activity?.now ?? Date.now()
  const aBin = fleetAgentActivityBin(a._ts, now)
  const bBin = fleetAgentActivityBin(b._ts, now)
  const byBin = compareFleetAgentActivityBins(aBin, bBin, direction)
  if (byBin) return byBin
  const aPrevious = activity?.prevOrder?.get(a.id) ?? Infinity
  const bPrevious = activity?.prevOrder?.get(b.id) ?? Infinity
  if (aPrevious !== bPrevious) return aPrevious - bPrevious
  return (aBin === null ? 0 : direction * ((a._ts ?? 0) - (b._ts ?? 0))) || a.id.localeCompare(b.id)
}

/** What each column shows for an agent, as its sort reads it. Empty means the cell is blank. */
export type AgentPanelSortKeys = {
  name: (agent: any) => string
  model: (agent: any) => string
  /** Configured catalog group and level, not an inferred price or capability tier. */
  modelCatalog?: (agent: any) => { group: string; level: number } | null
  /** 0 an awake agent's task, 1 a hibernating agent's task, null no task. */
  task: (agent: any) => { rank: number; text: string } | null
  project: (agent: any) => string
}

const emptyLast = (aEmpty: boolean, bEmpty: boolean) => (aEmpty === bEmpty ? 0 : aEmpty ? 1 : -1)

/**
 * Order two agents by the sorted column. A blank cell sorts last in either
 * direction, so reversing a column never puts a screen of blanks first. Ties
 * fall to the name, then the id, so the order is total.
 */
export function agentPanelColumnOrder(a: any, b: any, view: Pick<AgentPanelView, 'sort' | 'asc'>, keys: AgentPanelSortKeys, activity?: AgentPanelActivitySort): number {
  const dir = view.asc ? 1 : -1
  const byName = () => keys.name(a).localeCompare(keys.name(b)) || String(a.id).localeCompare(String(b.id))
  const text = (get: (agent: any) => string) => {
    const x = get(a)
    const y = get(b)
    return emptyLast(!x, !y) || dir * x.localeCompare(y) || byName()
  }
  switch (view.sort) {
    case 'name': return dir * keys.name(a).localeCompare(keys.name(b)) || String(a.id).localeCompare(String(b.id))
    case 'model': {
      const x = keys.modelCatalog?.(a)
      const y = keys.modelCatalog?.(b)
      return emptyLast(!x, !y)
        || (x && y ? dir * (x.group.localeCompare(y.group) || x.level - y.level) : 0)
        || text(keys.model)
    }
    case 'project': return text(keys.project)
    case 'task': {
      const x = keys.task(a)
      const y = keys.task(b)
      if (!x || !y) return emptyLast(!x, !y) || byName()
      // First click (descending) puts the most active task first: rank 0.
      return -dir * (x.rank - y.rank) || x.text.localeCompare(y.text) || byName()
    }
    default: return agentPanelActivityOrder(a, b, dir, activity)
  }
}

export { fleetAgentProject } from '../../shared/fleet-agent-project.mjs'

export function shouldPageMoreAgentRows(rowItems: readonly unknown[], lastPagedRowCount: number): boolean {
  return rowItems.length > 0 && rowItems.length !== lastPagedRowCount
}
