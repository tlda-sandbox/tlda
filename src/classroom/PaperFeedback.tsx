import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { createTLStore, defaultShapeUtils, type Editor, type TLShapePartial } from 'tldraw'
import { beginJump } from '../canvasJump'
import { paperDocumentKey } from '../../shared/paper-feedback.mjs'
import type { SvgPage } from '../loaders/types'
import { memoryDraftStore } from '../recording/draftOutbox'
import { StickyPlaybackSource } from '../recording/useDocViewPlayback'
import { AvStickyShapeUtil } from '../shapes/AvStickyShape'
import { StickyBar } from '../sticky/StickyBar'
import { StickyInbox } from '../sticky/StickyInbox'
import { discardSticky, getStickySession, startSticky, subscribeStickySession } from '../sticky/stickySession'
import { AnnotationLayerCanvas } from './AnnotationLayerCanvas'
import { feedbackPage, paperFeedback, type Audience, type PaperInbox, type PaperMessage, type PaperSticky } from './paperFeedbackApi'
import type { Paper } from './paperSource'
import './PaperFeedback.css'

const shapeUtils = [...defaultShapeUtils, AvStickyShapeUtil]
const emptyInbox: PaperInbox = { viewer: null, messages: [] }
const newLayer = () => createTLStore({ shapeUtils })

/** The received shape only ever enters this read-only overlay. The parent of
 * a reply is a message ID, never a seed in the new recording. */
function ReceivedSticky({ editor, sticky }: { editor: Editor; sticky: PaperSticky }) {
  const [store] = useState(newLayer)
  return <AnnotationLayerCanvas bookEditor={editor} visible isWriteTarget={false}
    store={store} shapeUtils={shapeUtils} tools={[]}
    onEditorMount={layer => {
      layer.createShape({ type: 'av-sticky', x: sticky.x, y: sticky.y, props: sticky.props, isLocked: true } as unknown as TLShapePartial)
    }} />
}

interface Draft {
  store: ReturnType<typeof newLayer>
  parent: PaperMessage | null
  upload: AbortController
}

export function PaperFeedback({ inboxSlot, origin, paper, pages, editor }: {
  inboxSlot: HTMLDivElement | null
  origin: string; paper: Paper; pages: SvgPage[]; editor: Editor
}) {
  const doc = useMemo(() => paperDocumentKey(paper), [paper])
  const anonymous = useMemo(() => paperFeedback(origin, doc), [origin, doc])
  const [api, setApi] = useState(anonymous)
  const playback = useMemo(() => ({ shapeUtils, load: api.load }), [api])
  const [{ viewer, messages }, setInbox] = useState(emptyInbox)
  const [selectedId, select] = useState<string | null>(null)
  const selected = messages.find(m => m.id === selectedId)
  const parent = selected?.replyTo && messages.find(m => m.id === selected.replyTo)
  const [signingIn, setSigningIn] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(true)
  const active = useRef<AbortController | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [layer, setLayer] = useState<Editor | null>(null)
  const [attempt, setAttempt] = useState<Audience | null>(null)
  const session = useSyncExternalStore(subscribeStickySession, getStickySession)
  const writing = session.status !== 'idle'
  const wrapped = draft && !writing && !layer?.isDisposed
    ? layer?.getCurrentPageShapes().find(s => String(s.type) === 'av-sticky') as unknown as PaperSticky | undefined
    : undefined
  const readKey = (id: string) => 'tlda.paper.opened.' + JSON.stringify([origin, doc, viewer?.id, id])
  const [opened, setOpened] = useState<Set<string>>(new Set())

  function begin() {
    setBusy(true)
    setError('')
    setNotice('')
  }

  // A sign-out supersedes even an already-started response.
  const run = useCallback(<T,>(request: (signal: AbortSignal) => Promise<T>, accept: (value: T) => void) => {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    return request(controller.signal).then(
      value => { if (!controller.signal.aborted) accept(value) },
      failure => { if (!controller.signal.aborted) setError(failure.message) },
    ).finally(() => { if (!controller.signal.aborted) setBusy(false) })
  }, [])

  useEffect(() => {
    void run(anonymous.inbox, setInbox)
    return () => active.current?.abort()
  }, [run, anonymous])

  function refresh(client: typeof anonymous) {
    begin()
    void run(client.inbox, inbox => {
      setInbox(inbox)
      setApi(inbox.viewer ? client : anonymous)
      if (inbox.viewer) setSigningIn(false)
      else if (client !== anonymous) setError('This sign-in code is not active for this paper. Only public feedback is shown.')
    })
  }

  function open(id: string) {
    const item = messages.find(m => m.id === id)
    if (!item) return
    const { x, y, props: { w, h } } = item.sticky
    const jump = beginJump(editor)
    editor.zoomToBounds({ x, y, w, h }, { targetZoom: Math.max(1, editor.getZoomLevel()) })
    jump.arrive()
    select(id)
    setOpened(previous => new Set(previous).add(readKey(id)))
    try { localStorage.setItem(readKey(id), '1') } catch { /* Keep read state in this tab. */ }
    setNotice('')
  }

  function closeDraft() {
    draft?.upload.abort()
    discardSticky()
    setDraft(null)
    setLayer(null)
    setAttempt(null)
    setError('')
  }

  function signOut() {
    if (draft && !window.confirm(wrapped || session.status === 'wrapping'
      ? 'Close this draft and sign out? Anything saved on the server will remain there.'
      : 'Discard this unsaved sticky and sign out?')) return
    closeDraft()
    select(null)
    setApi(anonymous)
    setInbox(emptyInbox)
    refresh(anonymous)
  }

  function start(reply: PaperMessage | null) {
    if (!viewer || busy || draft || writing) return
    setNotice('')
    setError('')
    const upload = new AbortController()
    setDraft({ store: newLayer(), parent: reply, upload })
    select(null)
    void startSticky(doc, { record: false, destination: {
      store: memoryDraftStore(),
      send: (url, init) => api.upload(url, { ...init, signal: upload.signal }),
    } })
  }

  useEffect(() => {
    if (!draft || !writing) return
    const previous = editor.getCurrentToolId()
    editor.setCurrentTool('draw')
    return () => { if (!editor.isDisposed) editor.setCurrentTool(previous) }
  }, [draft, writing, editor])

  // Wrap and Discard both close the writing session. Only Wrap leaves a sticky.
  useEffect(() => {
    if (!draft) return
    return subscribeStickySession(() => {
      if (getStickySession().status !== 'idle') return
      if (!draft.store.allRecords().some(r => r.typeName === 'shape' && String(r.type) === 'av-sticky')) {
        setDraft(null)
        setLayer(null)
      }
    })
  }, [draft])

  function isUnread(message: PaperMessage) {
    const key = readKey(message.id)
    if (viewer?.id === message.authorId || opened.has(key)) return false
    try { return localStorage.getItem(key) !== '1' }
    catch { return true }
  }

  function send(visibility: Audience) {
    if (!draft || !wrapped || busy) return
    const replyTo = draft.parent?.id ?? null
    begin()
    setAttempt(visibility)
    void run(signal => api.post(wrapped, feedbackPage(wrapped, pages), visibility, replyTo, signal), message => {
      setInbox({ viewer, messages: [...messages.filter(m => m.id !== message.id), message] })
      closeDraft()
      select(message.id)
      setNotice(visibility === 'public' ? 'Posted on the paper.' : 'Sent privately.')
    })
  }

  function withdraw(item: PaperMessage) {
    if (!window.confirm('Withdraw this sticky and all its replies from the paper?')) return
    begin()
    void run(signal => api.withdraw(item.id, signal), removed => {
      setInbox({ viewer, messages: messages.filter(m => !removed.includes(m.id)) })
      select(null)
      setNotice('Withdrawn.')
    })
  }

  const rows = messages.map(m => ({
    id: m.id, counterpart: m.authorName,
    anchor: `Page ${m.page} · ${m.visibility}${m.replyTo ? ' reply' : ''} · ${new Date(m.createdAt).toLocaleString()}`,
    unread: isUnread(m),
  }))
  const audience = draft?.parent?.visibility ?? attempt
  return <StickyPlaybackSource.Provider value={playback}>
    {selected && <ReceivedSticky key={selected.id} editor={editor} sticky={selected.sticky} />}
    {draft && <AnnotationLayerCanvas store={draft.store} shapeUtils={shapeUtils} tools={[]} bookEditor={editor}
      visible isWriteTarget={writing} onEditorMount={setLayer} />}
    <StickyBar roomId={doc} targetEditor={layer} targetRoomId={null} documentEditor={editor}
      mineRoomId={null} mineEditor={null} targetMine={() => {}} readerRole={null} />
    {!draft && inboxSlot && createPortal(<StickyInbox rows={rows} onOpen={open} />, inboxSlot)}
    <div className="paper-feedback" role="region" aria-label="Paper feedback">
      {!draft && <div>
        {viewer ? <>
          <span>{viewer.name}</span>
          <button type="button" onClick={signOut}>Sign out</button>
          <button type="button" disabled={busy} onClick={() => start(null)}>New AV sticky</button>
        </> : <button type="button" aria-expanded={signingIn} onClick={() => setSigningIn(!signingIn)}>Sign in</button>}
        <button type="button" disabled={busy} onClick={() => refresh(api)}>Refresh</button>
      </div>}
      {signingIn && <form method="post" onSubmit={event => {
        event.preventDefault()
        const field = event.currentTarget.elements.namedItem('code') as HTMLInputElement
        const code = field.value.trim()
        field.value = ''
        if (code) refresh(paperFeedback(origin, doc, code))
      }}>
        <label>Paper code <input type="password" name="code" autoComplete="off" required /></label>
        <button type="submit" disabled={busy}>Continue</button>
      </form>}
      {selected && <div>
        <span>{selected.authorName} · Page {selected.page} · {selected.visibility}</span>
        {parent && <button type="button" onClick={() => open(parent.id)}>In reply to {parent.authorName}</button>}
        {viewer && <button type="button" disabled={busy} onClick={() => start(selected)}>Reply</button>}
        {viewer?.owner && <button type="button" disabled={busy} onClick={() => withdraw(selected)}>Withdraw</button>}
        <button type="button" onClick={() => select(null)}>Close</button>
      </div>}
      {draft && <div>
        {draft.parent && <span>{draft.parent.visibility} reply to {draft.parent.authorName}</span>}
        <span>{wrapped ? 'Closing leaves the recording on the server.' : 'Wrap saves a private draft on the server.'}</span>
        {wrapped && <>
          {audience !== 'public' && (!viewer?.owner || draft.parent) &&
            <button type="button" disabled={busy} onClick={() => send('private')}>{draft.parent ? 'Send private reply' : 'Send to Skip'}</button>}
          {audience !== 'private' &&
            <button type="button" disabled={busy} onClick={() => send('public')}>{draft.parent ? 'Post public reply' : 'Post on the paper'}</button>}
          <button type="button" disabled={busy} onClick={closeDraft}>Close draft</button>
        </>}
        <button type="button" disabled={busy} onClick={signOut}>Sign out</button>
      </div>}
      {notice && <div role="status">{notice}</div>}
      {error && <div role="alert">{attempt && 'Send not confirmed. Your draft is still here. '}{error}</div>}
    </div>
  </StickyPlaybackSource.Provider>
}
