/**
 * FleetAgentsShape — tldraw canvas shape showing fleet agents as a clean HTML table.
 *
 * Uses fleet-data.mjs (via adapter) for live SSE updates — no polling.
 * Agent names and label chips are draggable — on pointerdown, an ephemeral
 * fleet-pill shape is created and follows the pointer. Dropping on a
 * fleet-chat updates its filter; dropping on empty canvas creates a new chat.
 */
import { PersistentCornerButtonSlider } from '../CornerButtonSlider'
import {
  BaseBoxShapeUtil,
  atom,
  HTMLContainer,
  stopEventPropagation,
  useEditor,
  useValue,
  createShapeId,
  type Editor,
  type TLShapeId,
} from 'tldraw'
import { fleetAgentsProps } from '../../shared/shapes/fleet-panel-schema.mjs'
// @ts-ignore — shared vanilla module used by server + frontend.
import { seatMintVerdict, claudeUsageForModel, seatUsageSummary } from '../../shared/spawn-model-options.mjs'
import { useState, useCallback, useMemo, useRef, useEffect, useLayoutEffect, memo, forwardRef, useContext, type CSSProperties } from 'react'
import { sameListItemProps, sortableAgent } from './fleet-agent-list-item'
import { useHeldOrder } from './held-order'

const agentId = (agent: { id: string }) => String(agent.id)
// @ts-ignore — vanilla JS module
import { daemonCapabilityFor } from '../fleet/daemon-capabilities.mjs'
import { Virtuoso } from 'react-virtuoso'
import { useFleetAgents, useFleetAgentTotals, useFleetTasks, useFleetProjectChoices, useFleetMintProjects, useFleetBookCollections, useFleetIdentity, resolveFleetAgentLabelIds, fleetEphemeral, fleetDurable, hibernateSession, spawnAgent, loadNextAgentsPage, loadAwakeFleetAgents } from '../fleet-data-adapter'
import { checkoutWarnings, prepareMintCheckout, useMintCheckout, type MintCheckout } from '../fleet/mint-checkout'
import { useFleetChatAgents } from '../fleet-data-adapter'
import { clickColumn, fleetAgentProject, normalizeAgentsView, shouldPageMoreAgentRows, type AgentPanelSort, type AgentPanelView } from './fleet-agent-panel-order'
import { bookPickerRows, currentProjectFirst } from '../../shared/project-picker.mjs'
import { dropPillOnTarget, focusExistingAgentChat } from './FleetPillShape'
import { deleteFleetPill } from './fleet-pill-forensics'
import { markFleetPillActive, markFleetPillInactive, transientFleetPillProps } from './fleet-pill-transient'
import { agentDisplayLabel, nudgeFleetPanelResize, nudgeFleetPanelTranslate, settleFleetPanelTranslate } from './fleet-utils'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { dragCoordinator } from './dragCoordinator'
import { watchDirectoryTouchGesture } from './directory-touch-drag.mjs'
import { FleetHudRenderGate, useIsInViewport } from './useIsInViewport'
import { fleetPointerEventPagePoint } from '../wm/fleet-interaction-frame'
import { useFleetInteractionFrame } from '../wm/useFleetInteractionFrame'
import { FLEET_HUD_RIGHT_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { cancelWMDrop, finishWMDrop, updateWMDrop } from '../wm/drop-targets'
import { useAvailableSpawnModels } from '../fleet/useAvailableSpawnModels'
import { chooseLabelSpawnModels, spawnModelCatalogContextKey } from '../fleet/spawn-model-catalog-memory'
import { useConnectedDaemons } from '../fleet/useConnectedDaemons'
import { everyModel, machinesWith } from '../fleet/model-machines'
import { useModelMachines } from '../fleet/useModelMachines'
// @ts-ignore — shared vanilla module used by server + frontend.
import { isMintPlace } from '../../shared/web-chat.mjs'
import { ProjectContext } from '../PanelContext'
import { activeMintToken, completeMintToken, NO_PROJECT, focusMintOption, mintActiveOptionKey, mintCandidateDisplayLabel, mintMachineDisplayNames, mintOptionCandidates, mintOptionLabels, mintOptionSpecs, mintSelection, moveToMintField, parseMintInput, resolveMintMachineKey, splitMintOptions } from '../fleet/mint-input'
import { getPref, setPref, subscribePref } from '../preferences'
import { readabilityStyleVars } from '../readabilityProfile'
import {
  FleetAgentDirectoryHeader,
  FleetAgentDirectoryRow,
  fleetAgentCategory,
  fleetAgentLabelColor,
  formatFleetAgentModel,
  formatFleetAgentRelativeTime,
  getFleetAgentNickColor,
  projectFleetAgentDirectoryFolding,
  toFleetAgentDirectoryRow,
} from './FleetAgentDirectoryRow'
import { type SpawnModelCatalogEntry, familyPlacementLeads, fleetAgentModelLabel, fleetAgentModelCatalogOrder, fleetAgentVisibleName, fleetTableDeadRowToAgent, orderFleetAgentDirectory, placedActivityCell, projectFleetAgentDirectoryContext } from './FleetAgentDirectoryModel'
import { FleetAgentHoverHost, useFleetAgentHoverActions } from './FleetAgentHoverCard'
import { getSpawnMailbox, ensureFleetAgentsHeld, launchCloudAgent, subscribe } from '../fleet/fleet-data.mjs'
import { confirmedMintAgent, mintOutcome, NO_ANSWER_YET, type MintOutcome } from '../fleet/mint-outcome'
import { AgentPanelFilterPicker, AgentFilterGlyph, MintGlyph, type AgentFilterField } from './AgentPanelFilterPicker'
import { EMPTY_AGENT_PANEL_FILTER, agentPanelFilterSummary, awakeCountLabel, initialAgentPanelFilter, isProjectOnlyFilter, type AgentPanelFilter } from './agent-panel-filter'
import { useAgentPanelFilter } from './useAgentPanelFilter'
import { useOutsidePointerDown, within } from '../outside-pointerdown'


const DEFAULT_W = 340
const DEFAULT_H = 400

const CAT_NAMES = [
  'whiskers', 'mittens', 'shadow', 'luna', 'mochi', 'pepper', 'nugget', 'biscuit',
  'pickles', 'waffles', 'noodle', 'tofu', 'gizmo', 'beans', 'ziggy', 'cleo',
  'fig', 'olive', 'pixel', 'sprout', 'taco', 'chai', 'dumpling', 'mango',
  'pebble', 'sage', 'jinx', 'kiwi', 'marble', 'rumble',
]

function completeSegment(typed: string, candidates: string[], keepExactProject: boolean): string {
  if (!typed || (keepExactProject && candidates.includes(typed))) return ''
  const match = candidates.find(c => c.startsWith(typed) && c !== typed)
  return match ? match.slice(typed.length) : ''
}

type SpawnOptionSpec = { default: string; values: Record<string, { options?: Record<string, SpawnOptionSpec> }> }
type SpawnOptionSpecs = Record<string, SpawnOptionSpec>

function activeSpawnOptions(base: SpawnOptionSpecs, selected: Record<string, string | undefined>): SpawnOptionSpecs {
  const out: SpawnOptionSpecs = {}
  const visit = (options: SpawnOptionSpecs) => {
    for (const [name, spec] of Object.entries(options || {})) {
      out[name] = spec
      const value = selected[name] || spec.default
      const child = spec.values?.[value]?.options
      if (child) visit(child)
    }
  }
  visit(base)
  return out
}

function optionCandidates(prefix: string, optionSpecs: SpawnOptionSpecs): string[] {
  const colon = prefix.indexOf(':')
  if (colon < 0) {
    const lower = prefix.toLowerCase()
    return Object.keys(optionSpecs)
      .filter(name => !prefix || name.toLowerCase().startsWith(lower))
      .map(name => `${name}:`)
  }
  const key = prefix.slice(0, colon)
  const typed = prefix.slice(colon + 1)
  const values = Object.keys(optionSpecs[key]?.values || {})
  const lower = typed.toLowerCase()
  return values
    .filter(value => !typed || value.toLowerCase().startsWith(lower))
}

function getGhostCompletion(input: string, projects: string[], catName: string, defaultDoc: string, models: string[], defaultModel: string, optionSpecs: SpawnOptionSpecs): string {
  const defaults = [defaultDoc, catName, defaultModel]
  const { pos, prefix } = activeMintToken(input)
  if (pos === 1 && !prefix && !defaultDoc) return ''
  if (!input) return defaults.join(' ')
  const pool = pos === 1 ? projects : pos === 2 ? CAT_NAMES : pos === 3 ? models : optionCandidates(prefix, optionSpecs)
  const typed = pos === 4 ? (prefix.includes(':') ? prefix.slice(prefix.indexOf(':') + 1) : prefix) : prefix
  const completion = completeSegment(typed, pool, pos === 1)
  if (pos === 4) return completion
  const remaining = defaults.slice(pos)
  return completion + (remaining.length ? ` ${remaining.join(' ')}` : '')
}

// Staged Tab completion fills only the active positional or keyword token.
// Returns the string to append, including the separating space when advancing
// to the next positional token.
function getStagedTabCompletion(input: string, projects: string[], catName: string, defaultDoc: string, models: string[], defaultModel: string, optionSpecs: SpawnOptionSpecs): string {
  const defaults = [defaultDoc, catName, defaultModel]
  const { pos, prefix } = activeMintToken(input)
  if (pos === 1 && !prefix && !defaultDoc) return ''
  const pool = pos === 1 ? projects : pos === 2 ? CAT_NAMES : pos === 3 ? models : optionCandidates(prefix, optionSpecs)
  const typed = pos === 4 ? (prefix.includes(':') ? prefix.slice(prefix.indexOf(':') + 1) : prefix) : prefix
  const completion = typed ? completeSegment(typed, pool, pos === 1) : (pos <= 3 ? defaults[pos - 1] || '' : '')
  return pos < 3 ? `${completion} ` : completion
}

const SEG_LABELS = ['project', 'name', 'model', 'option']

// Candidate list for the token the cursor is currently in.
// Shows primary models when untyped (hiding pinned/aliased version entries
// like fable51/fable52); typing searches the full model list so exact versions
// remain one keystroke away.
function getSegmentCandidates(input: string, projects: string[], models: string[], optionSpecs: SpawnOptionSpecs, primaryModels: string[] = models): { pos: number; prefix: string; candidates: string[] } {
  const { pos, prefix } = activeMintToken(input)
  const typed = pos === 4 ? (prefix.includes(':') ? prefix.slice(prefix.indexOf(':') + 1) : prefix) : prefix
  let pool: string[] = []
  if (pos === 1) pool = projects
  else if (pos === 2) pool = CAT_NAMES
  else if (pos === 3) pool = typed ? models : (primaryModels.length ? primaryModels : models)
  else if (pos === 4) pool = mintOptionCandidates(prefix, optionSpecs)
  const lower = typed.toLowerCase()
  const candidates = typed
    ? pool.filter(c => c.toLowerCase().startsWith(lower) && (pos === 1 || c !== typed))
    : pool
  return { pos, prefix, candidates }
}

// The project that will actually be used: the typed first token, or — when
// the field is empty — the doc currently being viewed.
function effectiveProject(input: string, currentProject: string): string {
  return parseMintInput(input).project || currentProject
}

// True when a project is named but won't resolve to a known project. Used to
// flag the field and block submit, so a non-existent project (the `dot-claude`
// bug) can't silently produce a dead agent. Returns false while the project
// list is still loading, or while the typed prefix could still complete to a
// real project (so mid-typing doesn't flash red). With nothing typed, only the
// project being viewed will do: an archived one is not in the list.
function projectUnresolvable(input: string, projects: string[], currentDoc: string): boolean {
  if (!projects.length) return false
  const project = effectiveProject(input, currentDoc)
  if (projects.includes(project)) return false
  if (!parseMintInput(input).project) return true
  const lower = project.toLowerCase()
  const hasPrefixMatch = projects.some(p => p.toLowerCase().startsWith(lower))
  return !hasPrefixMatch
}

function projectProblem(input: string, currentDoc: string): string {
  const typed = parseMintInput(input).project
  if (typed) return `Project '${typed}' is unavailable on the mint machine`
  return currentDoc ? `Choose a project: ${currentDoc} is archived or not on this machine` : 'Choose a project'
}

// A mint needs an active checkout on the caller's target machine.
function canSubmitSpawn(input: string, projects: string[], currentDoc: string): boolean {
  const project = effectiveProject(input, currentDoc)
  return !!project && projects.includes(project)
}

const currentConversationShape = atom<{ editor: Editor; id: TLShapeId } | null>('agents current conversation', null)

// --- Optimistic spawn card ---
// Appears immediately when the user submits a spawn; disappears when the real
// agent's own mailbox confirms its launch. Transient per-device
// state — kept in React component state, not shared via Yjs or shape props.
interface OptimisticAgent extends MintOutcome {
  optimisticId: string
  checkout?: MintCheckout
  checkoutBindingId?: string
  model: string        // alias as sent to spawn (e.g. 'opus48')
  project?: string
  name?: string        // friendly_name the real agent will register with
  effort?: string
  modelOptions?: Record<string, string>
  force?: boolean      // minted onto an exhausted seat with "Mint anyway"
  machine?: string     // the connected daemon chosen in the panel; absent, the usual route
  seat?: string        // the Claude account chosen in the panel; absent, the daemon's choice
  startedAt: number    // Date.now() at submit
}

type AgentListItem =
  | { type: 'optimistic'; opt: OptimisticAgent }
  | { type: 'agent'; agent: any }

function matchingAgentForOptimistic(opt: OptimisticAgent, agents: any[]): any | undefined {
  return confirmedMintAgent(opt, agents)
}

const FleetAgentsScroller = forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  function FleetAgentsScroller(props, ref) {
    const className = props.className ? `fleet-agents-body ${props.className}` : 'fleet-agents-body'
    return <div {...props} ref={ref} className={className} />
  },
)
const FLEET_AGENTS_VIRTUOSO_COMPONENTS = { Scroller: FleetAgentsScroller }

// agentDisplayLabel imported from ./fleet-utils — single source of truth so the
// panel and the chat target chip can't drift.

function getFleetStyleVars(): CSSProperties {
  return readabilityStyleVars() as CSSProperties
}

function useFleetStyleVars() {
  const [vars, setVars] = useState(getFleetStyleVars)
  useEffect(() => subscribePref(() => setVars(getFleetStyleVars())), [])
  return vars
}

// --- Shape definition ---


const ROW_CLOCK_MS = 10_000

type FleetAgentListItemProps = {
  agent: any
  capability: unknown
  spawnModels: any
  tasks: any[]
  expanded: boolean
  isChild?: boolean
  childCount: number
  childrenFolded: boolean
  knownProjects: readonly string[]
  clock: number
  /** Under the Active sort, the subagent whose activity placed this parent's group. */
  placedByTs?: number
  placedByName?: string
  onCycle: (agentId: string, expanded: boolean, childCount: number, childrenFolded: boolean) => void
  startDrag: (e: React.PointerEvent, pillType: 'agent' | 'label' | 'team', value: string, displayName: string, color: string, onTap?: (ev: PointerEvent) => void) => void
}

// One agent's row, re-rendered only when its agent, its tasks, its expand state
// or the row clock changes, not on every agents update.
const FleetAgentListItem = memo(function FleetAgentListItem({
  agent, capability, spawnModels, tasks, expanded, isChild, childCount, childrenFolded, knownProjects, clock, placedByTs, placedByName, onCycle, startDrag,
}: FleetAgentListItemProps) {
  const editor = useEditor()
  // The clock is a dependency so relative times are formatted afresh on its
  // tick, and the daemon entry so a daemon going down shows at once.
  // A parent placed by a subagent shows the time that placed it, starred, so the
  // order reads as it is: "1m*" above a sibling at "1m", not "27m" above it.
  const row = useMemo(() => {
    const base = toFleetAgentDirectoryRow(agent, { spawnModels })
    const placed = placedByTs ? placedActivityCell(base.ago, placedByTs, placedByName || '') : null
    return placed ? { ...base, ago: placed.text, agoStarred: placed.starred, agoTitle: placed.title } : base
  }, [agent, capability, spawnModels, clock, placedByTs, placedByName])
  const taskText = tasks[0]?.title || tasks[0]?.description || ''
  const cycle = useCallback(() => onCycle(agent.id, expanded, childCount, childrenFolded), [onCycle, agent.id, expanded, childCount, childrenFolded])
  const loadAccounts = useCallback(() => fleetEphemeral('agent-accounts', { agent: agent.id }), [agent.id])
  const moveAccount = useCallback((account: string) => fleetDurable('move-account', { agent: agent.id, account }), [agent.id])
  return (
    <FleetAgentDirectoryRow
      row={row}
      spawnModels={spawnModels}
      taskDesc={taskText}
      taskTitle={taskText}
      tasks={tasks}
      expanded={expanded}
      isChild={isChild}
      childCount={childCount}
      childrenFolded={childrenFolded}
      knownProjects={knownProjects}
      onCycleState={cycle}
      onControlPointerDown={childCount > 0 ? (e) => startDrag(
        e,
        'team',
        agent.id,
        `${agentDisplayLabel(agent)} + team`,
        getFleetAgentNickColor(agent.id),
        cycle,
      ) : undefined}
      onHibernate={() => hibernateSession(agent.id)}
      onLoadAccounts={loadAccounts}
      onMoveAccount={moveAccount}
      onAgentPointerDown={(e, r) => {
        e.stopPropagation()
        startDrag(e, 'agent', r.exactName, r.displayName, r.color, () => {
          focusExistingAgentChat(editor, r.exactName)
        })
      }}
      onLabelPointerDown={(e, label) => startDrag(e, 'label', label, label, fleetAgentLabelColor(label))}
    />
  )
}, sameListItemProps)

export class FleetAgentsShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'fleet-agents' as const
  static override props = fleetAgentsProps

  getDefaultProps() {
    return { w: DEFAULT_W, h: DEFAULT_H, userId: '', deviceId: '' }
  }

  override canEdit = () => false
  override canResize = () => true
  override onTranslate = (initial: any, current: any) => nudgeFleetPanelTranslate(this.editor, initial, current)
  override onTranslateEnd = (_initial: any, current: any) => settleFleetPanelTranslate(this.editor, current)
  override onResize = (shape: any, info: any) => nudgeFleetPanelResize(this.editor, shape, info)
  override canSnap = () => true
  override canBind = () => false
  override hideRotateHandle = () => true

  component(shape: any) {
    return <FleetHudRenderGate><FleetAgentsComponent shape={shape} /></FleetHudRenderGate>
  }

  getIndicatorPath() {
    return undefined
  }

  indicator() {
    return null
  }
}

// --- Drag-to-create-pill handler ---

interface DragState {
  pointerId: number
  pillId: string | null
  pillType: FleetPillDropData['pillType'] | 'msg'
  value: string
  displayName: string
  color: string
  startX: number
  startY: number
  started: boolean
  /** Only a sideways move starts it: up and down scrolls the list it's in. */
  sideways?: boolean
  onTap?: (e: PointerEvent) => void
  onDragComplete?: () => void
}

const DRAG_THRESHOLD = 5
const TOUCH_DRAG_HOLD_MS = 220

export type FleetPillDropData = {
  editor: Editor
  pillId: string
  pillType: 'agent' | 'label' | 'team'
  value: string
  displayName: string
  pagePoint: { x: number; y: number }
}

export function usePillDrag(canvasDrop = true) {
  const editor = useEditor()
  const frame = useFleetInteractionFrame()
  const dragRef = useRef<DragState | null>(null)
  // True from a press on a name until the drag ends or is cancelled: a person
  // holding a name, whom the list must not move out from under.
  const [grabbing, setGrabbing] = useState(false)
  const pendingTouchCleanupRef = useRef<(() => void) | null>(null)
  const heldTouchActionRef = useRef<{ el: HTMLElement; prev: string } | null>(null)
  const directoryTouchCleanupRef = useRef<(() => void) | null>(null)

  const clearDirectoryTouch = useCallback(() => {
    directoryTouchCleanupRef.current?.()
    directoryTouchCleanupRef.current = null
  }, [])

  const restoreHeldTouchAction = useCallback(() => {
    const held = heldTouchActionRef.current
    if (!held) return
    held.el.style.touchAction = held.prev
    heldTouchActionRef.current = null
  }, [])

  const cancelDrag = useCallback(() => {
    clearDirectoryTouch()
    pendingTouchCleanupRef.current?.()
    restoreHeldTouchAction()
    const drag = dragRef.current
    dragRef.current = null
    setGrabbing(false)
    cancelWMDrop()
    if (drag?.pillId) {
      // Delete (and so record) before clearing ACTIVE, so the record shows the
      // pill went out from under a live drag. Nothing else runs between.
      editor.run(() => {
        deleteFleetPill(editor, drag.pillId as TLShapeId, 'drag-cancel', { surface: 'roster' })
      }, { history: 'ignore' })
      markFleetPillInactive(String(drag.pillId))
    }
  }, [editor, restoreHeldTouchAction, clearDirectoryTouch])

  const claimActiveDrag = useCallback((initialDrag: DragState) => {
    // Claim the shared drag coordinator — one global listener pair handles
    // move/up events, eliminating capture-phase registration races.
    const cancelClaim = dragCoordinator.claim(
      // onMove
      (ev: PointerEvent) => {
        const drag = dragRef.current
        if (!drag) return

        const dx = ev.clientX - drag.startX
        const dy = ev.clientY - drag.startY

        if (!drag.started) {
          if (Math.abs(dx) < DRAG_THRESHOLD && Math.abs(dy) < DRAG_THRESHOLD) return
          if (drag.sideways && Math.abs(dy) >= Math.abs(dx)) return
          drag.started = true

          const pagePos = fleetPointerEventPagePoint(editor, frame, ev)
          const measureEl = document.createElement('span')
          measureEl.style.cssText = "position:absolute;visibility:hidden;font:500 9px 'SF Mono',Menlo,Consolas,monospace;white-space:nowrap;padding:1px 6px;border:1px solid transparent"
          measureEl.textContent = drag.displayName
          document.body.appendChild(measureEl)
          const pw = measureEl.offsetWidth
          const ph = measureEl.offsetHeight
          document.body.removeChild(measureEl)
          const pillId = createShapeId()
          editor.run(() => {
            editor.createShape({
              id: pillId,
              type: 'fleet-pill' as any,
              x: pagePos.x - pw / 2,
              y: pagePos.y - ph / 2,
              meta: frame.viewportId === FLEET_HUD_RIGHT_VIEWPORT_ID ? { fleetMargin: 'right' } : {},
              props: transientFleetPillProps({ w: pw, h: ph, pillType: drag.pillType, value: drag.value, displayName: drag.displayName, color: drag.color }),
            })
          }, { history: 'ignore' })
          drag.pillId = pillId as unknown as string
          markFleetPillActive(String(pillId))
          editor.cancel()
          updateWMDrop({
            kind: 'fleet-pill',
            data: { editor, pillId: String(pillId), pillType: drag.pillType, value: drag.value, displayName: drag.displayName, pagePoint: pagePos },
          }, { x: ev.clientX, y: ev.clientY })
          return
        }

        if (drag.pillId) {
          const pagePos = fleetPointerEventPagePoint(editor, frame, ev)
          updateWMDrop({
            kind: 'fleet-pill',
            data: { editor, pillId: drag.pillId, pillType: drag.pillType, value: drag.value, displayName: drag.displayName, pagePoint: pagePos },
          }, { x: ev.clientX, y: ev.clientY })
          const pillShape = editor.getShape(drag.pillId as any) as any
          const pw = pillShape?.props?.w || 70
          const ph = pillShape?.props?.h || 18
          editor.run(() => {
            editor.updateShape({
              id: drag.pillId as any,
              type: 'fleet-pill' as any,
              x: pagePos.x - pw / 2,
              y: pagePos.y - ph / 2,
            })
          }, { history: 'ignore' })
        }
      },
      // onUp
      (ev: PointerEvent) => {
        clearDirectoryTouch()
        restoreHeldTouchAction()
        const drag = dragRef.current
        dragRef.current = null
        setGrabbing(false)
        if (!drag) return
        if (!drag.started || !drag.pillId) {
          if (!drag.sideways || Math.abs(ev.clientY - drag.startY) < DRAG_THRESHOLD) drag.onTap?.(ev)
          return
        }
        markFleetPillInactive(String(drag.pillId))

        const pagePos = fleetPointerEventPagePoint(editor, frame, ev)
        const handled = finishWMDrop({
          kind: 'fleet-pill',
          data: { editor, pillId: drag.pillId, pillType: drag.pillType, value: drag.value, displayName: drag.displayName, pagePoint: pagePos },
        }, { x: ev.clientX, y: ev.clientY })
        if (!handled && canvasDrop) {
          dropPillOnTarget(editor, drag.pillId as TLShapeId, drag.value, pagePos, frame)
        }
        editor.run(() => {
          try {
            deleteFleetPill(editor, drag.pillId as TLShapeId, 'drag-drop', { surface: 'roster' })
          } catch {
            // The drop already ran; leftover transient preview cleanup has no
            // owned non-modal surface in this drag coordinator.
          }
        }, { history: 'ignore' })
        drag.onDragComplete?.()
      },
      cancelDrag,
      initialDrag.pointerId,
    )
    dragRef.current = initialDrag
    setGrabbing(true)
    return cancelClaim
  }, [cancelDrag, editor, frame, restoreHeldTouchAction, clearDirectoryTouch, canvasDrop])

  const startDrag = useCallback((
    e: React.PointerEvent,
    pillType: DragState['pillType'],
    value: string,
    displayName: string,
    color: string,
    onTap?: (e: PointerEvent) => void,
    onDragComplete?: () => void,
  ) => {
    if (e.button !== 0) return
    if (e.pointerType === 'touch' && e.isPrimary === false) return
    stopEventPropagation(e)
    pendingTouchCleanupRef.current?.()
    const initialDrag: DragState = {
      pointerId: e.pointerId, pillId: null, pillType, value, displayName, color,
      startX: e.clientX, startY: e.clientY, started: false, onTap, onDragComplete,
    }

    // Directory rows have an explicit scroll lane, and the compact unread list
    // never scrolls.
    // Both therefore drag immediately; other pills retain hold-to-drag.
    const directoryTouch = e.pointerType === 'touch'
      && window.matchMedia('(any-pointer: coarse)').matches
      && e.currentTarget instanceof HTMLElement
      && e.currentTarget.closest('.fleet-agents-shape .fleet-agents-body .fleet-agents-row-main, .fleet-chat-shape .fleet-filter-choices .fleet-agents-row-main, .fleet-chat-shape .fleet-unread-agent-rail .fleet-agents-pill')
    if (directoryTouch) {
      // The enlarged unread list is long: up and down scrolls it, even from a
      // name, so only a sideways finger takes one out.
      initialDrag.sideways = !!directoryTouch.closest('[data-rail-mode="enlarged"]')
      const cancelClaim = claimActiveDrag(initialDrag)
      directoryTouchCleanupRef.current = watchDirectoryTouchGesture(cancelClaim)
      return
    }

    // On touch inside scrollable directory lists, wait for a brief hold before
    // claiming pointer capture so vertical thumb swipes scroll the list cleanly
    // while a quick tap invokes onTap and a hold-and-move still drags a pill.
    if (e.pointerType === 'touch') {
      const pointerId = e.pointerId
      const targetEl = e.currentTarget instanceof HTMLElement ? e.currentTarget : null
      let holdTimer: ReturnType<typeof window.setTimeout> | null = null
      const cleanupPending = () => {
        if (holdTimer !== null) {
          window.clearTimeout(holdTimer)
          holdTimer = null
        }
        window.removeEventListener('pointermove', onPendingMove, true)
        window.removeEventListener('pointerup', onPendingUp, true)
        window.removeEventListener('pointercancel', onPendingCancel, true)
        if (pendingTouchCleanupRef.current === cleanupPending) {
          pendingTouchCleanupRef.current = null
        }
      }
      const onPendingMove = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        const dx = ev.clientX - initialDrag.startX
        const dy = ev.clientY - initialDrag.startY
        if (Math.abs(dx) >= DRAG_THRESHOLD || Math.abs(dy) >= DRAG_THRESHOLD) {
          cleanupPending()
        }
      }
      const onPendingUp = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        cleanupPending()
        onTap?.(ev)
      }
      const onPendingCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== pointerId) return
        cleanupPending()
      }
      pendingTouchCleanupRef.current = cleanupPending
      window.addEventListener('pointermove', onPendingMove, true)
      window.addEventListener('pointerup', onPendingUp, true)
      window.addEventListener('pointercancel', onPendingCancel, true)
      holdTimer = window.setTimeout(() => {
        holdTimer = null
        cleanupPending()
        if (targetEl) {
          heldTouchActionRef.current = { el: targetEl, prev: targetEl.style.touchAction }
          targetEl.style.touchAction = 'none'
        }
        claimActiveDrag(initialDrag)
      }, TOUCH_DRAG_HOLD_MS)
      return
    }

    e.preventDefault()
    claimActiveDrag(initialDrag)
  }, [claimActiveDrag])

  return { startDrag, grabbing }
}


export function useAgentDirectoryOrder(
  directoryContext: { agents: ReturnType<typeof useFleetAgents> }, view: AgentPanelView, tasks: ReturnType<typeof useFleetTasks>,
  projectContextNames: readonly string[], spawnModels: readonly SpawnModelCatalogEntry[],
  holding: boolean, arrivals: 'sorted' | 'append' = 'sorted',
) {
  const listedAgents = directoryContext.agents
  const orderKeyCacheRef = useRef<{
    knownProjects: readonly string[]
    spawnModels: typeof spawnModels
    byAgent: WeakMap<object, { project: string; name: string; model: string; modelCatalog: ReturnType<typeof fleetAgentModelCatalogOrder> }>
  }>({ knownProjects: [], spawnModels: [], byAgent: new WeakMap() })
  const orderKeys = useMemo(() => {
    if (orderKeyCacheRef.current.knownProjects !== projectContextNames || orderKeyCacheRef.current.spawnModels !== spawnModels) {
      orderKeyCacheRef.current = { knownProjects: projectContextNames, spawnModels: spawnModels, byAgent: new WeakMap() }
    }
    const cache = orderKeyCacheRef.current.byAgent
    const projects = new Map<string, string>()
    const names = new Map<string, string>()
    const models = new Map<string, string>()
    const modelCatalog = new Map<string, ReturnType<typeof fleetAgentModelCatalogOrder>>()
    for (const agent of listedAgents) {
      let entry = cache.get(agent)
      if (!entry) {
        entry = {
          project: fleetAgentProject(agent, projectContextNames),
          name: agentDisplayLabel(agent),
          model: fleetAgentModelLabel(agent, { spawnModels }),
          modelCatalog: fleetAgentModelCatalogOrder(agent, { spawnModels }),
        }
        cache.set(agent, entry)
      }
      projects.set(agent.id, entry.project)
      names.set(agent.id, entry.name)
      models.set(agent.id, entry.model)
      modelCatalog.set(agent.id, entry.modelCatalog)
    }
    return { projects, names, models, modelCatalog }
  }, [listedAgents, projectContextNames, spawnModels])
  // Build task lookup: agent id → active task (indexed once per activeTasks change,
  // avoiding an O(N_agents * log N * N_tasks) filter scan during directory sorting).
  const activeTasks = useMemo(() => {
    return tasks.filter(t => t.status === 'pending' || t.status === 'in_progress')
  }, [tasks])

  const activeTasksByShortId = useMemo(() => {
    const byExact = new Map<string, typeof activeTasks>()
    const byShort = new Map<string, typeof activeTasks>()
    for (const t of activeTasks) {
      const assignee = String(t.agent || t.assignee || '')
      if (!assignee) continue
      let exactList = byExact.get(assignee)
      if (!exactList) { exactList = []; byExact.set(assignee, exactList) }
      exactList.push(t)
      const dash = assignee.indexOf('-')
      const shortId = dash === -1 ? assignee : assignee.slice(0, dash)
      let shortList = byShort.get(shortId)
      if (!shortList) { shortList = []; byShort.set(shortId, shortList) }
      shortList.push(t)
    }
    return { byExact, byShort }
  }, [activeTasks])

  const getTasksForAgent = useCallback((agentId: string) => {
    const dash = agentId.indexOf('-')
    const shortId = dash === -1 ? agentId : agentId.slice(0, dash)
    const byShort = activeTasksByShortId.byShort.get(shortId)
    if (byShort && byShort.length > 0) return byShort
    const byExact = activeTasksByShortId.byExact.get(agentId)
    return byExact && byExact.length > 0 ? byExact : []
  }, [activeTasksByShortId])

  // Each agent's sortable copy, kept while its row object and bucket are the same.
  const sortableRef = useRef<Parameters<typeof sortableAgent>[0]>(new WeakMap())
  const previousRenderedOrder = useRef<(AgentPanelView & { ranks: Map<string, number>; times: Map<string, number> }) | null>(null)

  // Rows are memoized (FleetAgentListItem), so they no longer re-render on every
  // agents update; their relative times ("now", "3m", "activity unavailable:45s")
  // advance on this clock instead.
  const [rowClock, setRowClock] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setRowClock(Date.now()), ROW_CLOCK_MS)
    return () => window.clearInterval(id)
  }, [])

  const sortedAgents = useMemo(() => {
    const now = Date.now()
    const previous = previousRenderedOrder.current
    const prevOrder = previous?.sort === view.sort && previous.asc === view.asc ? previous.ranks : undefined
    const list: typeof listedAgents = []
    for (const a of directoryContext.agents) {
      // The same time the Active column shows (toFleetAgentDirectoryRow).
      const raw = a.last_active || a.last_seen || a.registered_at
      const parsed = raw ? new Date(raw).getTime() : 0
      const ts = Number.isFinite(parsed) ? parsed : 0
      const band = formatFleetAgentRelativeTime(ts, now)
      list.push(sortableAgent(sortableRef.current, a, ts, band, ts))
    }
    const taskOf = (agent: { id: string }) => {
      const task = getTasksForAgent(agent.id)[0]
      if (!task) return null
      return { rank: fleetAgentCategory(agent) === 'awake' ? 0 : 1, text: String(task.title || task.description || '') }
    }
    return orderFleetAgentDirectory(list, view, {
      name: agent => orderKeys.names.get(agent.id) || '',
      model: agent => orderKeys.models.get(agent.id) || '',
      modelCatalog: agent => orderKeys.modelCatalog.get(agent.id) || null,
      task: taskOf,
      project: agent => orderKeys.projects.get(agent.id) || '',
    }, { activity: { now, prevOrder, previousTimes: previous?.times } })
  }, [directoryContext, view, orderKeys, tasks, getTasksForAgent, rowClock])
  // Keep pending activity eligible for promotion when the grab is released.
  const shownAgents = useHeldOrder(sortedAgents, holding, `${view.sort}:${view.asc}`, agentId, arrivals)
  useLayoutEffect(() => {
    const previous = previousRenderedOrder.current
    if (holding && previous?.sort === view.sort && previous.asc === view.asc) return
    previousRenderedOrder.current = {
      sort: view.sort, asc: view.asc,
      ranks: new Map(shownAgents.map((agent, index) => [agent.id, index])),
      times: new Map(listedAgents.map(agent => [agent.id, agent.last_active ? Date.parse(agent.last_active) || 0 : 0])),
    }
  }, [shownAgents, listedAgents, view.sort, view.asc, holding])
  return { shownAgents, rowClock, getTasksForAgent }
}

export function useAgentDirectoryFamilies(
  shownAgents: ReturnType<typeof useFleetAgents>, view: AgentPanelView, query = '',
) {
  const [browseExpandedId, setBrowseExpandedId] = useState<string | null>(null)
  const [browseFolds, setBrowseFolds] = useState<Record<string, boolean>>({})
  // A search starts with all matches visible, including sleeping children.
  // Folding a result should never change the unfiltered directory.
  const [searchFolds, setSearchFolds] = useState<Record<string, boolean>>({})
  const [searchExpandedId, setSearchExpandedId] = useState<string | null>(null)
  const expandedId = query ? searchExpandedId : browseExpandedId
  const setExpandedId = query ? setSearchExpandedId : setBrowseExpandedId
  const childFoldOverrides = useMemo(() => query
    ? { ...Object.fromEntries(shownAgents.map(agent => [agent.id, false])), ...searchFolds }
    : browseFolds, [shownAgents, query, searchFolds, browseFolds])
  const setChildFoldOverrides = query ? setSearchFolds : setBrowseFolds
  const childFolding = useMemo(
    () => projectFleetAgentDirectoryFolding(shownAgents, childFoldOverrides),
    [shownAgents, childFoldOverrides],
  )
  // Under the Active sort a family sorts at its most recent member; the parent
  // row then shows that member's time (FleetAgentListItem).
  const placementLeads = useMemo(
    () => view.sort === 'active' ? familyPlacementLeads(shownAgents, childFolding.parentByChildId, view.asc) : new Map(),
    [view.sort, view.asc, shownAgents, childFolding.parentByChildId],
  )

  // One stable handler for every row's expand/fold control; each row passes its
  // own state.
  const cycleAgentState = useCallback((agentId: string, expanded: boolean, childCount: number, childrenFolded: boolean) => {
    if (expanded) {
      if (childCount > 0) {
        setChildFoldOverrides(current => ({ ...current, [agentId]: true }))
      }
      setExpandedId(null)
      return
    }
    if (childCount > 0 && childrenFolded) {
      setChildFoldOverrides(current => ({ ...current, [agentId]: false }))
      setExpandedId(null)
      return
    }
    if (childCount > 0) {
      setChildFoldOverrides(current => ({ ...current, [agentId]: false }))
    }
    setExpandedId(agentId)
  }, [setChildFoldOverrides, setExpandedId])
  function clearSearchFolds() {
    setSearchFolds({})
    setSearchExpandedId(null)
  }
  return { childFolding, placementLeads, expandedId, cycleAgentState, clearSearchFolds }
}

function FleetAgentsInner({ shape }: { shape: any }) {
  const editor = useEditor()
  const { w, h } = shape.props
  const styleVars = useFleetStyleVars()
  const containerRef = useRef<HTMLDivElement>(null)
  const isSelectedRef = useRef(false)
  isSelectedRef.current = useValue('isSelected', () => editor.getSelectedShapeIds().includes(shape.id), [editor, shape.id])

  // Capture-phase pointerdown: fires before tldraw's tl-container listener
  // can intercept. Marks non-drag clicks as handled so tldraw skips
  // setPointerCapture (which would steal the event from shape content).
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    function onPointerDown(e: PointerEvent) {
      const target = e.target as HTMLElement
      if (!el!.contains(target)) return
      // If shape is selected for drag/resize, let tldraw handle everything
      if (isSelectedRef.current) return
      // Let pill-drag elements handle their own events (they call stopEventPropagation)
      const isDraggable = target.closest('.fleet-agents-pill, .fleet-agents-label-chip')
      if (isDraggable) return
      // Mark handled on BOTH this editor and the main editor — each editor
      // tracks handled events independently, and the main editor's capture
      // listener fires before the overlay editor's (higher in DOM tree).
      editor.markEventAsHandled(e)
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [editor])

  const frameId = shape.parentId as string | undefined
  const docCtx = useContext(ProjectContext)
  const currentDoc = docCtx?.projectName || ''
  const agents = useFleetAgents(frameId)
  const totals = useFleetAgentTotals(frameId)
  const awakeCount = useMemo(() => frameId?.startsWith('shape:')
    ? agents.filter(agent => fleetAgentCategory(agent) === 'awake').length
    : totals.awake, [agents, frameId, totals.awake])
  const chatAgents = useFleetChatAgents(frameId)
  const tasks = useFleetTasks(frameId)
  const { startDrag, grabbing } = usePillDrag()
  // Pointer over the panel: the rows hold their places while it is.
  const [panelHovered, setPanelHovered] = useState(false)

  // Optimistic spawn cards — transient per-device state, not shared.
  const { id: userId } = useFleetIdentity()
  const [optimisticAgents, setOptimisticAgents] = useState<OptimisticAgent[]>([])
  const [spawnNotice, setSpawnNotice] = useState('')
  const pendingMints = JSON.stringify(optimisticAgents
    .filter(opt => opt.status === 'spawning' && opt.mailboxId)
    .map(opt => [opt.optimisticId, opt.mailboxId]))
  useEffect(() => {
    const pending: [string, string][] = JSON.parse(pendingMints)
    if (!pending.length) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      await Promise.all(pending.map(async ([optimisticId, mailboxId]) => {
        try {
          const result = mintOutcome(await getSpawnMailbox(mailboxId))
          if (cancelled) return
          if (result.status === 'spawning') {
            setOptimisticAgents(rows => {
              const row = rows.find(r => r.optimisticId === optimisticId)
              if (!row || (row.progressMessage === result.progressMessage && !row.errorMessage)) return rows
              return rows.map(r => r === row ? { ...r, progressMessage: result.progressMessage, errorMessage: undefined } : r)
            })
            return
          }
          setOptimisticAgents(rows => rows.map(row => row.optimisticId === optimisticId ? { ...row, ...result } : row))
        } catch (error: any) {
          if (cancelled) return
          const update = { errorMessage: `Awaiting launch confirmation: ${error?.message || error}` }
          setOptimisticAgents(rows => rows.map(row => row.optimisticId === optimisticId ? { ...row, ...update } : row))
        }
      }))
      if (!cancelled) timer = setTimeout(poll, 2000)
    }
    void poll()
    return () => { cancelled = true; clearTimeout(timer) }
  }, [pendingMints, userId])

  const requestMint = useCallback((opt: OptimisticAgent) => {
    const local = async () => {
      if (opt.checkout) {
        if (opt.checkout.user !== userId) throw new Error('The person who requested this checkout has changed.')
      }
      return spawnAgent(opt.model || undefined, opt.project, opt.name, opt.modelOptions || {}, {
        force: opt.force === true, machine: opt.machine || null, claudeCenter: opt.seat || null,
        ...(opt.checkout ? { operationId: opt.optimisticId, checkoutUser: opt.checkout.user, checkoutBindingId: opt.checkoutBindingId } : {}),
      })
    }
    const outside = isMintPlace(opt.machine)
    const launch = outside
      ? launchCloudAgent(userId, { machine: opt.machine, name: opt.name, model: opt.model || undefined, effort: opt.effort, seat: opt.seat, project: opt.project })
      : local()
    launch
      .then((result: any) => {
        const outcome = mintOutcome(result)
        setOptimisticAgents(rows => rows.map(row => row.optimisticId === opt.optimisticId
          ? { ...row, ...outcome } : row))
      })
      .catch((error: any) => {
        // A lost durable reply comes back queued. Never turn an explicit
        // unknown outcome into a second launch either.
        const unconfirmed = (outside && !error?.fleetServerRejected) ||
          /^(unknown-outcome|registration-incomplete): /.test(error?.message)
        const message = (unconfirmed && outside ? `${NO_ANSWER_YET} ` : '') + String(error?.message || error || 'Mint failed')
        setOptimisticAgents(rows => rows.map(row => row.optimisticId === opt.optimisticId
          ? { ...row, status: unconfirmed ? 'unconfirmed' : 'error', errorMessage: message } : row))
      })
  }, [userId])

  // Headers own the table's sort; awake/hibernating state never gates rows.
  const [view, setView] = useState<AgentPanelView>(() => normalizeAgentsView(getPref('fleet-agents-view')))
  useEffect(() => subscribePref(() => setView(normalizeAgentsView(getPref('fleet-agents-view')))), [])
  const updateView = (next: AgentPanelView) => { setView(next); setPref('fleet-agents-view', next) }
  const sortBy = (sort: AgentPanelSort) => updateView(clickColumn(view, sort))
  // Every awake agent, held at once: the first live page of the roster does
  // not reach everyone awake in a large fleet, and an awake agent missing from
  // the panel is the one being looked for.
  useEffect(() => {
    if (frameId?.startsWith('shape:')) return
    loadAwakeFleetAgents().catch((error: Error) => console.warn('[fleet] awake agents unavailable:', error.message))
  }, [frameId])

  // A filter the person set or cleared is stored and seeds every mount; until
  // they make one, the panel follows the default scope for the current doc.
  const seedPanelFilter = () => initialAgentPanelFilter(getPref('fleet-agents-filter'), currentDoc, getPref('fleet-agents-default-scope'))
  const [panelFilter, setPanelFilter] = useState<AgentPanelFilter>(seedPanelFilter)
  const panelFilterRef = useRef(panelFilter)
  panelFilterRef.current = panelFilter
  const updatePanelFilter = useCallback((next: AgentPanelFilter | ((current: AgentPanelFilter) => AgentPanelFilter)) => {
    const value = typeof next === 'function' ? next(panelFilterRef.current) : next
    setPanelFilter(value)
    setPref('fleet-agents-filter', value)
  }, [])
  useEffect(() => {
    setPanelFilter(seedPanelFilter())
    return subscribePref(() => setPanelFilter(seedPanelFilter()))
  }, [currentDoc])
  // The field is a filter: the mint button switches it to mint only until the
  // mint is made or the field closes.
  const [fieldMode, setFieldMode] = useState<'mint' | 'filter'>('filter')
  const [fieldOpen, setFieldOpen] = useState(false)
  const filterOpen = fieldOpen && fieldMode === 'filter'
  const spawnFocused = fieldOpen && fieldMode === 'mint'
  // The open picker sits above the footer, over the agent list, so its height
  // is the room from the panel's top to the footer, measured while it is open.
  const footerRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const footer = footerRef.current
    const panel = footer?.offsetParent
    if (!fieldOpen || !footer || !panel) return
    const measure = () => footer.style.setProperty('--fleet-agents-mint-room', `${footer.offsetTop}px`)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(panel)
    return () => observer.disconnect()
  }, [fieldOpen])
  const [filterField, setFilterField] = useState<AgentFilterField>('name')
  const [filterQuery, setFilterQuery] = useState('')
  const filteredRoster = useAgentPanelFilter(panelFilter, userId || '', false, filterOpen, !!frameId?.startsWith('shape:'))
  const filterOptions = useMemo(() => {
    const options = filteredRoster.options
    if (!currentDoc || !options.projects.includes(currentDoc)) return options
    return { ...options, projects: [currentDoc, ...options.projects.filter(project => project !== currentDoc)] }
  }, [filteredRoster.options, currentDoc])
  const filterSummary = agentPanelFilterSummary(panelFilter)
  const scopedToCurrentProject = isProjectOnlyFilter(panelFilter, currentDoc)
  const listedAgents = useMemo(() => {
    if (filteredRoster.active) {
      const heldById = new Map(agents.map((agent: any) => [agent.id, agent]))
      return filteredRoster.rows.map(row => heldById.get(row.id) || fleetTableDeadRowToAgent(row))
    }
    return agents
  }, [agents, filteredRoster.active, filteredRoster.rows])
  const directoryContext = useMemo(() => projectFleetAgentDirectoryContext(listedAgents), [listedAgents])
  const awakeLabel = useMemo(() => awakeCountLabel(
    awakeCount,
    filteredRoster.active ? listedAgents.filter((agent: any) => fleetAgentCategory(agent) === 'awake').length : null,
    filteredRoster.active && filteredRoster.hasMore,
  ), [awakeCount, filteredRoster.active, filteredRoster.hasMore, listedAgents])
  useEffect(() => {
    if (!frameId?.startsWith('shape:')) ensureFleetAgentsHeld(directoryContext.missingParentIds)
  }, [directoryContext, frameId])

  // Spawn input — always visible, fetches projects for autocomplete.
  // Starts empty/ghosted; the ghost shows the currently viewed project.
  const [{ text: spawnDoc, start, end }, setMint] = useState(() => mintSelection(''))
  useEffect(() => {
    const rememberChat = (event: Event) => {
      const target = event.target instanceof Element ? event.target : null
      const chat = target?.closest('.fleet-chat-shape')?.closest('[data-shape-id]')
      if (chat) currentConversationShape.set({ editor, id: chat.getAttribute('data-shape-id') as TLShapeId })
    }
    document.addEventListener('pointerdown', rememberChat, true)
    document.addEventListener('focusin', rememberChat, true)
    return () => {
      document.removeEventListener('pointerdown', rememberChat, true)
      document.removeEventListener('focusin', rememberChat, true)
    }
  }, [editor])
  const conversationFilter = useValue('agents-current-conversation', () => {
    const current = currentConversationShape.get()
    const chat: any = current?.editor === editor && editor.getShape(current.id)
    return JSON.stringify(chat?.props?.filter || [])
  }, [editor])
  const conversationKey = useMemo(() => (
    [...new Set(
      (JSON.parse(conversationFilter) as string[][][]).flat()
        .filter(([role]) => role === 'to' || role === 'from')
        .flatMap(([, value]) => resolveFleetAgentLabelIds(value))
        .filter(id => id !== userId),
    )].sort().join('\0')
  ), [conversationFilter, chatAgents, userId])
  const conversation = useMemo(() => new Set<string>(
    conversationKey ? conversationKey.split('\0') : [],
  ), [conversationKey])
  // The agents in the conversation being viewed are held, so a reply's sender
  // is in the table even when it is past the roster's first page.
  useEffect(() => {
    if (frameId?.startsWith('shape:') || conversation.size === 0) return
    ensureFleetAgentsHeld([...conversation])
  }, [conversation, frameId])
  // Live project list — re-fetches on the server's `projects-updated` event so a
  // newly-created project shows up here without a manual reload.
  const allProjectChoices = useFleetProjectChoices()
  // The machine a mint launches on. null is the usual route (sends no
  // machine); a key is a connected daemon the person picked, which then
  // decides the projects, models and seats offered, as delegate's mint.machine does.
  const { machines: connectedDaemons, places: mintPlaces, refresh: refreshConnectedDaemons } = useConnectedDaemons()
  // The usual route's daemon, as the server last resolved it with none chosen.
  const [usualMintMachine, setUsualMintMachine] = useState<string | null>(null)
  // The machine is a mint option like effort and seat: `machine:<name>` in the
  // mint text, offered when more than one daemon is connected. Accepts either
  // the unambiguous short host name (`air`) or the full daemon key (`air:testing`).
  const parsedSpawn = useMemo(() => parseMintInput(spawnDoc), [spawnDoc])
  const typedMintMachine = parsedSpawn.options.machine
  const machineTyped = typedMintMachine !== undefined
  const resolvedTypedMintMachine = useMemo(
    () => resolveMintMachineKey(typedMintMachine, connectedDaemons),
    [typedMintMachine, connectedDaemons],
  )
  const machineError = !machineTyped || resolvedTypedMintMachine ? ''
    : !typedMintMachine ? 'Choose a machine.'
    : connectedDaemons.some(key => key.startsWith(typedMintMachine + ':'))
      ? `Choose the full machine name for ${typedMintMachine}.`
      : `${typedMintMachine} isn't connected.`
  // The model decides which machines there are to choose from. One that the usual
  // machine doesn't have goes to the first that does, unless a machine is typed.
  // Somebody with no usual machine chooses, unless there is only one.
  const [modelMachines, setModelMachines] = useState<ReturnType<typeof useModelMachines>>(() => new Map())
  const typedModel = parsedSpawn.model
  const machinesForModel = useMemo(
    () => typedModel ? machinesWith(typedModel, connectedDaemons, modelMachines) : connectedDaemons,
    [typedModel, connectedDaemons, modelMachines],
  )
  const impliedMachine = machineTyped || !typedModel ? null
    : usualMintMachine ? (modelMachines.has(usualMintMachine) && !machinesForModel.includes(usualMintMachine) ? machinesForModel[0] || null : null)
    : machinesForModel.length === 1 ? machinesForModel[0] : null
  const chosenMintMachine = resolvedTypedMintMachine || impliedMachine
  // The usual machine can share its availability lookup. A launch must
  // always send the exact key selected, even if the usual route changes.
  const mintMachine = chosenMintMachine && chosenMintMachine !== usualMintMachine
    ? chosenMintMachine
    : null
  // Outside the connected machines there are no project files, so a project is an optional label.
  const outside = isMintPlace(mintMachine)
  const { projects: projectChoices, loading: mintProjectsFetching, error: mintProjectsError, refresh: refreshMintProjects } = useFleetMintProjects(machineError ? null : userId, mintMachine)
  // Waiting only when there is nothing to choose from yet: a background
  // refetch keeps the list it has and leaves Mint usable.
  const mintProjectsLoading = mintProjectsFetching && !projectChoices.length
  const rawProjectList = useMemo(() => [...(outside ? [NO_PROJECT] : []), ...projectChoices.map(project => project.name)], [projectChoices, outside])
  const projectParents = useMemo(() => Object.fromEntries(projectChoices.map(project => [project.name, project.pickerParent])), [projectChoices])
  const bookCollections = useFleetBookCollections()
  const projectList = useMemo(
    () => currentProjectFirst(bookPickerRows(rawProjectList, projectParents, bookCollections), currentDoc).map(row => row.project),
    [rawProjectList, projectParents, bookCollections, currentDoc],
  )
  const projectContextKey = useMemo(() => allProjectChoices.map(project => project.name).join('\0'), [allProjectChoices])
  const projectContextNames = useMemo(() => projectContextKey ? projectContextKey.split('\0') : [], [projectContextKey])
  const defaultMintProject = projectList.includes(currentDoc) ? currentDoc : outside ? NO_PROJECT : ''
  const spawnAvailabilityProject = parsedSpawn.project || currentDoc
  const spawnModelInfo = useAvailableSpawnModels(machineError ? null : userId, { project: spawnAvailabilityProject, machine: mintMachine })
  useEffect(() => {
    // Only the answer to a question that named no machine says which one is usual. Right
    // after a change of machine, the list here is still the previous machine's.
    const askedForNone = spawnModelInfo.loadContextKey === spawnModelCatalogContextKey({ user: userId, project: spawnAvailabilityProject, machine: null })
    if (!mintMachine && !spawnModelInfo.loading && askedForNone) setUsualMintMachine(spawnModelInfo.daemonKey)
  }, [mintMachine, spawnModelInfo.loading, spawnModelInfo.daemonKey, spawnModelInfo.loadContextKey, userId, spawnAvailabilityProject])
  const shownMintMachine = machineTyped ? resolvedTypedMintMachine : impliedMachine || usualMintMachine
  const everyMachinesModels = useModelMachines({ userId, open: spawnFocused, daemons: connectedDaemons, places: mintPlaces, current: spawnModelInfo })
  useEffect(() => setModelMachines(everyMachinesModels), [everyMachinesModels])
  // A daemon's hello refreshes the project list. Refresh the machine choices
  // too so a missing selection can recover without editing the field.
  useEffect(() => {
    if (spawnFocused && machineTyped) return subscribe('projects', null, refreshConnectedDaemons)
  }, [spawnFocused, machineTyped, refreshConnectedDaemons])
  // Someone new has no usual machine, so with several connected the server
  // cannot list projects until they pick one.
  const mintListError = mintProjectsError && !shownMintMachine && connectedDaemons.length > 1
    ? `Choose a machine first: ${[...mintMachineDisplayNames(connectedDaemons).values()].join(' or ')}`
    : mintProjectsError
  const agentHover = useFleetAgentHoverActions()
  // Labels read the catalog for this panel's spawn-availability context only:
  // its settled reply when it has one, otherwise that context's remembered
  // list. Mint above keeps the live reply (previous list while fetching), but
  // a previous machine's list never labels this machine's rows.
  const catalogContextKey = useMemo(
    () => spawnModelCatalogContextKey({ user: machineError ? null : userId, project: spawnAvailabilityProject, machine: mintMachine }),
    [machineError, userId, spawnAvailabilityProject, mintMachine],
  )
  const rememberedCatalogModels = useMemo(
    () => agentHover.getLastKnownSpawnModels(catalogContextKey),
    [agentHover, catalogContextKey],
  )
  const labelCatalog = chooseLabelSpawnModels<SpawnModelCatalogEntry>({
    contextKey: catalogContextKey,
    load: { status: spawnModelInfo.loadStatus, contextKey: spawnModelInfo.loadContextKey, models: spawnModelInfo.models },
    rememberedModels: rememberedCatalogModels,
  })
  const catalogModels = labelCatalog.models
  useEffect(() => {
    agentHover.setSpawnModels(catalogModels, projectContextNames, {
      contextKey: catalogContextKey,
      authoritative: labelCatalog.authoritative,
    })
  }, [agentHover, catalogModels, projectContextNames, catalogContextKey, labelCatalog.authoritative])
  // With a machine typed, its own models. Otherwise every model that some machine has.
  const offeredModels = useMemo(
    () => machineTyped ? spawnModelInfo.models : everyModel(new Map([...modelMachines, ...(usualMintMachine || modelMachines.size ? [] : [['', spawnModelInfo.models] as const])]), usualMintMachine),
    [machineTyped, spawnModelInfo.models, modelMachines, usualMintMachine],
  )
  const spawnModels = useMemo(() => offeredModels.map(model => model.alias), [offeredModels])
  const primarySpawnModels = useMemo(() => {
    const primary = offeredModels.filter(model => !model.pinned && !model.aliasedBy).map(model => model.alias)
    return primary.length ? primary : spawnModels
  }, [offeredModels, spawnModels])
  const modelByAlias = useMemo(
    () => new Map(offeredModels.map(model => [model.alias, model])),
    [offeredModels],
  )
  const defaultSpawnModel = spawnModelInfo.defaultAlias
  const [catName] = useState(() => CAT_NAMES[Math.floor(Math.random() * CAT_NAMES.length)])
  const spawnInputRef = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    const input = spawnInputRef.current
    if (spawnFocused && input && (input.selectionStart !== start || input.selectionEnd !== end)) {
      input.setSelectionRange(start, end)
    }
  }, [spawnFocused, spawnDoc, start, end])
  const fieldSelectorRef = useRef<HTMLSpanElement>(null)
  // A refreshed list must never put another destination under the Enter key.
  const [dropdownChoice, setDropdownChoice] = useState<string>()
  const [dropdownDismissed, setDropdownDismissed] = useState(false)
  const checkoutAttempt = useRef<string | null>(null)
  const [cloning, setCloning] = useState(false)
  useEffect(() => () => { checkoutAttempt.current = null }, [])
  const closeFieldSelector = useCallback(() => {
    checkoutAttempt.current = null
    setCloning(false)
    setFieldOpen(false)
    setFieldMode('filter')
    setDropdownChoice(undefined)
    setDropdownDismissed(true)
    if (fieldSelectorRef.current?.contains(document.activeElement)) {
      (document.activeElement as HTMLElement).blur()
    }
  }, [])
  useOutsidePointerDown(fieldOpen, within(fieldSelectorRef), closeFieldSelector)
  useEffect(() => {
    if (spawnFocused) { void refreshMintProjects(); refreshConnectedDaemons() }
  }, [spawnFocused, refreshMintProjects, refreshConnectedDaemons])
  const openFieldSelector = (action: string) => {
    if (action !== 'filter' && action !== 'mint') return
    if (fieldOpen && fieldMode === action) { closeFieldSelector(); return }
    setFieldMode(action)
    setFieldOpen(true)
    spawnInputRef.current?.focus()
  }

  // The model as the chosen machine has it: its options and seats can differ between machines.
  const selectedModelRow = useMemo(() => {
    const alias = parsedSpawn.model || defaultSpawnModel
    const machine = shownMintMachine && modelMachines.get(shownMintMachine)
    return spawnModelInfo.models.find(model => model.alias === alias && (!shownMintMachine || spawnModelInfo.daemonKey === shownMintMachine))
      || (machine || spawnModelInfo.models).find(model => model.alias === alias)
  }, [spawnModelInfo.models, spawnModelInfo.daemonKey, parsedSpawn.model, defaultSpawnModel, shownMintMachine, modelMachines])
  const selectedModelOptions = useMemo(() => selectedModelRow?.options || {}, [selectedModelRow])
  const activeOptionSpecs = useMemo(
    () => activeSpawnOptions(selectedModelOptions, parsedSpawn.options || {}),
    [selectedModelOptions, parsedSpawn.options],
  )
  const selectedModelKind = selectedModelRow?.kind || null
  // The account a mint naming none gets: the daemon chooses it per model.
  const defaultClaudeAccount = selectedModelRow?.account || spawnModelInfo.defaultClaudeAccount
  // Machine, the model's own options, seat: every option the mint offers, in row order.
  const seatAccounts = selectedModelKind === 'claude' ? spawnModelInfo.claudeAccounts
    : outside && selectedModelKind === 'agy' ? spawnModelInfo.geminiAccounts.filter(account => account.ok) : []
  const unusableSeat = (name: string) => {
    const reason = selectedModelKind === 'agy' && spawnModelInfo.geminiAccounts.find(account => account.name === name)?.reason
    return reason ? ` (${reason})` : ''
  }
  const mintOptions = useMemo<SpawnOptionSpecs>(() => mintOptionSpecs({
    modelOptions: activeOptionSpecs,
    machines: machinesForModel.length ? machinesForModel : connectedDaemons, machineTyped,
    defaultMachine: shownMintMachine,
    accounts: seatAccounts.map(account => account.name),
    defaultAccount: selectedModelKind === 'agy' ? spawnModelInfo.defaultGeminiAccount : defaultClaudeAccount,
  }), [activeOptionSpecs, connectedDaemons, machinesForModel, machineTyped, shownMintMachine, seatAccounts.map(account => account.name).join('\0'), selectedModelKind, spawnModelInfo.defaultGeminiAccount, defaultClaudeAccount])
  const mintLabels = useMemo(() => {
    const active = activeMintToken(spawnDoc)
    return mintOptionLabels(mintOptions, parsedSpawn.options || {}, active.pos === 4 ? active.prefix : '')
  }, [mintOptions, parsedSpawn.options, spawnDoc])
  const beforeCursor = spawnDoc.slice(0, start)
  const { pos: segPos, prefix: activeOptionPrefix, candidates: rawCandidates } = useMemo(() => {
    return getSegmentCandidates(beforeCursor, projectList, spawnModels, mintOptions, primarySpawnModels)
  }, [beforeCursor, projectList, spawnModels, mintOptions, primarySpawnModels])
  const activeOptionKey = segPos === 4 ? mintActiveOptionKey(activeOptionPrefix, mintOptions) : null
  const accountUsage = (name: string) => claudeUsageForModel(
    spawnModelInfo.claudeAccounts.find(account => account.name === name)?.usage,
    selectedModelRow,
  )
  const accountOwners = (name: string) => spawnModelInfo.claudeAccounts.find(account => account.name === name)?.owners || []
  const projectCandidateRows = useMemo(
    () => {
      const rows = bookPickerRows(rawProjectList, projectParents, bookCollections, project => rawCandidates.includes(project))
      return rawCandidates.includes(currentDoc) ? currentProjectFirst(rows, currentDoc) : rows
    },
    [rawProjectList, projectParents, bookCollections, rawCandidates, currentDoc],
  )
  // Each model's seat: remaining allowance and reset, from the daemon's probe.
  const seatLine = (alias: string) => seatUsageSummary(spawnModelInfo.models.find(model => model.alias === alias)?.usage)
  const selectedSpawnModel = parsedSpawn.model || defaultSpawnModel
  // What minting on that seat does (the rule the daemon's mint enforces): an
  // exhausted seat needs "Mint anyway", a low one says so, an unread one is silent.
  const chosenSeat = splitMintOptions(parsedSpawn.options || {}).seat
  const seatIsDeclared = Boolean(chosenSeat && mintOptions.seat?.values?.[chosenSeat])
  const selectedSeatVerdict = seatIsDeclared
    ? seatMintVerdict(accountUsage(chosenSeat!), { label: `seat ${chosenSeat}'s` })
    : selectedModelRow?.waits
    ? { warn: selectedModelRow.waits, refuse: undefined, seat: seatUsageSummary(selectedModelRow.usage)! }
    : selectedSpawnModel
    ? seatMintVerdict(spawnModelInfo.models.find(model => model.alias === selectedSpawnModel)?.usage, {
        // A Claude model with no seat chosen launches on the daemon's default seat: name it.
        label: selectedModelKind === 'claude' && defaultClaudeAccount
          ? `seat ${defaultClaudeAccount}'s`
          : `${selectedSpawnModel}'s`,
      })
    : null
  const segCandidates = segPos === 1
    ? projectCandidateRows.filter(row => rawCandidates.includes(row.project)).map(row => row.project)
    : rawCandidates
  const selectedMintProject = parsedSpawn.project || defaultMintProject
  const missingProjects = useMemo(() => new Set(projectChoices.filter(row => row.local === false).map(row => row.name)), [projectChoices])
  const [previewGeneration, setPreviewGeneration] = useState(0)
  const needsCheckout = !machineError && !outside && missingProjects.has(selectedMintProject)
  const checkout = useMintCheckout(spawnFocused && needsCheckout ? selectedMintProject : '', userId, shownMintMachine, previewGeneration)
  const preview = checkout?.preview
  const machines = mintMachineDisplayNames(connectedDaemons)
  const cloneLabel = preview && `Clone to ${machines.get(preview.machine) || preview.machine} and start`
  const dropdownIdx = dropdownChoice === undefined ? -1 : segCandidates.indexOf(dropdownChoice)
  const highlightedCandidate = dropdownChoice ?? (segPos === 1 ? selectedMintProject : undefined)
  const projectInvalid = useMemo(
    () => projectUnresolvable(spawnDoc, projectList, outside ? defaultMintProject : currentDoc),
    [spawnDoc, projectList, currentDoc, outside, defaultMintProject],
  )
  // Picker refusals stay by the button. Once requested, a launch owns its own status.
  const [spawnError, setSpawnError] = useState('')
  // What is half typed is not wrong yet: the form says what is missing once somebody tries.
  const [tried, setTried] = useState(false)
  const outsideOptions = outside ? Object.keys(parsedSpawn.options || {}).filter(key => !mintOptions[key]) : []
  const notThere = !!(typedModel && machineTyped && resolvedTypedMintMachine && modelMachines.has(resolvedTypedMintMachine)
    && machinesForModel.length && !machinesForModel.includes(resolvedTypedMintMachine))
  // A seat somebody typed is the one it starts on, or it doesn't start: leaving it out
  // would start it on the usual account without a word.
  const typedSeat = parsedSpawn.options?.seat
  const seats = Object.keys(mintOptions.seat?.values || {})
  const seatProblem = typedSeat === undefined || seatIsDeclared ? ''
    : !seats.length ? `${selectedSpawnModel} on ${machines.get(shownMintMachine || '') || 'this machine'} has no seats to choose`
    : !typedSeat ? `Choose a seat: ${seats.join(', ')}`
    : `Seat ${typedSeat} can't be used${unusableSeat(typedSeat)}. There's ${seats.join(', ')}`
  const spawnValidationError = projectInvalid
    ? projectProblem(spawnDoc, currentDoc)
    : notThere ? `${typedModel} isn't on ${typedMintMachine}. It's on ${machinesForModel.map(machine => mintMachineDisplayNames(connectedDaemons).get(machine) || machine).join(', ')}`
    : outsideOptions.length ? `${selectedSpawnModel} on ${mintMachine} takes no ${outsideOptions.join(' or ')}` : seatProblem
  const spawnInvalid = !!machineError || projectInvalid || !!spawnValidationError || (!needsCheckout && !!spawnError) || mintProjectsLoading || !!mintProjectsError || !projectList.length || (needsCheckout && !preview)
  const spawnTooltip = machineError || spawnError || mintListError || spawnValidationError || (mintProjectsLoading ? 'Loading mint projects' : !projectList.length ? 'No active projects available' : needsCheckout ? checkout?.error || cloneLabel || 'Checking hosted revision…' : 'Mint agent')
  const saysWhy = !!spawnError || (tried && spawnInvalid)
  // Before that, only what an empty form needs to begin with, and how a clone is going.
  const hint = spawnInvalid && (!spawnDoc.trim() || needsCheckout) ? spawnTooltip : spawnNotice
  const submitSpawn = useCallback(async (opts?: { force?: boolean; clone?: boolean }) => {
    if (checkoutAttempt.current) return
    if (spawnInvalid) { setTried(true); spawnInputRef.current?.focus(); return }
    if (needsCheckout && (!opts?.clone || !preview)) return
    const force = opts?.force === true
    if (selectedSeatVerdict?.refuse && !force) {
      // Refused here, before an optimistic card: the alert below offers "Mint anyway".
      spawnInputRef.current?.focus()
      return
    }
    if (!canSubmitSpawn(spawnDoc, projectList, outside ? defaultMintProject : currentDoc)) {
      setSpawnError(projectProblem(spawnDoc, currentDoc))
      spawnInputRef.current?.focus()
      return
    }
    const { project, name, model } = parsedSpawn
    const { modelOptions: options } = splitMintOptions(parsedSpawn.options || {})
    setSpawnError('')
    setSpawnNotice('')
    setDropdownDismissed(true)

    // One identity for this checkout and the durable launch it authorizes.
    const optimisticId = `opt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const optimistic: OptimisticAgent = {
      optimisticId,
      model: model || defaultSpawnModel,
      name: name || (outside || needsCheckout ? catName : undefined),
      project: [project || (outside ? defaultMintProject : currentDoc)].find(value => value && value !== NO_PROJECT),
      effort: options.effort || undefined,
      modelOptions: options,
      ...(force ? { force: true } : {}),
      ...(chosenMintMachine ? { machine: chosenMintMachine } : {}),
      ...(needsCheckout && preview ? { machine: preview.machine, checkout: preview } : {}),
      ...(seatIsDeclared ? { seat: chosenSeat } : {}),
      startedAt: Date.now(),
      status: 'spawning',
    }
    if (optimistic.checkout) {
      checkoutAttempt.current = optimisticId
      setCloning(true)
      try {
        optimistic.checkoutBindingId = await prepareMintCheckout(optimistic.checkout, optimisticId, optimistic.model, optimistic.seat)
      } catch (error) {
        if (checkoutAttempt.current === optimisticId) {
          checkoutAttempt.current = null
          setCloning(false)
          if (error instanceof Error && 'code' in error && error.code === 'checkout-revision-changed') {
            setPreviewGeneration(value => value + 1)
          }
          setSpawnError(error instanceof Error ? error.message : String(error))
          spawnInputRef.current?.focus()
        }
        return
      }
      // Closing or editing while the daemon worked retired this confirmation.
      if (checkoutAttempt.current !== optimisticId) return
      checkoutAttempt.current = null
    }
    setOptimisticAgents(prev => [...prev, optimistic])
    requestMint(optimistic)
    // The next agent does not begin with this one's words.
    setMint(mintSelection(''))
    closeFieldSelector()
  }, [spawnDoc, projectList, currentDoc, parsedSpawn, defaultSpawnModel, requestMint, closeFieldSelector, selectedSeatVerdict, chosenMintMachine, seatIsDeclared, chosenSeat, outside, defaultMintProject, catName, needsCheckout, preview, spawnInvalid])
  const dropdownOpen = spawnFocused && !dropdownDismissed && dropdownChoice !== undefined
  const spawnDefaults = useMemo<[string, string, string]>(() => [
    defaultMintProject,
    catName,
    defaultSpawnModel,
  ], [defaultMintProject, catName, defaultSpawnModel])
  const editMint = (selection: ReturnType<typeof mintSelection>) => {
    checkoutAttempt.current = null
    setCloning(false)
    setMint(selection)
    setTried(false)
    setSpawnError('')
    setSpawnNotice('')
    setDropdownChoice(undefined)
    setDropdownDismissed(false)
  }
  const chooseSpawnField = (selection: ReturnType<typeof mintSelection>) => {
    editMint(selection)
    spawnInputRef.current?.focus()
  }
  const acceptCandidate = (candidate: string) => {
    if (!segCandidates.includes(candidate)) return
    chooseSpawnField(completeMintToken(spawnDoc, start, candidate))
    setDropdownDismissed(true)
  }

  // Hold while hovered or grabbing. A filter edit adds rows in their sorted slots.
  const { shownAgents, rowClock, getTasksForAgent } = useAgentDirectoryOrder(
    directoryContext, view, tasks, projectContextNames, catalogModels, panelHovered || grabbing,
  )
  const { childFolding, placementLeads, expandedId, cycleAgentState } = useAgentDirectoryFamilies(shownAgents, view)
  // Reconcile: drop an optimistic card when a matching real agent arrives.
  // Runs on every agents update and when optimistic rows change. Only writes
  // state when at least one row reconciles, so the effect settles after one pass.
  useEffect(() => {
    if (optimisticAgents.length === 0) return
    let notice = ''
    let changed = false
    const remaining = optimisticAgents.filter(opt => {
      const matchingNewAgent = matchingAgentForOptimistic(opt, agents)
      if (matchingNewAgent) {
        if (opt.name && matchingNewAgent.friendly_name && matchingNewAgent.friendly_name !== opt.name) {
          notice = `"${opt.name}" was taken; minted "${matchingNewAgent.friendly_name}"`
        }
        changed = true
        return false
      }
      return true
    })
    if (!changed) return
    setOptimisticAgents(remaining)
    if (notice) setSpawnNotice(notice)
  }, [agents, optimisticAgents])

  const rowItems = useMemo<AgentListItem[]>(() => {
    // Pending and failed launches stay visible across filters. Once
    // confirmed, only the filtered directory decides where the agent appears.
    const launches = optimisticAgents.filter(opt => !matchingAgentForOptimistic(opt, agents))
    const reserved = new Set(launches.filter(opt => opt.status !== 'unconfirmed').map(opt => opt.agentId))
    return [
      ...launches.map((opt): AgentListItem => ({ type: 'optimistic', opt })),
      ...childFolding.visibleAgents
        .filter(agent => !reserved.has(agent.id))
        .map((agent): AgentListItem => ({ type: 'agent', agent })),
    ]
  }, [optimisticAgents, agents, childFolding])

  const lastPagedRowCountRef = useRef(-1)
  useEffect(() => {
    lastPagedRowCountRef.current = -1
  }, [view])

  // Clean up any permanent pill shapes that were children of this panel (legacy)
  const cleanedRef = useRef(false)
  if (!cleanedRef.current) {
    cleanedRef.current = true
    const orphanPills = editor.getCurrentPageShapes()
      .filter((s: any) => s.type === 'fleet-pill' && s.parentId === shape.id)
    for (const orphan of orphanPills) {
      deleteFleetPill(editor, orphan.id, 'legacy-orphan', { surface: 'roster' })
    }
  }

  return (
    <HTMLContainer
      style={{
        width: w,
        height: h,
        pointerEvents: 'all',
        overflow: 'hidden',
      }}
    >
      <div
        ref={containerRef}
        className="fleet-shape fleet-agents-shape"
        onPointerEnter={() => setPanelHovered(true)}
        onPointerLeave={() => setPanelHovered(false)}
        style={{
          ...styleVars,
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 0,
          fontSize: 'var(--fleet-font-secondary, calc(var(--fleet-base-font, 11px) * 0.88))',
          overflow: 'hidden',
          fontFamily: "'SF Mono', 'Menlo', 'Consolas', monospace",
          position: 'relative',
        }}
      >
        <FleetPanelButtonGroup editor={editor} shape={shape} />

        <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} onTouchStart={keepButtonTap} onTouchEnd={keepButtonTap}>
        <FleetAgentDirectoryHeader view={view} sortBy={sortBy} hasMore={filteredRoster.hasMore} />

        {/* Agent rows — scrollable flat list */}
        {rowItems.length === 0 ? (
          <div className="fleet-agents-body">
            <div className="fleet-agents-empty">
              <span>{filteredRoster.error || (filteredRoster.loading ? 'Searching agents…' : filteredRoster.hasMore ? 'More agents to search' : scopedToCurrentProject ? `No agents in ${currentDoc}` : filteredRoster.active ? 'No agents match' : 'No agents')}</span>
              {scopedToCurrentProject && !filteredRoster.loading && !filteredRoster.error && (
                <button
                  type="button"
                  className="fleet-agents-scope-btn"
                  style={{ marginLeft: 6 }}
                  onPointerDown={stopEventPropagation}
                  onClick={() => updatePanelFilter({ ...EMPTY_AGENT_PANEL_FILTER })}
                >Show all</button>
              )}
            </div>
          </div>
        ) : (
          <Virtuoso
            data={rowItems}
            components={FLEET_AGENTS_VIRTUOSO_COMPONENTS}
            style={{ flex: 1, minHeight: 0 }}
            overscan={240}
            endReached={() => {
              if (filteredRoster.active) return
              if (!shouldPageMoreAgentRows(rowItems, lastPagedRowCountRef.current)) return
              lastPagedRowCountRef.current = rowItems.length
              void loadNextAgentsPage()
            }}
            itemContent={(_, item) => (
              item.type === 'optimistic' ? (
                <OptimisticAgentRow
                  opt={item.opt}
                  spawnModels={catalogModels}
                  onStartDrag={startDrag}
                  onDismiss={() => {
                    setOptimisticAgents(prev => prev.filter(o => o.optimisticId !== item.opt.optimisticId))
                  }}
                  onRetry={() => {
                    // A refusal can be recorded before there is a mailbox.
                    // Only an explicit retry gets a new operation id.
                    const retry: OptimisticAgent = {
                      ...item.opt, status: 'spawning',
                      optimisticId: crypto.randomUUID(),
                      agentId: undefined, mailboxId: undefined, assignedName: undefined, errorMessage: undefined, progressMessage: undefined,
                    }
                    setOptimisticAgents(prev => prev.map(o =>
                      o.optimisticId === item.opt.optimisticId ? retry : o
                    ))
                    requestMint(retry)
                  }}
                />
              ) : (
                <FleetAgentListItem
                  agent={item.agent}
                  capability={daemonCapabilityFor(item.agent)}
                  spawnModels={catalogModels}
                  tasks={getTasksForAgent(item.agent.id)}
                  expanded={expandedId === item.agent.id}
                  isChild={childFolding.parentByChildId.has(item.agent.id)}
                  childCount={childFolding.childCounts.get(item.agent.id) || 0}
                  childrenFolded={childFolding.foldedParentIds.has(item.agent.id)}
                  knownProjects={projectContextNames}
                  clock={rowClock}
                  placedByTs={placementLeads.get(item.agent.id)?._ts}
                  placedByName={placementLeads.has(item.agent.id) ? fleetAgentVisibleName(placementLeads.get(item.agent.id)) : undefined}
                  onCycle={cycleAgentState}
                  startDrag={startDrag}
                />
              )
            )}
          />
        )}

        {filteredRoster.active && filteredRoster.hasMore && <button type="button" className="fleet-agents-scope-btn"
          onPointerDown={stopEventPropagation} disabled={filteredRoster.loading} onClick={filteredRoster.loadMore}
          title="Search the next candidates; column headers sort the matches loaded so far">
          {filteredRoster.loading ? 'Searching agents…' : 'Search more agents'}
        </button>}

        <div ref={footerRef} className="fleet-agents-footer" onPointerDown={stopEventPropagation} onTouchStart={stopEventPropagation} onTouchEnd={stopEventPropagation}>
          <span ref={fieldSelectorRef} className={'fleet-agents-spawn-btns' + (fieldOpen ? ' is-open' : '')} onPointerDown={stopEventPropagation}
            onBlur={e => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
              closeFieldSelector()
            }}
            onKeyDownCapture={e => {
              if (e.key !== 'Escape' || !fieldOpen) return
              e.preventDefault()
              e.stopPropagation()
              closeFieldSelector()
            }}>
            {filterOpen && <AgentPanelFilterPicker filter={panelFilter} field={filterField} query={filterQuery}
              options={filterOptions} currentProject={currentDoc} loading={filteredRoster.loading} error={filteredRoster.error}
              onField={field => { setFilterField(field); setFilterQuery(''); spawnInputRef.current?.focus() }}
              onChange={updatePanelFilter} onClose={closeFieldSelector} />}
            {spawnFocused && !filterOpen && (
              <div className="fleet-agents-mint-picker" onPointerDown={stopEventPropagation}>
                {mintLabels.length > 0 && (
                  <div className="fleet-agents-mint-options" aria-label="mint options">
                    {mintLabels.map(({ key, value, typed }, index) => (
                      <span key={key} className="fleet-agents-mint-option-wrap">
                        {index > 0 && <span className="fleet-agents-mint-option-sep" aria-hidden="true">·</span>}
                        <button
                          type="button"
                          className={'fleet-agents-mint-option' + (activeOptionKey === key ? ' is-active' : '') + (typed ? ' is-typed' : '')}
                          title={`Choose ${key}`}
                          onMouseDown={e => {
                            e.preventDefault()
                            chooseSpawnField(focusMintOption(spawnDoc, key, spawnDefaults))
                          }}
                        ><span className="fleet-agents-mint-option-key">{key}:</span> {value || '—'}</button>
                      </span>
                    ))}
                  </div>
                )}
                <div className="fleet-agents-mint-fields" aria-label="mint agent fields">
                  {SEG_LABELS.slice(0, Object.keys(mintOptions).length ? 4 : 3).map((label, index) => (
                    <button
                      key={label}
                      type="button"
                      className={'fleet-agents-mint-field' + (segPos === index + 1 ? ' is-active' : '')}
                      onMouseDown={(e) => { e.preventDefault(); chooseSpawnField(moveToMintField(spawnDoc, index + 1, spawnDefaults)) }}
                    >{label}</button>
                  ))}
                  {!needsCheckout && <button type="button" className="fleet-agents-mint-field" aria-disabled={spawnInvalid} title={spawnTooltip}
                    onMouseDown={e => e.preventDefault()} onClick={() => submitSpawn()}>Mint agent ↵</button>}
                </div>
                <div className="fleet-agents-mint-choices" aria-label={`${SEG_LABELS[segPos - 1] || 'field'} choices`}>
                  {segPos === 1 && (mintProjectsLoading || mintProjectsError) ? (
                    <span className="fleet-agents-mint-empty">{mintListError || 'Loading mint projects…'}</span>
                  ) : spawnModelInfo.loading && segPos === 3 && !spawnModels.length ? (
                    <span className="fleet-agents-mint-empty">asking daemon…</span>
                  ) : spawnModelInfo.error && segPos === 3 && !spawnModels.length ? (
                    <span className="fleet-agents-mint-empty">models unavailable</span>
                  ) : segCandidates.length || rawCandidates.length ? (segPos === 1 ? projectCandidateRows : rawCandidates.map(project => ({ project, depth: 0 }))).map(({ project: candidate, depth }) => (
                    <button
                      key={candidate}
                      type="button"
                      className={'fleet-agents-mint-choice' + (highlightedCandidate === candidate ? ' is-active' : '')}
                      aria-pressed={segPos === 1 ? selectedMintProject === candidate : undefined}
                      style={segPos === 1 ? { marginLeft: depth * 14, flexBasis: `calc(100% - ${depth * 14}px)` } : undefined}
                      disabled={!segCandidates.includes(candidate)}
                      onMouseEnter={() => setDropdownChoice(candidate)}
                      onMouseDown={(e) => { e.preventDefault(); acceptCandidate(candidate) }}
                    >{(() => {
                      if (segPos === 1 && missingProjects.has(candidate)) return <>{candidate}<span className="fleet-agents-mint-seat"> · clone</span></>
                      if (segPos !== 4) return candidate
                      const label = mintCandidateDisplayLabel(candidate, activeOptionPrefix, mintOptions)
                      return label.isUnfoldedValue
                        ? <span className="fleet-agents-mint-option-value">{label.text}</span>
                        : label.text
                    })()}{segPos === 4 && (activeOptionKey === 'seat' || candidate.startsWith('seat:')) && accountOwners(candidate.replace(/^seat:/, '')).length > 0 && (
                      <span className="fleet-agents-mint-seat"> · {accountOwners(candidate.replace(/^seat:/, '')).join(', ')}’s account</span>
                    )}{segPos === 3 && modelByAlias.get(candidate)?.aliasOf && (
                      <span className="fleet-agents-mint-seat" title={modelByAlias.get(candidate)?.id || undefined}> → {modelByAlias.get(candidate)!.aliasOf}</span>
                    )}{segPos === 4 && (activeOptionKey === 'seat' || candidate.startsWith('seat:')) && seatUsageSummary(accountUsage(candidate.replace(/^seat:/, ''))) && (
                      <span className="fleet-agents-mint-seat"> · {seatUsageSummary(accountUsage(candidate.replace(/^seat:/, '')))!.text}</span>
                    )}{segPos === 3 && seatLine(candidate) && (
                      <span className={'fleet-agents-mint-seat' + (seatLine(candidate)!.exhausted ? ' is-exhausted' : '')}
                        title={seatLine(candidate)!.detail}> · {seatLine(candidate)!.text}</span>
                    )}</button>
                  )) : (
                    <span className="fleet-agents-mint-empty">type to narrow</span>
                  )}
                </div>
                {selectedSeatVerdict && (
                  <div className="fleet-agents-mint-seat-warning" role="alert">
                    {/* The panel is short: the seat and its reset, with the full reading on hover. */}
                    {selectedSeatVerdict.refuse
                      ? <span title={selectedSeatVerdict.refuse.replace(' Pass force to mint anyway.', '')}>{seatIsDeclared ? `Seat ${chosenSeat}` : selectedModelKind === 'claude' && defaultClaudeAccount ? `Seat ${defaultClaudeAccount}` : `${selectedSpawnModel}'s seat`} is {selectedSeatVerdict.seat.text}. </span>
                      : selectedSeatVerdict.warn}
                    {selectedSeatVerdict.refuse && !needsCheckout && (
                      <button type="button" className="fleet-agents-mint-anyway"
                        onMouseDown={e => { e.preventDefault(); submitSpawn({ force: true }) }}>Mint anyway</button>
                    )}
                  </div>
                )}
                {needsCheckout && preview && !spawnInvalid ? (
                  <div className="fleet-agents-mint-checkout">
                    <div title={preview.revision}>Hosted <code>{preview.revision.slice(0, 12)}</code> · {new Date(preview.date).toLocaleString()}</div>
                    {preview.existing && <div>Only a matching checkout can be reused.</div>}
                    <div role="status">{checkoutWarnings(preview.others, machines)}</div>
                    <button type="button" className="fleet-agents-mint-choice is-active" onMouseDown={e => e.preventDefault()}
                      aria-disabled={cloning} onClick={() => submitSpawn({ clone: true, force: !!selectedSeatVerdict?.refuse })}>
                      {cloning ? 'Linking checkout…' : cloneLabel}{!cloning && selectedSeatVerdict?.refuse ? ' anyway' : ''}
                    </button>
                  </div>
                ) : null}
                {(saysWhy || hint) && (
                  <span id="fleet-agents-spawn-error" className={'fleet-agents-spawn-error' + (saysWhy ? '' : ' fleet-agents-spawn-notice')} role={saysWhy ? 'alert' : 'status'}>
                    {saysWhy ? spawnTooltip : hint}
                  </span>
                )}
              </div>
            )}
            <span className="fleet-agents-spawn-input-wrap">
              <input
                ref={spawnInputRef}
                className="fleet-agents-spawn-search"
                value={fieldMode === 'filter' ? filterQuery : spawnDoc}
                title={filterOpen ? 'Type to narrow filter values' : spawnFocused ? spawnTooltip : undefined}
                aria-label={!fieldOpen ? 'Filter agents' : fieldMode === 'filter' ? `Find ${filterField} filter values` : 'Mint agent'}
                aria-invalid={(spawnFocused && !filterOpen && saysWhy) || undefined}
                aria-describedby={spawnFocused && !filterOpen && (saysWhy || hint) ? 'fleet-agents-spawn-error' : undefined}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                name="tlda-fleet-agent-spawn-target"
                spellCheck={false}
                onFocus={() => setFieldOpen(true)}
                onSelect={e => {
                  const input = e.currentTarget
                  if (!spawnFocused || input.value !== spawnDoc) return
                  if (input.selectionStart !== start || input.selectionEnd !== end) {
                    setMint(mintSelection(spawnDoc, input.selectionStart!, input.selectionEnd!))
                    setDropdownChoice(undefined)
                  }
                }}
                onChange={e => fieldMode === 'filter' ? setFilterQuery(e.target.value)
                  : editMint(mintSelection(e.target.value, e.target.selectionStart!, e.target.selectionEnd!))}
                onKeyDown={(e) => {
                  e.stopPropagation()
                  if (filterOpen) {
                    if (e.key === 'Enter' && ['name', 'model', 'project'].includes(filterField)) {
                      e.preventDefault()
                      const pool = filterField === 'name' ? filterOptions.names : filterField === 'model' ? filterOptions.models : filterOptions.projects
                      const value = filterField === 'project' && !filterQuery ? panelFilter.project
                        : pool.find(value => value.toLowerCase() === filterQuery.toLowerCase()) || pool.find(value => value.toLowerCase().includes(filterQuery.toLowerCase()))
                      if (value !== undefined) {
                        updatePanelFilter(current => ({ ...current, [filterField]: value }))
                        closeFieldSelector()
                      }
                    }
                    return
                  }
                  if (!spawnFocused) return
                  if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    setDropdownDismissed(false)
                    setDropdownChoice(segCandidates[Math.min(dropdownIdx + 1, segCandidates.length - 1)])
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault()
                    setDropdownChoice(segCandidates[dropdownIdx - 1])
                  } else if (e.key === 'Tab') {
                    if (dropdownOpen) {
                      e.preventDefault()
                      acceptCandidate(dropdownChoice)
                    } else if (start < spawnDoc.length) {
                      e.preventDefault()
                      const rest = spawnDoc.slice(end)
                      const next = end + (rest.match(/^\S*\s*/)?.[0].length || 0)
                      const token = spawnDoc.slice(next).match(/^\S*/)?.[0] || ''
                      editMint(mintSelection(spawnDoc, next + token.indexOf(':') + 1, next + token.length))
                    } else {
                      // Staged: complete one token per Tab.
                      const seg = getStagedTabCompletion(spawnDoc, projectList, catName, defaultMintProject, spawnModels, defaultSpawnModel, mintOptions)
                      if (seg) { e.preventDefault(); editMint(mintSelection(spawnDoc + seg)); setDropdownDismissed(true) }
                    }
                  } else if (e.key === 'Enter') {
                    e.preventDefault()
                    if (dropdownOpen) {
                      acceptCandidate(dropdownChoice)
                    } else {
                      submitSpawn()
                    }
                  }
                }}
                // At rest the field shows the filter it applies, as ghost text.
                placeholder={!fieldOpen ? (filteredRoster.active ? filterSummary : 'filter agents') : filterOpen ? `find ${filterField}` : ''}
              />
              {/* The chat composer's own buttons, at the field's left, at rest too:
                  they switch the field's mode whether or not it is open. */}
              <PersistentCornerButtonSlider className="fleet-composer-gutter fleet-agents-field-actions" onSelect={openFieldSelector}>
                <button type="button" className="fleet-agents-field-button"
                  data-composer-rail-action="mint" data-composer-rail-label="Mint"
                  title="Mint" aria-label="Mint" aria-expanded={spawnFocused && !filterOpen}
                  onClick={e => { if (e.detail === 0) openFieldSelector('mint') }}><MintGlyph /></button>
                <button type="button" className="fleet-agents-field-button"
                  data-composer-rail-action="filter" data-composer-rail-label="Filter"
                  title="Filter agents" aria-label="Filter agents" aria-expanded={filterOpen}
                  onClick={e => { if (e.detail === 0) openFieldSelector('filter') }}><AgentFilterGlyph /></button>
              </PersistentCornerButtonSlider>
              {/* The footer is the field: the awake count sits inside it,
                  on the right, and gives way when the field is clicked into. When a filter
                  is active, a 1-click × sits beside it so clearing never requires opening the picker. */}
              {!fieldOpen && (
                <span className="fleet-agents-awake-count">
                  {filteredRoster.active && (
                    <button
                      type="button"
                      className="fleet-agents-clear-filter-btn"
                      aria-label="Clear agent filter"
                      title={`Clear filter (${filterSummary})`}
                      onMouseDown={e => e.preventDefault()}
                      onClick={e => { e.stopPropagation(); updatePanelFilter({ ...EMPTY_AGENT_PANEL_FILTER }) }}
                    >×</button>
                  )}
                  <span
                    className="fleet-agents-label-chip fleet-agents-awake-pill"
                    title="Drag onto a chat to address or filter awake agents"
                    onMouseDown={e => e.preventDefault()}
                    onPointerDown={(e) => {
                      e.stopPropagation()
                      startDrag(e, 'label', 'awake', 'awake', fleetAgentLabelColor('awake'))
                    }}
                  >{awakeLabel}</span>
                </span>
              )}
              {spawnFocused && !filterOpen && start === spawnDoc.length && <span className="fleet-agents-spawn-ghost"><span style={{ visibility: 'hidden' }}>{spawnDoc}</span>{getGhostCompletion(spawnDoc, projectList, catName, defaultMintProject, spawnModels, defaultSpawnModel, mintOptions)}</span>}
            </span>
          </span>
          {/* The filter itself is the field's ghost text; only a failure to apply it needs a line. */}
          {filteredRoster.error && <div className="fleet-agents-applied-filter" role="alert" title={filterSummary}>
            <span>{filterSummary} · {filteredRoster.error}</span>
          </div>}
        </div>
        </div>
      </div>
      <FleetAgentHoverHost />
    </HTMLContainer>
  )
}

const FleetAgentsComponent = memo(function FleetAgentsComponent({ shape }: { shape: any }) {
  const { w, h } = shape.props as { w: number; h: number }
  const isInViewport = useIsInViewport(shape.id)
  if (!isInViewport) {
    return <HTMLContainer id={shape.id}><div style={{ width: w, height: h }} /></HTMLContainer>
  }
  return <FleetAgentsInner shape={shape} />
}, (prev, next) => prev.shape.props === next.shape.props)

// Ghost row shown while a spawn is in flight. Matches the directory row column layout
// but is visually dimmed and shows a small spinning indicator instead of a name.
// In error state, hovering reveals dismiss (×) and retry controls.
/**
 * Keeps a tap on a button from the canvas, which cancels the touch and with it
 * the click. Elsewhere in the list touches still drag and scroll.
 */
function keepButtonTap(e: React.TouchEvent) {
  if ((e.target as Element).closest?.('button')) stopEventPropagation(e)
}

/**
 * A press on the button leaves the keyboard where it was. Cancelled on the
 * pointer instead, WebKit makes no click of a finger's tap.
 */
const pressKeepsFocus = {
  onPointerDown: (e: React.PointerEvent) => stopEventPropagation(e),
  onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
}

function OptimisticAgentRow({
  opt,
  spawnModels,
  onDismiss,
  onRetry,
  onStartDrag,
}: {
  opt: OptimisticAgent
  spawnModels: readonly SpawnModelCatalogEntry[]
  onDismiss: () => void
  onRetry: () => void
  onStartDrag: (e: React.PointerEvent, pillType: 'agent' | 'label' | 'team', value: string, displayName: string, color: string) => void
}) {
  const isError = opt.status === 'error'
  const unconfirmed = opt.status === 'unconfirmed'
  const detail = opt.status === 'spawning' ? opt.errorMessage || opt.progressMessage
    : isError ? `Didn't start: ${opt.errorMessage || 'no reason was given'}`
    : unconfirmed ? opt.errorMessage || NO_ANSWER_YET : undefined
  const nameText = opt.assignedName || opt.name || '…'
  // Only the server-reserved identity is a real chat target.
  const canDrag = !isError && !!opt.agentId
  const dragColor = getFleetAgentNickColor(opt.name || opt.optimisticId)
  const modelStr = formatFleetAgentModel(opt.model, { spawnModels })
  const [hovered, setHovered] = useState(false)
  const showActions = (isError || unconfirmed || opt.status === 'completed') && hovered
  return (
    <div
      className={`fleet-agents-row fleet-agents-row--optimistic${isError ? ' fleet-agents-row--spawn-error' : ''}`}
      onPointerEnter={() => setHovered(true)}
      // A finger leaves as it lifts, so what its tap showed stays.
      onPointerLeave={(e) => { if (e.pointerType === 'mouse') setHovered(false) }}
    >
      <div
        className="fleet-agents-row-main"
        style={{ opacity: isError || unconfirmed ? 1 : 0.45, cursor: 'default' }}
        onPointerDown={(e) => stopEventPropagation(e)}
      >
        <span className="fleet-agents-unread-dot" />
        {/* dismiss button replaces kill-btn slot in error+hover state */}
        <button
          className={`fleet-agents-kill-btn fleet-agents-opt-dismiss${showActions ? ' is-visible' : ''}`}
          style={{ visibility: showActions ? 'visible' : 'hidden' }}
          {...pressKeepsFocus}
          onClick={(e) => { e.stopPropagation(); onDismiss() }}
          aria-label="Dismiss"
        >×</button>
        <span
          className="fleet-agents-col-name"
          style={{ display: 'flex', alignItems: 'center', gap: 3, ...(canDrag ? { cursor: 'grab', touchAction: 'none' } : null) }}
          onPointerDown={canDrag ? (e) => { e.stopPropagation(); onStartDrag(e, 'agent', opt.agentId!, nameText, dragColor) } : undefined}
        >
          {opt.status === 'spawning' && <span className="fleet-agents-spawn-spinner" aria-hidden="true" />}
          {isError && <span className="fleet-agents-opt-error-icon" aria-hidden="true">✗</span>}
          <span style={{ opacity: 0.75 }}>{nameText}</span>
        </span>
        <span className="fleet-agents-col-model" title={opt.model && opt.model !== modelStr ? `model: ${opt.model}` : undefined}>{modelStr}</span>
        <span className="fleet-directory-scroll-cell fleet-directory-scroll-blank" aria-hidden="true" />
        <span className="fleet-agents-col-seen">now</span>
        <span className="fleet-agents-col-task" style={{ opacity: 0.6 }}>
          {opt.status === 'spawning' && !detail && `minting ${modelStr}`}
        </span>
        <span className="fleet-agents-col-labels">
          {showActions && isError && (
            <button
              className="fleet-agents-opt-retry"
              {...pressKeepsFocus}
              onClick={(e) => { e.stopPropagation(); onRetry() }}
            >Retry</button>
          )}
        </span>
      </div>
      {detail && (
        <div className="fleet-agents-row-detail" role={isError ? 'alert' : 'status'} style={{ overflowWrap: 'anywhere' }}>
          {detail}
        </div>
      )}
    </div>
  )
}
