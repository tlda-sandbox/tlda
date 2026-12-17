import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useValue, type Atom, type Editor } from 'tldraw'
import { isPaperAnnotation, paperDocumentKey } from '../../shared/paper-feedback.mjs'
import { VoiceNoteButton } from '../DocumentPanel'
import { memoryDraftStore, persistAndDeliverDraft, recordingStore } from '../recording/draftOutbox'
import type { AvStickyShape } from '../shapes/AvStickyShape'
import { StickyPlaybackSource } from '../recording/useDocViewPlayback'
import { StickyBar } from '../sticky/StickyBar'
import { discardSticky, getStickySession, startSticky } from '../sticky/stickySession'
import { useOutsidePointerDown, within } from '../outside-pointerdown'
import { BookLayersControl } from './BookLayersControl'
import { SyncedLayer } from './ClassroomApp'
import { saveClassroomPasskey, signInWithClassroomPasskey } from './classroomPasskeys'
import { CLASSROOM_SHAPE_UTILS } from './classroomShapeUtils'
import { paperRoom, type PaperAccess, type Writer } from './paperFeedbackApi'
import type { Paper } from './paperSource'
import './PaperFeedback.css'

// Finished personal takes never enter the upload outbox, even on reconnect.
const personal = recordingStore('tlda-paper-personal-recordings')
export const personalPlayback = {
  shapeUtils: CLASSROOM_SHAPE_UTILS,
  async load(doc: string, id: string) {
    const take = await personal.get(doc + ':' + id)
    if (!take) throw new Error('This browser has no personal recording ' + id + ' for this paper.')
    return { recording: take.meta, audio: take.meta.audioMime ? take.audio : null }
  },
}

export function PaperRoom({ origin, paper, editor, mine, layerSlot }: {
  origin: string; paper: Paper; editor: Editor; mine: Atom<boolean>; layerSlot: HTMLDivElement | null
}) {
  const doc = useMemo(() => paperDocumentKey(paper), [paper])
  const api = useMemo(() => paperRoom(origin, doc), [origin, doc])
  const playback = useMemo(() => ({ shapeUtils: CLASSROOM_SHAPE_UTILS, load: api.load }), [api])
  const [access, setAccess] = useState<PaperAccess>()
  const [layer, setLayer] = useState<Editor | null>(null)
  const [roomVisible, showRoom] = useState(true)
  const [target, setTarget] = useState<'mine' | 'common'>('mine')
  const [open, setOpen] = useState(false)
  const [writers, setWriters] = useState<Writer[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [moveError, setMoveError] = useState('')
  const selected = useValue('personal annotations', () => editor.getSelectedShapes()
    .filter(shape => !shape.isLocked && isPaperAnnotation(shape)), [editor])
  const menu = useRef<HTMLDivElement>(null)
  const mineVisible = useValue('personal notes', () => mine.get(), [mine])
  const writable = useValue('room access', () => {
    const sync = layer?.store.props.collaboration
    return !!access?.id && sync?.mode?.get() === 'readwrite' && sync.status?.get() === 'online'
  }, [layer, access])
  if (!writable && target === 'common') setTarget('mine')
  const writing = writable && target === 'common'
  const transfer = !writing && writable && mineVisible && selected.length > 0
  async function share(move: boolean) {
    if (!transfer || busy) return
    setBusy(true)
    setMoveError('')
    try {
      // tldraw converts nested selections to page coordinates and keeps only
      // bindings whose endpoints travel together.
      const content = editor.getContentFromCurrentPage(selected)
      if (!content) return
      const { shapes, bindings = [], rootShapeIds } = content
      if (!shapes.every(isPaperAnnotation) || content.assets.length) {
        throw new Error('The selection includes a document or attachment. Nothing moved.')
      }
      const originals = shapes.map(s => editor.getShape(s.id))
      for (const shape of shapes) {
        if ((shape.type as string) !== 'av-sticky') continue
        const { recordingId } = (shape as unknown as AvStickyShape).props
        const { recording, audio } = await personalPlayback.load(doc, recordingId)
        await persistAndDeliverDraft(doc, recordingId, recording, audio ?? new Blob(), memoryDraftStore(), api.upload)
      }
      await api.place(shapes, bindings)
      if (editor.isDisposed) return
      showRoom(true)
      if (move) {
        // A group can gain children while a recording uploads. Never delete
        // newer work along with the selection the room acknowledged.
        const now = editor.getShapeAndDescendantIds(rootShapeIds)
        if (now.size !== shapes.length || shapes.some((s, i) => !now.has(s.id) || editor.getShape(s.id) !== originals[i])) {
          throw new Error('The selection changed during the move. Room has the earlier copy. Mine was kept.')
        }
        editor.deleteShapes(rootShapeIds)
      } else if (selected.every(s => editor.getSelectedShapeIds().includes(s.id))) {
        editor.deselect(...selected.map(s => s.id))
      }
    } catch (error) {
      setMoveError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const refresh = useCallback(async (includeWriters = false) => {
    const current = await api.access()
    setAccess(current)
    if (includeWriters && current.owner) setWriters(await api.writers())
    else if (!current.owner) setWriters([])
  }, [api])
  useEffect(() => {
    const reload = () => void refresh().catch(e => setError(e.message))
    reload()
    window.addEventListener('focus', reload)
    return () => window.removeEventListener('focus', reload)
  }, [refresh])
  useEffect(() => {
    if (!writable) {
      const sticky = getStickySession()
      if (sticky.doc === doc && !sticky.inMine) discardSticky()
      mine.set(true)
    }
  }, [writable, mine, doc])
  useEffect(() => () => {
    if (getStickySession().doc === doc) discardSticky()
  }, [doc])
  async function run(action: () => Promise<unknown>, close = false) {
    setError('')
    setBusy(true)
    try {
      await action()
      await refresh(!close)
      if (close) setOpen(false)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  useOutsidePointerDown(open, target => within(menu)(target), () => setOpen(false))

  return <StickyPlaybackSource.Provider value={playback}>
    {access && <SyncedLayer key={access.id ?? 'public'} roomId={'doc-' + doc} roomUri={api.uri}
      documentEditor={editor} visible={roomVisible} target={writing} onEditor={setLayer} />}
    <div className="classroom-account-chip-root paper-account" ref={menu}>
      <button className="classroom-account-chip" aria-expanded={open} onClick={() => {
        setOpen(!open)
        if (!open) void refresh(true).catch(e => setError(e.message))
      }}>{access?.name || 'Sign in'}</button>
      {open && <div className="classroom-account-popover">
        {access?.id ? <>
          <div>{access.owner ? 'Room owner' : writable ? 'Can write in this room' : 'Read only'}</div>
          <small>Account <code>{access.id}</code></small>
          {access.owner && <fieldset disabled={busy}>
            <legend>Who can write in this room</legend>
            {!writers.length && <div>No other notebook accounts yet.</div>}
            {writers.map(person => <label key={person.id}>
              <input type="checkbox" checked={person.write}
                onChange={() => void run(() => api.change(person.id, !person.write))} />
              {person.name} <code title={person.id}>{person.id.slice(0, 8)}</code>
            </label>)}
          </fieldset>}
          <button disabled={busy} onClick={() => void run(api.signOut, true)}>Sign out</button>
        </> : <>
          <button disabled={busy} onClick={() => void run(() => signInWithClassroomPasskey('notebook', api.passkeys), true)}>Sign in with passkey</button>
          <form onSubmit={event => {
            event.preventDefault()
            const name = String(new FormData(event.currentTarget).get('name')).trim()
            void run(async () => {
              await api.signup(name)
              await saveClassroomPasskey('notebook', undefined, api.passkeys)
            }, true)
          }}>
            <label>Name <input name="name" autoComplete="name" required maxLength={80} /></label>
            <button disabled={busy}>Sign up with passkey</button>
          </form>
        </>}
        {error && <div role="alert">{error}</div>}
      </div>}
    </div>
    {layer && layerSlot && createPortal(
      <BookLayersControl state={{ target: writing ? 'common' : 'mine', layers: [
        { id: 'common', label: 'Room', visible: roomVisible, targetable: writable },
        { id: 'mine', label: 'Mine', visible: mineVisible, targetable: true },
      ] }}
        selectionCount={transfer ? selected.length : 0} moveError={moveError}
        onMoveSelection={() => void share(true)} onCopySelection={() => void share(false)}
        onTargetChange={id => {
          if (id === 'common') showRoom(true)
          else mine.set(true)
          setTarget(id)
        }}
        onVisibilityChange={(id, value) => id === 'mine' ? mine.set(value) : showRoom(value)} />,
      layerSlot)}
    <VoiceNoteButton classroom={{ doc, recording: false, startSticky(audioOnly) {
      const send = writing ? api.upload : { save: personal.put }
      void startSticky(doc, { audioOnly, inMine: !writing, destination: { store: memoryDraftStore(), send } })
    } }} />
    <StickyBar roomId={doc} targetEditor={writing ? layer : editor} targetRoomId={null} documentEditor={editor}
      mineRoomId={null} mineEditor={editor} targetMine={() => setTarget('mine')} readerRole={null} />
  </StickyPlaybackSource.Provider>
}
