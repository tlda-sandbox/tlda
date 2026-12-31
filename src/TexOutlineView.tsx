import { createRef, Fragment, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { diffTokens } from '../shared/word-diff.mjs'
import { defaultOutlineDepth, formatTexOutlineFile } from '../shared/tex-outline-file.mjs'
import type { TexOutlinePreview } from '../shared/tex-outline.mjs'
import {
  getColumnEditorSyncVersion,
  navigateEditorFromColumn,
  resolveOutlineSourceLineForCursor,
  settledCursorForColumnFile,
  subscribeColumnEditorSync,
} from './columns/columnEditorSync'
import { FALLBACK_TIP_MACROS } from './deckOutlineRichText'
import { useProjectPreambleMacros } from './fleet/useProjectPreambleMacros'
import { getActiveMacros } from './katexMacros'
import { projectFromOutlineEndpoint, type KatexMacroMap } from './texOutlineMath'
import { TexOutlineEdit, type TexOutlineSnapshot } from './TexOutlineEdit'
import './TexOutlineView.css'

const depths = ['Headings', 'Named blocks', 'Paragraphs', 'Sentences', 'Clauses']
type Lock = TexOutlineSnapshot['meta']['lock']
type Report = Omit<TexOutlinePreview, 'nextSource'>

function setLineLocks(body: string, lock: Lock) {
  return body.replace(/^( *[-#]+ .* \{#[\w:-]+(?: \.lead)?)(?: \.locked)?\}$/gm,
    (_, row) => row + (lock === 'moves' ? ' .locked}' : '}'))
}

function WordDiff({ before, after }: { before: string; after: string }) {
  const a = before.match(/\S+|\s+/g) ?? []
  const b = after.match(/\S+|\s+/g) ?? []
  const { matches } = diffTokens(a, b)
  let left = 0, right = 0
  return [...matches, [a.length, b.length]].map(([i, j]) => {
    const deleted = a.slice(left, i).join(''), added = b.slice(right, j).join('')
    left = i + 1
    right = j + 1
    return <Fragment key={i}>{deleted && <del>{deleted}</del>}{added && <ins>{added}</ins>}{a[i]}</Fragment>
  })
}

function Changes({ report, snapshot }: { report: Report; snapshot: TexOutlineSnapshot }) {
  const { moved, deleted, inserted } = report.structural
  const locked = new Set(report.lockViolations.map(c => c.id))
  const groups: Array<[string, Report['textEdits']]> = [
    ['Text changes', report.textEdits.filter(c => !locked.has(c.id))],
    ['Locked text changed', report.lockViolations],
  ]
  const label = (id: string) => {
    const span = snapshot.spans[id]
    return span ? snapshot.source.slice(span[0], Math.min(span[0] + 120, span[1])).split('\n')[0] : id
  }
  return <section aria-label="Outline preview" className="tex-outline-changes">
    {moved.length + deleted.length + inserted.length > 0 && <><strong>Structural changes</strong><ul>
      {moved.map(m => <li key={m.id}>Move {label(m.id)} → {label(m.parent)}</li>)}
      {deleted.map(id => <li key={id}>Delete {label(id)}</li>)}
      {inserted.map(r => <li key={r.line}>Insert {r.text}</li>)}
    </ul></>}
    {groups.map(([title, changes]) => {
      return changes.length > 0 && <div key={title}><strong>{title}</strong><ul>{changes.map(c =>
        <li key={c.id}><WordDiff before={c.before} after={c.after} /></li>)}</ul></div>
    })}
    {report.errors.map(message => <div key={message} role="alert">{message}</div>)}
    {report.ok && !moved.length && !deleted.length && !inserted.length && !report.textEdits.length && 'No source changes.'}
  </section>
}

interface OutlineTarget { endpoint: string; file: string; editedBy: string; section?: string; depth?: number }

type Box = { left: number; top: number; width: number; height: number }
let rememberedBox: Box | null = null

function fit(box: Box): Box {
  const width = Math.min(box.width, window.innerWidth - 16)
  const height = Math.min(box.height, window.innerHeight - 16)
  return {
    width, height,
    left: Math.max(8, Math.min(box.left, window.innerWidth - width - 8)),
    top: Math.max(8, Math.min(box.top, window.innerHeight - height - 8)),
  }
}

function initialBox(): Box {
  if (rememberedBox) return fit(rememberedBox)
  const vw = window.innerWidth
  const vh = window.innerHeight
  const phone = vw < 640
  const width = phone ? vw - 16 : Math.round(Math.min(560, Math.max(358, vw * .39)))
  // Default toward the right side beside the paper rather than covering left-margin chat.
  const left = phone ? 8 : Math.round(Math.max(56, vw - width - 28))
  return fit({
    left, top: 52, width,
    height: Math.max(220, Math.round(Math.min(vh - 136, vh * (phone ? .56 : .75)))),
  })
}

// Source panels can remount when a build replaces the rendered document.
// An opened draft lives until its own Close action, including across a build.
let showOutline: ((next: OutlineTarget) => void) | undefined
export function openTexOutline(target: OutlineTarget) {
  if (showOutline) return showOutline(target)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const replace = createRef<(next: OutlineTarget) => void>()
  const close = () => { showOutline = undefined; root.unmount(); host.remove() }
  showOutline = next => {
    if (replace.current) replace.current(next)
    else root.render(<TexOutlineView initial={next} ref={replace} onClose={close} />)
  }
  showOutline(target)
}

function TexOutlineView({ initial, ref, onClose }: {
  initial: OutlineTarget; ref: React.Ref<(next: OutlineTarget) => void>; onClose: () => void
}) {
  const panel = useRef<HTMLElement>(null)
  const [box, setBox] = useState(initialBox)
  const drag = useRef<{ id: number; x: number; y: number; box: Box; resize: boolean } | null>(null)
  function startDrag(e: React.PointerEvent<HTMLElement>, resize: boolean) {
    if (e.button !== 0 || !e.isPrimary || (e.target as Element).closest('button, label')) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    panel.current?.focus({ preventScroll: true })
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, box, resize }
  }
  function move(e: React.PointerEvent) {
    const start = drag.current
    if (!start || e.pointerId !== start.id) return
    const { box: b } = start
    const dx = e.clientX - start.x, dy = e.clientY - start.y
    const next = start.resize ? {
      ...b,
      width: Math.min(window.innerWidth - b.left - 8, Math.max(300, b.width + dx)),
      height: Math.min(window.innerHeight - b.top - 8, Math.max(220, b.height + dy)),
    } : fit({ ...b, left: b.left + dx, top: b.top + dy })
    rememberedBox = next
    setBox(next)
  }
  useEffect(() => {
    const resize = () => setBox(prev => {
      const next = fit(prev)
      if (rememberedBox) rememberedBox = next
      return next
    })
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const [target, setTarget] = useState(initial)
  const { endpoint, file, editedBy, section: scope = '', depth = defaultOutlineDepth(file, scope) } = target
  const revision = useRef<string | null>(null)
  const [snapshot, setSnapshot] = useState<TexOutlineSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  // Editable `.tex` outlines open read-first (clean prose + KaTeX math); the
  // header's quiet Edit button opts into raw source/anchor editing.
  const [editing, setEditing] = useState(false)
  const [lock, setLock] = useState<Lock>('moves')
  const [draft, setDraft] = useState('')
  const [preview, setPreview] = useState<{ draft: string; report: Report } | null>(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [stale, setStale] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [pendingDiscard, setPendingDiscard] = useState<(() => void) | null>(null)
  const [canJump, setCanJump] = useState(false)
  const [activeSourceLine, setActiveSourceLine] = useState<number | null>(null)
  const jumpModuleRef = useRef<typeof import('./shapes/FleetSourceEditorShape') | null>(null)
  const suppressActiveUntilRef = useRef(0)
  const syncCameraRef = useRef<(() => void) | null>(null)
  const clearActiveTimerRef = useRef<(() => void) | null>(null)
  function focusReader() {
    if (!document.activeElement?.closest('.fleet-source-editor .cm-editor')) panel.current?.focus({ preventScroll: true })
  }
  useLayoutEffect(focusReader, [])
  useLayoutEffect(() => {
    const abort = new AbortController()
    // Keep the previous snapshot visible in place while fetching the next
    // scope or depth so the editor never flashes to a loading placeholder.
    setLoading(true); setPreview(null); setNotice(''); setStale(''); setSubmitted(false); setLoadError(''); setPendingDiscard(null)
    const query = new URLSearchParams({ file, depth: String(depth), editor: '1' })
    if (revision.current) query.set('revision', revision.current)
    if (scope) query.set('section', scope)
    void (async () => {
      try {
        const res = await fetch(endpoint + '?' + query, { signal: abort.signal })
        const data = await res.json()
        if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status)
        if (!abort.signal.aborted) {
          revision.current = data.meta.expectedRevision
          setSnapshot(data); setDraft(data.body); setLock(data.meta.lock); setLoading(false)
        }
      } catch (e) {
        if (!abort.signal.aborted) {
          setLoadError(String(e instanceof Error ? e.message : e))
          setLoading(false)
        }
      }
    })()
    return () => abort.abort()
  }, [target, endpoint, file, scope, depth])

  const readOnly = snapshot?.readOnly === true
  const canEdit = Boolean(snapshot && !readOnly)
  const reading = readOnly || !editing
  const dirty = Boolean(snapshot && !readOnly && editing && !submitted && draft !== snapshot.body)
  const project = snapshot?.meta.project || projectFromOutlineEndpoint(endpoint)
  const path = snapshot?.meta.file ?? file
  const projectMacros = useProjectPreambleMacros(project)
  const macros = useMemo<KatexMacroMap>(
    () => ({ ...FALLBACK_TIP_MACROS, ...getActiveMacros(), ...projectMacros }),
    [projectMacros],
  )
  useEffect(() => {
    if (!path) {
      setCanJump(false)
      setActiveSourceLine(null)
      return
    }
    let cancelled = false
    let disposeStore: (() => void) | undefined
    let activeTimer: number | undefined
    let waitTimer: number | undefined
    const startedAt = Date.now()
    let lastCameraKey = ''
    let attached = false

    type OutlineCanvasEditor = {
      getCurrentPageShapes?: () => Array<{ id: string; type?: string; props?: { source?: string; url?: string } }>
      getCamera?: () => { x: number; y: number; z: number }
      store?: { listen?: (cb: () => void) => () => void }
    }
    const pageShapeCountOf = (ed: OutlineCanvasEditor) =>
      (ed.getCurrentPageShapes?.() || []).filter(s => s?.type === 'svg-page' || s?.type === 'html-page').length

    const attach = (mainEditor: OutlineCanvasEditor) => {
      attached = true
      void (jumpModuleRef.current ? Promise.resolve(jumpModuleRef.current) : import('./shapes/FleetSourceEditorShape'))
        .then(async mod => {
          if (cancelled) return
          jumpModuleRef.current = mod
          let mapped = false
          const checkMapped = async () => {
            if (cancelled) return false
            const nextMapped = await mod.canJumpCanvasToSourceLine(mainEditor, project, path)
            if (cancelled) return false
            if (nextMapped !== mapped) {
              mapped = nextMapped
              setCanJump(nextMapped)
              if (!nextMapped) setActiveSourceLine(null)
            }
            return nextMapped
          }
          await checkMapped()
          const readActive = async () => {
            if (cancelled || !mapped) return
            const line = await mod.activeSourceLineForCanvas(mainEditor, project, path)
            if (!cancelled) setActiveSourceLine(line)
          }
          if (mapped) void readActive()
          const cameraOf = () => {
            const cam = mainEditor.getCamera?.()
            return cam ? `${Math.round(cam.x)},${Math.round(cam.y)},${Math.round(cam.z * 1000)}` : ''
          }
          let lastPageShapeCount = pageShapeCountOf(mainEditor)
          lastCameraKey = cameraOf()
          syncCameraRef.current = () => { lastCameraKey = cameraOf() }
          clearActiveTimerRef.current = () => {
            if (activeTimer !== undefined) {
              window.clearTimeout(activeTimer)
              activeTimer = undefined
            }
          }
          if (mainEditor.store?.listen) {
            disposeStore = mainEditor.store.listen(() => {
              const nextShapeCount = pageShapeCountOf(mainEditor)
              if (!mapped && nextShapeCount !== lastPageShapeCount) {
                lastPageShapeCount = nextShapeCount
                void checkMapped().then(nowMapped => { if (nowMapped) void readActive() })
                return
              }
              lastPageShapeCount = nextShapeCount
              if (!mapped) return
              const nextKey = cameraOf()
              if (nextKey === lastCameraKey) return
              lastCameraKey = nextKey
              // Ignore the camera move caused by our own outline click so a
              // neighboring file on the same page cannot wipe the active row.
              if (Date.now() < suppressActiveUntilRef.current) return
              if (activeTimer !== undefined) window.clearTimeout(activeTimer)
              activeTimer = window.setTimeout(() => { void readActive() }, 180)
            })
          }
        })
        .catch(() => {
          if (!cancelled) {
            setCanJump(false)
            setActiveSourceLine(null)
          }
        })
    }

    // `openOutlineFromLocation()` can mount before `SvgDocument` sets
    // `window.__tldraw_editor__`, so poll briefly until the canvas editor arrives.
    const probeEditor = () => {
      if (cancelled || attached) return
      const mainEditor = typeof window !== 'undefined'
        ? (window as Window & { __tldraw_editor__?: OutlineCanvasEditor }).__tldraw_editor__
        : undefined
      if (mainEditor) {
        attach(mainEditor)
        return
      }
      if (Date.now() - startedAt < 20_000) {
        waitTimer = window.setTimeout(probeEditor, 200)
      }
    }
    setCanJump(false)
    setActiveSourceLine(null)
    probeEditor()

    return () => {
      cancelled = true
      disposeStore?.()
      syncCameraRef.current = null
      clearActiveTimerRef.current = null
      if (activeTimer !== undefined) window.clearTimeout(activeTimer)
      if (waitTimer !== undefined) window.clearTimeout(waitTimer)
    }
  }, [project, path])

  const hasSourceSpans = Boolean(snapshot && Object.keys(snapshot.spans).length > 0)
  const syncTick = useSyncExternalStore(subscribeColumnEditorSync, getColumnEditorSyncVersion, getColumnEditorSyncVersion)
  const linkedEditorSourceLine = useMemo(() => {
    void syncTick
    if (!snapshot || !project || !path) return null
    const cursor = settledCursorForColumnFile(project, path)
    return cursor ? resolveOutlineSourceLineForCursor(snapshot.source, cursor, snapshot.sourceStartLine) : null
  }, [snapshot, project, path, syncTick])
  const effectiveActiveSourceLine = linkedEditorSourceLine ?? activeSourceLine

  const jumpToCanvasLine = useMemo(() => {
    if (!canJump && !hasSourceSpans) return undefined
    return (sourceLine: number, options?: { explicit?: boolean; alternate?: boolean }) => {
      const explicit = Boolean(options?.explicit)
      setActiveSourceLine(sourceLine)
      if (project && path) {
        void navigateEditorFromColumn(
          { surface: 'outline', projectName: project, file: path, line: sourceLine },
          { explicit, alternate: options?.alternate },
        )
      }
      if (!canJump) return
      const mainEditor = (typeof window !== 'undefined'
        ? (window as Window & { __tldraw_editor__?: any }).__tldraw_editor__
        : undefined)
      if (!mainEditor) return
      const modPromise = jumpModuleRef.current ? Promise.resolve(jumpModuleRef.current) : import('./shapes/FleetSourceEditorShape')
      suppressActiveUntilRef.current = Date.now() + 600
      clearActiveTimerRef.current?.()
      void modPromise.then(async mod => {
        jumpModuleRef.current = mod
        const hit = await mod.jumpCanvasToSourceLine(mainEditor, project, path, sourceLine, {
          recordDeparture: true,
          flash: true,
        })
        syncCameraRef.current?.()
        if (hit) setActiveSourceLine(hit.line)
        else suppressActiveUntilRef.current = 0
      })
    }
  }, [canJump, hasSourceSpans, project, path])
  useEffect(() => {
    if (!dirty && pendingDiscard) setPendingDiscard(null)
  }, [dirty, pendingDiscard])

  const guardDiscard = (action: () => void) => {
    if (busy) return
    if (!dirty) {
      setPendingDiscard(null)
      action()
      return
    }
    setPendingDiscard(() => action)
  }

  function open(next: OutlineTarget) {
    guardDiscard(() => {
      revision.current = null
      setEditing(false)
      setTarget({ ...next })
      focusReader()
    })
  }
  useImperativeHandle(ref, () => open)
  const close = () => guardDiscard(onClose)
  const report = preview?.draft === draft ? preview.report : null
  async function run(action: 'preview' | 'commit') {
    if (!snapshot || readOnly || busy) return
    setBusy(action); setNotice(''); setPendingDiscard(null)
    try {
      const res = await fetch(endpoint + '/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: formatTexOutlineFile({ ...snapshot.meta, lock }, draft), editedBy }),
      })
      const data = await res.json()
      if (res.status === 409) {
        setStale('The source changed. Your draft is still open. ' + (data.error || 'Revision conflict.'))
      } else if (action === 'preview' && data.structural) {
        setPreview({ draft, report: data })
      } else if (!res.ok || !data.ok) {
        throw new Error(data.error || 'HTTP ' + res.status)
      } else if (data.status === 'submitted' && data.revision) {
        setSubmitted(true); setNotice('Submitted revision ' + data.revision + '.')
      } else setNotice(data.status || 'The server returned no submission receipt.')
    } catch (e) { setNotice(e instanceof Error ? e.message : String(e)) }
    finally { setBusy('') }
  }

  const showScope = Boolean(scope || (snapshot && snapshot.sections.length > 0))
  const showFooter = Boolean(loadError || pendingDiscard || (canEdit && editing))

  const toggleEditing = () => {
    if (!snapshot || readOnly || busy) return
    if (editing) {
      guardDiscard(() => {
        if (!submitted) setDraft(snapshot.body)
        setPreview(null)
        setNotice('')
        setStale('')
        setEditing(false)
      })
    } else {
      setEditing(true)
    }
  }

  return <section ref={panel} className="tex-outline-panel" aria-label="Outline" style={box} tabIndex={-1}
    data-refreshing={loading && snapshot ? 'true' : undefined}
    data-mode={reading ? 'read' : 'edit'}
    onPointerDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}
    onTouchStart={e => e.stopPropagation()} onPointerMove={move}
    onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) drag.current = null }}
    onKeyDown={e => {
      e.stopPropagation()
      if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
        e.preventDefault()
        if (pendingDiscard) setPendingDiscard(null)
        else close()
      }
    }}>
    <header onPointerDown={e => startDrag(e, false)}>
      <strong title={path + (readOnly ? ' (read-only)' : '')}>{path.split('/').pop()}</strong>
      {loading && snapshot && <span className="tex-outline-updating" role="status">Updating…</span>}
      {showScope && <label><span>Scope</span> <select aria-label="Scope" title="Scope" value={scope} disabled={!snapshot || !!busy} onChange={e => {
        const nextSection = e.target.value
        guardDiscard(() => { setEditing(false); setTarget({ endpoint, file, editedBy, section: nextSection }) })
      }}>
        <option value="">Whole file</option>
        {scope && !snapshot?.sections.some(s => s.value === scope) && <option value={scope}>{scope}</option>}
        {snapshot?.sections.map(s => <option key={s.value} value={s.value}>{s.rank === 2 ? '　' : ''}{s.title}</option>)}
      </select></label>}
      <label><span>Depth</span> <select aria-label="Depth" title="Depth" value={depth} disabled={!!busy} onChange={e => {
        const nextDepth = Number(e.target.value)
        guardDiscard(() => { setEditing(false); setTarget({ ...target, depth: nextDepth }) })
      }}>
        {depths.map((d, i) => <option key={d} value={i + 1}>{i + 1} · {d}</option>)}
      </select></label>
      {canEdit && (
        <button
          type="button"
          className={`tex-outline-mode-btn${editing ? ' is-editing' : ''}`}
          aria-pressed={editing}
          title={editing ? 'Return to read mode' : 'Edit outline source'}
          disabled={!!busy}
          onClick={toggleEditing}
        >{editing ? 'Read' : 'Edit'}</button>
      )}
      <button type="button" aria-label="Close outline" onClick={close} disabled={!!busy}>×</button>
    </header>
    {snapshot ? <TexOutlineEdit snapshot={snapshot} draft={draft} onChange={setDraft} onClose={close} reading={reading} macros={macros} canJump={canJump} canExplicitJump={hasSourceSpans} activeSourceLine={effectiveActiveSourceLine} onJumpLine={jumpToCanvasLine} readOnly={reading || busy === 'commit' || submitted} />
      : <p role="status">{loadError || 'Loading outline…'}</p>}
    {snapshot && loadError && <p role="alert">{loadError}</p>}
    {report && snapshot && <Changes report={report} snapshot={snapshot} />}
    {stale && <p role="alert">{stale}</p>}
    {notice && <p role="status">{notice}</p>}
    {showFooter && <footer>
      {pendingDiscard ? (
        <span className="tex-outline-confirm" role="alert">
          <span>Discard unsaved outline edits?</span>
          <button type="button" className="tex-outline-confirm__discard" onClick={() => {
            const action = pendingDiscard
            setPendingDiscard(null)
            action()
          }}>Discard</button>
          <button type="button" onClick={() => setPendingDiscard(null)}>Keep</button>
        </span>
      ) : <>
        {(loadError || stale || submitted) && <button type="button" onClick={() => open({ endpoint, file, editedBy })}>Open current source</button>}
        {canEdit && editing && <><label><input type="checkbox" checked={lock === 'moves'} disabled={!!busy || submitted}
          onChange={e => {
            const next = e.target.checked ? 'moves' : 'none'
            setLock(next); setDraft(setLineLocks(draft, next)); setPreview(null)
          }} /> Lock text for moves</label>
        <button type="button" disabled={!!busy || submitted} onClick={() => void run('preview')}>{busy === 'preview' ? 'Previewing…' : 'Preview'}</button>
        <button type="button" disabled={!report?.ok || !dirty || !!busy || !!stale || submitted ||
          !(report.structural.moved.length || report.structural.inserted.length || report.structural.deleted.length || report.textEdits.length)}
          onClick={() => void run('commit')}>{busy === 'commit' ? 'Submitting…' : 'Commit'}</button></>}
      </>}
    </footer>}
    <div className="tex-outline-resize" onPointerDown={e => startDrag(e, true)} />
  </section>
}
