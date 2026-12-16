import { useEffect, useRef, useState } from 'react'
import { useEditor, useValue, type TLShapeId } from 'tldraw'
import { appendToken } from '../authToken'
import { fleetEphemeral } from '../fleet/fleet-data.mjs'
import { verifyHistoryPage } from '../historyPageProof'
import type { SvgDocument } from '../loaders/types'
import { subscribeSvgText } from '../stores/svgTextStore'
import { canvasToPdf } from '../synctexAnchor'

type Match = { commit: string; account: string; actor: string | null; date: string; overleaf: boolean }
type Passage = {
  type: string; startLine: number; endLine: number; unavailable?: string
  preserved: Match[]; checkout: Match[]
}
type History = {
  target: string; file: string; sourceRevision: string; pageHash: string; passages: Passage[]
  section?: { title: string; label: string; startLine: number; endLine: number; sha256: string; locked: boolean }
  sectionUnavailable?: string
  address: Record<string, string>
  check: () => void
  review: { unverifiedMarks: { status: string; stale: boolean; reportedBy: string | null }[] }
}

function evidence(match: Match) {
  const who = match.actor ? `Revision actor ${match.actor}`
    : `${match.overleaf ? 'Overleaf' : 'Git'} account ${match.account}`
  return `${who} · ${match.date.slice(0, 10)} · ${match.commit.slice(0, 8)}`
}

function PassageDetail({ passage: p }: { passage: Passage }) {
  const earliest = [...(p.preserved ?? []), ...(p.checkout ?? [])].sort((a, b) => Date.parse(a.date) - Date.parse(b.date))[0]
  const latest = p.checkout?.[0]
  return <div style={{ marginBlock: 6 }}>
    <strong style={{ textTransform: 'capitalize' }}>{p.type}</strong> · lines {p.startLine}–{p.endLine}
    {earliest ? <div>Earliest exact match · {evidence(earliest)}</div>
      : <div>{p.unavailable || 'No exact history match'}</div>}
    {latest && latest !== earliest && <div>On this branch · {evidence(latest)}</div>}
  </div>
}

// Read without a stroke. Leave the drawing tools and the shared ribbon
// record alone. A tap keeps the detail open until the next interaction.
export function RibbonHistory({ paper, lane, hitWidth }: {
  paper: SvgDocument; lane: { left: number; top: number; width: number; height: number }; hitWidth: number
}) {
  const editor = useEditor()
  const [at, setAt] = useState<number | null>(null)
  const [detail, setDetail] = useState<History | string | null>(null)
  const [pinned, setPinned] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const panel = useRef<HTMLDivElement>(null)
  const press = useRef<{ x: number; y: number } | null>(null)
  const build = useValue('ribbon-publication', () =>
    editor.getShape('shape:doc-version--sentinel' as TLShapeId)?.props as
      { sourceRevision?: string; commitHash?: string; acceptSeq?: number; buildReadyAt?: number } | undefined, [editor])
  const { sourceRevision, commitHash, acceptSeq, buildReadyAt } = build ?? {}
  const left = lane.left + lane.width
  useEffect(() => {
    setAt(null)
    setPinned(false)
  }, [paper, left, lane.top, lane.height, sourceRevision, commitHash, acceptSeq, buildReadyAt])

  useEffect(() => {
    setDetail(null)
    setFailure('')
    if (at === null) return
    const close = () => { setAt(null); setPinned(false) }
    const outside = (e: PointerEvent) => { if (!panel.current?.contains(e.target as Node)) close() }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', key)
    const abort = new AbortController()
    let unsubscribe: (() => void) | undefined
    const timer = window.setTimeout(async () => {
      try {
        if (!sourceRevision || !commitHash || !acceptSeq || !buildReadyAt) throw new Error('No displayed build identity')
        const point = editor.screenToPage({ x: left, y: at })
        const index = paper.pages.findIndex(page => page.bounds.minY <= point.y && point.y < page.bounds.maxY)
        const page = paper.pages[index]
        const bounds = page && editor.getShapePageBounds(page.shapeId)
        if (!page?.targetName || !page.pageInTarget || !bounds) return
        const pdf = canvasToPdf(point.x, point.y, [{ ...page, bounds: {
          x: bounds.x, y: bounds.y, width: bounds.w, height: bounds.h,
        } }])
        if (!pdf) return
        unsubscribe = subscribeSvgText(page.shapeId, close)
        const params = new URLSearchParams({
          target: page.targetName, page: String(page.pageInTarget), y: String(pdf.y),
          sourceRevision, commitHash, acceptSeq: String(acceptSeq), buildReadyAt: String(buildReadyAt),
        })
        const url = `/api/projects/${encodeURIComponent(paper.name)}/history/passage?${params}`
        setDetail('Looking up passage history…')
        const response = await fetch(appendToken(url), { signal: abort.signal })
        const data = await response.json()
        if (!response.ok) throw new Error(data.error || `Passage history returned HTTP ${response.status}`)
        const shown = await verifyHistoryPage(editor, {
          pane: 'current', page: index + 1, sha256: data.pageHash,
        }, paper.pages, commitHash)
        shown.check()
        if (!abort.signal.aborted) setDetail({ ...data, address: Object.fromEntries(params), check: shown.check })
      } catch (err) {
        if (!abort.signal.aborted) setDetail(err instanceof Error ? err.message : String(err))
      }
    }, 250)
    return () => {
      abort.abort()
      window.clearTimeout(timer)
      unsubscribe?.()
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', key)
    }
  }, [at, paper, editor, left, sourceRevision, commitHash, acceptSeq, buildReadyAt])

  async function changeLock(view: History) {
    if (!view.section || saving) return
    const { label, sha256, locked } = view.section
    setSaving(true)
    setFailure('')
    try {
      view.check()
      const result = await fleetEphemeral('ribbon-section-lock', {
        project: paper.name, address: view.address, pageHash: view.pageHash, label, sha256, locked: !locked,
      })
      if (!result?.section || result.section.label !== label || result.section.locked !== !locked) {
        throw new Error(`Could not confirm the lock for ${label}`)
      }
      setDetail(current => current === view ? { ...view, section: result.section } : current)
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  return <>
    <div className="ribbon-history-hit" style={{
      position: 'fixed', left: left - hitWidth, top: lane.top, width: hitWidth, height: lane.height,
      pointerEvents: 'auto', zIndex: 0, cursor: 'help',
    }}
      onPointerMove={e => { if (!pinned && e.pointerType !== 'touch' && !e.buttons) setAt(e.clientY) }}
      onPointerLeave={e => { if (!pinned && e.pointerType !== 'touch') setAt(null) }}
      onPointerDown={e => {
        e.stopPropagation()
        press.current = { x: e.clientX, y: e.clientY }
      }}
      onPointerCancel={() => { press.current = null }}
      onClick={e => {
        e.stopPropagation()
        const start = press.current
        press.current = null
        if (start && Math.hypot(start.x - e.clientX, start.y - e.clientY) < 5) {
          setAt(e.clientY)
          setPinned(true)
        }
      }}
    />
    {at !== null && detail && <div ref={panel} role={pinned ? 'dialog' : 'tooltip'} aria-label="Passage history"
      onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()} className="ribbon-history" style={{
      position: 'fixed', left: `clamp(8px, ${left + 8}px, 100dvw - 368px)`, top: 8,
      transform: `translateY(clamp(0px, ${at - 8}px - 50%, 100dvh - 16px - 100%))`,
      boxSizing: 'border-box', width: 'min(360px, 100dvw - 16px)', maxHeight: 'calc(100dvh - 16px)',
      overflow: 'auto', pointerEvents: pinned ? 'auto' : 'none', zIndex: 100,
      background: 'var(--surface, white)', color: 'var(--text, #20242a)', borderRadius: 6, padding: 10,
      font: '12px/1.45 var(--tl-font-ui)', boxShadow: '0 2px 14px #0003', overflowWrap: 'anywhere',
    }}>
      {typeof detail === 'string' ? detail : <>
        <strong>{detail.target}</strong> · {detail.sourceRevision.slice(0, 8)}
        <div>{detail.file}</div>
        {detail.section ? <div style={{ marginBlock: 6 }}>
          <strong>{detail.section.title}</strong> · lines {detail.section.startLine}–{detail.section.endLine}
          <div>{detail.section.locked ? 'Locked for agents' : 'Open to agent edits'}</div>
          {pinned ? <button type="button" disabled={saving} onClick={() => changeLock(detail)}>
            {detail.section.locked ? 'Unlock section' : 'Lock section'}
          </button> : <div>Click the ribbon for section controls.</div>}
          {failure && <div role="alert">{failure}</div>}
        </div> : <div>{detail.sectionUnavailable}</div>}
        {detail.passages.map(p => <PassageDetail key={p.startLine} passage={p} />)}
        <div>Personal review unknown</div>
        {detail.review.unverifiedMarks.map((s, i) => <div key={i}>
          Unverified mark · {s.status}{s.reportedBy && ` · ${s.reportedBy}`}{s.stale && ' · stale'}
        </div>)}
      </>}
    </div>}
  </>
}
