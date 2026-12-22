import { useState, useEffect, useRef, useCallback, useContext, type ReactNode } from 'react'
import { PanelContext } from '../PanelContext'
import { useEditor, type TLShapeId } from 'tldraw'
import type { SvgDocument } from '../svgDocumentLoader'
import { DocumentCanvasControls } from '../DocumentCanvasControls'
import { VersionWheel } from '../VersionWheel'
import { DocumentEdgeButton } from '../overlays/DocumentEdgeButton'
import { AgentAttentionOverlay } from '../overlays/AgentAttentionOverlay'
import { FleetToolGhost } from '../overlays/FleetToolGhost'
import { FleetNudgeGuides } from '../overlays/FleetNudgeGuides'
import { FleetHUD } from '../overlays/FleetHUD'
import { FleetMaximizedPanel } from '../overlays/FleetMaximizedPanel'
import { FleetIconPill } from '../pills/FleetIconPill'
import { describeBuildCurrency, shortRevision, wheelSaveEntryText, wheelBuiltRows, wheelActiveRow, wheelHoldsSaveEntry, wheelRowTimes } from '../pills/build-currency.mjs'
import { useProjectRecord } from '../pills/project-record'
import { timeShort } from '../../shared/time-short.mjs'
import type { DocumentControlState } from '../documentControls'
import { registerSourceEditorLauncher } from '../sourceEditorJump'
import { setPendingSourceEditorPlacement } from '../tools/FleetSourceEditorTool'
import { isFleetHudHidden, writeFleetHudExpanded } from '../wm/fleet-hud-state'
import { dispatchFleetHudToggle } from '../wm/editor-host-bridge'
import { mergeWheelPage, mergeWheelRows } from './versionWheelHistory.mjs'

/**
 * VersionStamp — shows a small stack of recent build timestamps with
 * perspective-style opacity. The current (latest) version is most visible;
 * older versions fade out.
 * Updates after each build.
 */
const MAX_VISIBLE_VERSIONS = 5

type WheelRow = { key: string; hash: string; timestamp: number; acceptSeq?: number | null }
type HistorySource = 'built-saves' | 'shadow'
type WheelHistory = { source: HistorySource; rows: WheelRow[]; nextBefore: string | null }

function useWheelHistory(project: string, source: HistorySource, hash: string | undefined, enabled: boolean) {
  const [history, setHistory] = useState<WheelHistory | null>(null)
  const request = useRef<AbortController | null>(null)
  const load = useCallback(async (before: string | null) => {
    if (!enabled || request.current) return
    const controller = new AbortController()
    request.current = controller
    const path = `/api/projects/${encodeURIComponent(project)}/history/${source}`
    try {
      const response = await fetch(before === null ? path : `${path}?before=${encodeURIComponent(before)}`, {
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      if (controller.signal.aborted) return
      const rows = source === 'built-saves'
        ? wheelBuiltRows(data.builtSaves) ?? []
        : (data.versions || []).map((v: { hash: string; timestamp: number }) => ({ ...v, key: v.hash }))
      const nextBefore = typeof data.nextBefore === 'string' ? data.nextBefore : null
      setHistory(previous => mergeWheelPage(previous, { source, rows, nextBefore }, before))
    } catch (error) {
      if (!controller.signal.aborted) console.warn(`[viewer] ${source} history for ${project} could not load`, error)
    } finally {
      if (request.current === controller) request.current = null
    }
  }, [enabled, project, source])

  useEffect(() => {
    if (hash) void load(null)
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [hash, load])

  const page = history?.source === source ? history : null
  const loadMore = useCallback(() => {
    if (!page || page.nextBefore !== null) void load(page?.nextBefore ?? null)
  }, [load, page])
  return { rows: page?.rows ?? [], loadMore }
}

function VersionStamp({ document }: { document: SvgDocument }) {
  const projectName = document.name
  const editor = useEditor()
  const [sentinel, setSentinel] = useState<{ commitHash: string; buildReadyAt: number; sourceRevision: string | null; acceptSeq: number | null } | null>(null)
  const selected = useContext(PanelContext)?.shadowActiveVersion
  // Saved side: the project record, re-read so a save with no following
  // build shows up here within seconds rather than at the next reload.
  const record = useProjectRecord(projectName)
  const saved = record && {
    sourceRevision: record.sourceRevision ?? null,
    acceptSeq: typeof record.acceptSeq === 'number' ? record.acceptSeq : null,
    buildStatus: record.buildStatus ?? null,
    buildQueued: record.buildQueued === true,
    lastBuild: record.lastBuild ?? null,
    acceptedAt: typeof record.acceptedAt === 'string' ? record.acceptedAt : null,
  }
  // Watch the Yjs sentinel — updates exactly when the shadow git commit completes.
  // Yjs is convergent: reconnecting always delivers the latest state.
  useEffect(() => {
    if (!editor) return
    const read = () => {
      const s = editor.store.get('shape:doc-version--sentinel' as TLShapeId)
      const p = (s as any)?.props
      if (!p?.commitHash || p.commitHash === 'unknown') return null
      return {
        commitHash: p.commitHash as string,
        buildReadyAt: (p.buildReadyAt || p.timestamp || 0) as number,
        sourceRevision: typeof p.sourceRevision === 'string' ? p.sourceRevision : null,
        acceptSeq: typeof p.acceptSeq === 'number' ? p.acceptSeq : null,
      }
    }
    const v = read()
    if (v) {
      setSentinel(v)
    }
    return editor.store.listen(() => {
      const v = read()
      if (v) setSentinel(v)
    }, { source: 'remote', scope: 'all' })
  }, [editor])

  // One row per save whose build finished, named by when that save was
  // accepted, when the server says which saves those are; otherwise the
  // recorded versions, as before.
  const builtRows = wheelBuiltRows(record?.builtSaves)
  const { rows: history, loadMore } = useWheelHistory(
    projectName, builtRows ? 'built-saves' : 'shadow', sentinel?.commitHash,
    !builtRows || builtRows.length >= MAX_VISIBLE_VERSIONS,
  )
  const oldestRecentSave = builtRows?.at(-1)?.acceptSeq
  const display: WheelRow[] = builtRows
    ? mergeWheelRows(builtRows, history.filter(row =>
      oldestRecentSave == null || row.acceptSeq == null || row.acceptSeq < oldestRecentSave))
    : (history.length > 0
      ? history.map((v, i) => ({ ...v, timestamp: i === 0 && sentinel ? sentinel.buildReadyAt || v.timestamp : v.timestamp }))
      : sentinel ? [{ key: sentinel.commitHash, hash: sentinel.commitHash, timestamp: sentinel.buildReadyAt }] : [])

  const activeIdx = wheelActiveRow(display, selected)
  const handleClick = useCallback((idx: number) => {
    const v = display[idx]
    if (!v) return
    const { __shadowScrubVersion: scrub } = window as Window & {
      __shadowScrubVersion?: (version: { hash: string; timestamp: number } | null) => void
    }
    scrub?.(idx === 0 ? null : { hash: v.hash, timestamp: v.timestamp })
  }, [display])

  const verdict = describeBuildCurrency({
    renderedRevision: sentinel?.sourceRevision ?? null,
    renderedSeq: sentinel?.acceptSeq ?? null,
    savedRevision: saved?.sourceRevision ?? null,
    savedSeq: saved?.acceptSeq ?? null,
    status: saved?.buildStatus ?? null,
    queued: saved?.buildQueued === true,
    lastBuild: saved?.lastBuild ?? null,
  })
  // The wheel gains one entry, red-little in the same styling, when the
  // latest save is not what the wheel shows: the save has no build (or its
  // build failed). Normal building transients stay grey — no red flash on
  // every edit.
  const savedHash = shortRevision(saved?.sourceRevision) ?? (Number.isInteger(saved?.acceptSeq) ? `·${saved?.acceptSeq}` : null)
  // A finished build whose row has not arrived yet keeps its entry, named as
  // still building, until the re-read record lists it.
  const holding = wheelHoldsSaveEntry({ state: verdict.state, savedRevision: saved?.sourceRevision, builtRows })
  const showUnbuilt = (verdict.loud || verdict.state === 'stale-building' || verdict.state === 'stale-queued' || holding) && savedHash
  // Every listed row's time, top first; rows that share a minute show seconds.
  // Without a build the wheel lists only the top row.
  const savedAt = showUnbuilt && saved?.acceptedAt ? Date.parse(saved.acceptedAt) : NaN
  const listed = (Number.isFinite(savedAt) ? [savedAt] : []).concat(sentinel ? display.map(v => v.timestamp) : [])
  const rowTimes = wheelRowTimes(listed, (ts, options) => timeShort(ts, undefined, options))
  const displayTimes = Number.isFinite(savedAt) ? rowTimes.slice(1) : rowTimes
  const unbuiltEntry = showUnbuilt
    ? {
        text: wheelSaveEntryText({ state: holding ? 'stale-building' : verdict.state, savedHash, savedTime: Number.isFinite(savedAt) ? rowTimes[0] : null }),
        title: verdict.label,
        red: verdict.loud,
      }
    : null

  return <VersionWheel active={activeIdx} save={unbuiltEntry} onPick={handleClick} onNearEnd={loadMore}
    entries={sentinel ? display.map((v, i) => ({ ...v, text: displayTimes[i] })) : []} />
}

function AgentAttentionCanvas() {
  const editor = useEditor()
  return <AgentAttentionOverlay editor={editor} />
}

function SourceEditorLauncher({ projectName }: { projectName: string }) {
  const editor = useEditor()
  useEffect(() => {
    if (!projectName) return
    return registerSourceEditorLauncher(projectName, target => {
      if (isFleetHudHidden()) {
        writeFleetHudExpanded(true)
        dispatchFleetHudToggle({ expanded: true })
      }
      setPendingSourceEditorPlacement(target)
      editor.setCurrentTool('fleet-source-editor')
    })
  }, [editor, projectName])
  return null
}

export function WorkspaceDocumentControls({ document, panel }: { document: SvgDocument; panel: ReactNode }) {
  return <>
    <DocumentCanvasControls document={document} panel={panel}
      attention={<AgentAttentionCanvas />}
      version={<VersionStamp key={document.name} document={document} />}
      fleetGuides={<><SourceEditorLauncher projectName={document.name} /><FleetToolGhost /><FleetNudgeGuides /></>}
    />
    <DocumentEdgeButton document={document} />
  </>
}

export function WorkspaceDocumentPills({ editor }: DocumentControlState) {
  return editor && <FleetIconPill mainEditor={editor} />
}

export function WorkspaceDocumentOverlays({ editor }: DocumentControlState) {
  return editor && <><FleetHUD mainEditor={editor} /><FleetMaximizedPanel editor={editor} /></>
}
