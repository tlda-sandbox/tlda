import { createRef, Fragment, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { diffTokens } from '../shared/word-diff.mjs'
import { formatTexOutlineFile } from '../shared/tex-outline-file.mjs'
import type { TexOutlinePreview } from '../shared/tex-outline.mjs'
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
function fit(box: Box) {
  const width = Math.min(box.width, window.innerWidth - 16)
  const height = Math.min(box.height, window.innerHeight - 16)
  return {
    width, height,
    left: Math.max(8, Math.min(box.left, window.innerWidth - width - 8)),
    top: Math.max(8, Math.min(box.top, window.innerHeight - height - 8)),
  }
}

function initialBox() {
  const phone = window.innerWidth < 640
  return fit({
    left: phone ? 8 : 56, top: 52,
    width: phone ? window.innerWidth - 16 : Math.round(Math.min(560, Math.max(358, window.innerWidth * .39))),
    height: Math.max(220, Math.round(Math.min(window.innerHeight - 136, window.innerHeight * (phone ? .56 : .75)))),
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
    setBox(start.resize ? {
      ...b,
      width: Math.min(window.innerWidth - b.left - 8, Math.max(300, b.width + dx)),
      height: Math.min(window.innerHeight - b.top - 8, Math.max(220, b.height + dy)),
    } : fit({ ...b, left: b.left + dx, top: b.top + dy }))
  }
  useEffect(() => {
    const resize = () => setBox(fit)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  const [target, setTarget] = useState(initial)
  const { endpoint, file, editedBy, section: scope = '', depth = scope ? 4 : 3 } = target
  const revision = useRef<string | null>(null)
  const [snapshot, setSnapshot] = useState<TexOutlineSnapshot | null>(null)
  const [lock, setLock] = useState<Lock>('moves')
  const [draft, setDraft] = useState('')
  const [preview, setPreview] = useState<{ draft: string; report: Report } | null>(null)
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState('')
  const [stale, setStale] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [loadError, setLoadError] = useState('')
  useLayoutEffect(() => { panel.current?.focus({ preventScroll: true }) }, [])
  useLayoutEffect(() => {
    const abort = new AbortController()
    setSnapshot(null); setPreview(null); setNotice(''); setStale(''); setSubmitted(false); setLoadError('')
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
          setSnapshot(data); setDraft(data.body); setLock(data.meta.lock)
        }
      } catch (e) { if (!abort.signal.aborted) setLoadError(String(e instanceof Error ? e.message : e)) }
    })()
    return () => abort.abort()
  }, [target, endpoint, file, scope, depth])

  const readOnly = snapshot?.readOnly === true
  const dirty = snapshot && !readOnly && !submitted && draft !== snapshot.body
  const mayDiscard = () => !busy && (!dirty || window.confirm('Discard the edited outline draft?'))
  function open(next: OutlineTarget) {
    if (!mayDiscard()) return
    revision.current = null
    setTarget({ ...next })
    panel.current?.focus({ preventScroll: true })
  }
  useImperativeHandle(ref, () => open)
  const close = () => { if (mayDiscard()) onClose() }
  const report = preview?.draft === draft ? preview.report : null
  async function run(action: 'preview' | 'commit') {
    if (!snapshot || readOnly || busy) return
    setBusy(action); setNotice('')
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

  const path = snapshot?.meta.file ?? file
  return <section ref={panel} className="tex-outline-panel" aria-label="Outline" style={box} tabIndex={-1}
    onPointerDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}
    onTouchStart={e => e.stopPropagation()} onPointerMove={move}
    onLostPointerCapture={e => { if (drag.current?.id === e.pointerId) drag.current = null }}
    onKeyDown={e => {
      e.stopPropagation()
      if (e.key === 'Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); close() }
    }}>
    <header onPointerDown={e => startDrag(e, false)}>
      <strong title={path + (readOnly ? ' (read-only)' : '')}>{path.split('/').pop()}</strong>
      <label><span>Scope</span> <select aria-label="Scope" title="Scope" value={scope} disabled={!snapshot || !!busy} onChange={e => {
        if (mayDiscard()) setTarget({ endpoint, file, editedBy, section: e.target.value })
      }}>
        <option value="">Whole file</option>
        {scope && !snapshot?.sections.some(s => s.value === scope) && <option value={scope}>{scope}</option>}
        {snapshot?.sections.map(s => <option key={s.value} value={s.value}>{s.rank === 2 ? '　' : ''}{s.title}</option>)}
      </select></label>
      <label><span>Depth</span> <select aria-label="Depth" title="Depth" value={depth} disabled={!!busy} onChange={e => {
        if (mayDiscard()) setTarget({ ...target, depth: Number(e.target.value) })
      }}>
        {depths.map((d, i) => <option key={d} value={i + 1}>{i + 1} · {d}</option>)}
      </select></label>
      <button type="button" aria-label="Close outline" onClick={close} disabled={!!busy}>×</button>
    </header>
    {snapshot ? <TexOutlineEdit snapshot={snapshot} draft={draft} onChange={setDraft} onClose={close} readOnly={readOnly || busy === 'commit' || submitted} />
      : <p role="status">{loadError || 'Loading outline…'}</p>}
    {report && snapshot && <Changes report={report} snapshot={snapshot} />}
    {stale && <p role="alert">{stale}</p>}
    {notice && <p role="status">{notice}</p>}
    {(loadError || (snapshot && !readOnly)) && <footer>
      {(loadError || stale || submitted) && <button onClick={() => open({ endpoint, file, editedBy })}>Open current source</button>}
      {snapshot && <><label><input type="checkbox" checked={lock === 'moves'} disabled={!!busy || submitted}
        onChange={e => {
          const next = e.target.checked ? 'moves' : 'none'
          setLock(next); setDraft(setLineLocks(draft, next)); setPreview(null)
        }} /> Lock text for moves</label>
      <button disabled={!!busy || submitted} onClick={() => void run('preview')}>{busy === 'preview' ? 'Previewing…' : 'Preview'}</button>
      <button disabled={!report?.ok || !dirty || !!busy || !!stale || submitted ||
        !(report.structural.moved.length || report.structural.inserted.length || report.structural.deleted.length || report.textEdits.length)}
        onClick={() => void run('commit')}>{busy === 'commit' ? 'Submitting…' : 'Commit'}</button></>}
    </footer>}
    <div className="tex-outline-resize" onPointerDown={e => startDrag(e, true)} />
  </section>
}
