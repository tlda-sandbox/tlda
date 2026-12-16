import { react, type Editor, type TLShapeId } from 'tldraw'
import { getHumanId, getHumanName } from './fleet/fleet-data.mjs'
import { highlightTranscript } from './voiceTranscript'
import {
  canDictateHighlight, isRecording, onRecordingChange, onVoiceTargetChange, ownsHighlightVoice,
  releaseHighlightVoice, setVoiceAccumulator, submitWhenVoiceFinal,
} from './voice.mjs'

type Comment = { author: string; authorId: string; createdAt: number; text: string; rawTranscript: string }

export function highlightComments(meta: Record<string, unknown>): Comment[] {
  return Array.isArray(meta.voiceComments) ? meta.voiceComments.filter(c => typeof c?.text === 'string') : []
}

type Draft = {
  editor: Editor
  id: TLShapeId
  replacing: boolean
  finish: (save: boolean) => void
  replace: (id: TLShapeId) => void
}
let active: Draft | null = null

export function commentingOn(id: string) {
  return active?.id === id
}

export function cancelHighlightVoice(id: TLShapeId) {
  if (active?.id === id) active.finish(false)
}

export function showHighlightComments(card: HTMLElement, editor: Editor, shapeId: string) {
  const id = shapeId as TLShapeId
  const shape = editor.getShape(id)
  if (shape?.type !== 'highlight') return
  const comments = highlightComments(shape.meta)
  if (!comments.length && !canDictateHighlight()) return
  const box = document.createElement('div')
  box.className = 'hl-comment-actions'
  box.onpointerdown = e => e.stopPropagation()
  box.onclick = e => e.stopPropagation()
  for (const comment of comments) {
    const row = document.createElement('div')
    const label = document.createElement('span')
    label.textContent = comment.author + ' · ' + comment.text
    row.append(label)
    if (comment.authorId && comment.authorId === getHumanId() && !editor.getIsReadonly()) {
      const edit = document.createElement('button')
      edit.textContent = 'Edit'
      edit.onclick = () => {
        const text = prompt('Edit comment', comment.text)?.trim()
        const current = editor.getShape(id)
        if (!text || !current || text === comment.text) return
        const updated = highlightComments(current.meta).map(c =>
          c.authorId === comment.authorId && c.createdAt === comment.createdAt ? { ...c, text } : c)
        editor.markHistoryStoppingPoint('edit comment')
        editor.updateShape({ id, type: current.type, meta: { ...current.meta, voiceComments: updated } })
        card.remove()
      }
      row.append(edit)
    }
    box.append(row)
  }
  if (canDictateHighlight() && !editor.getIsReadonly()) {
    const add = document.createElement('button')
    add.textContent = 'Add voice comment'
    add.onclick = () => beginHighlightVoice(editor, id, true)
    box.append(add)
  }
  card.append(box)
}

// The editor owns the stroke and the shared comment. Unfinished speech stays
// in the tab, keyed to this stroke even as its source lookup resolves.
export function beginHighlightVoice(editor: Editor, id: TLShapeId, existing = false) {
  if (active?.id === id || editor.getIsReadonly() || !canDictateHighlight()) return
  if (active?.replacing && active.editor === editor && !existing) {
    active.replace(id)
    return
  }
  active?.finish(true)
  const authorId = getHumanId()
  const author = getHumanName() || authorId
  const createdAt = Date.now()
  const transcript = highlightTranscript(id)
  const card = document.createElement('section')
  card.className = 'highlight-voice-card'
  card.setAttribute('aria-label', 'Highlight comment')
  const quote = document.createElement('div')
  quote.className = 'highlight-voice-quote'
  const speech = document.createElement('div')
  speech.className = 'highlight-voice-speech'
  speech.textContent = 'Listening…'
  const actions = document.createElement('div')
  const button = (label: string, title: string) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.title = title
    b.setAttribute('aria-label', title)
    actions.append(b)
    return b
  }
  const done = button('Done', 'Finish comment and keep voice on')
  const redraw = button('Wrong passage', 'Redraw the highlight and keep this comment')
  redraw.hidden = existing
  const cancel = button('×', 'Discard comment and keep the highlight')
  card.append(actions, quote, speech)
  card.onpointerdown = e => { e.stopPropagation(); e.preventDefault() }
  card.onclick = e => e.stopPropagation()
  document.querySelectorAll('.hl-source-card').forEach(el => el.remove())
  document.body.append(card)

  let text = ''
  const applyEdit = (from: number, to: number, insert: string) => {
    text = text.slice(0, from) + insert + text.slice(to)
    speech.textContent = text || 'Listening…'
    speech.scrollTop = speech.scrollHeight
  }
  let previous: TLShapeId | null = null
  const watch = () => react('voice-highlight-passage', () => {
    const shape = editor.getShape(draft.id)
    if (!shape) {
      queueMicrotask(() => { if (active === draft && !editor.getShape(draft.id)) finish(false) })
      return
    }
    if (draft.replacing) return
    if (previous && shape.type === 'highlight' && shape.props.isComplete) {
      // A canceled pen gesture must not erase the mark it would have replaced.
      const before = previous
      previous = null
      queueMicrotask(() => {
        if (editor.isDisposed || !editor.getShape(shape.id)) return
        const old = editor.getShape(before)
        if (old && !highlightComments(old.meta).length) editor.deleteShape(before)
      })
    }
    const meta = shape.meta
    const passage = String(meta.highlightedText || meta.highlightText || '')
    const uncertain = meta.unresolved || meta.sourceDetached ||
      (Array.isArray(meta.sourceLines) && meta.sourceLines.some(line =>
        line && typeof line === 'object' && 'ambiguous' in line && line.ambiguous))
    quote.textContent = passage ? (uncertain ? 'Uncertain · ' : '') + passage : 'Highlight · no text identified yet'
    card.dataset.highlight = draft.id
  })
  const finish = (save: boolean) => {
    if (active !== draft) return
    active = null
    offTarget()
    offRecording()
    unwatch()
    editor.disposables.delete(dispose)
    releaseHighlightVoice(applyEdit)
    card.remove()
    const shape = editor.isDisposed ? undefined : editor.getShape(draft.id)
    const keep = save && !draft.replacing && !!text.trim() && getHumanId() === authorId &&
      shape?.type === 'highlight' && !editor.getIsReadonly()
    transcript.finish(String(shape?.meta.highlightedText || shape?.meta.highlightText || ''), keep, draft.id)
    if (!keep || !shape) return
    const comment = { author, authorId, createdAt, text: text.trim(), rawTranscript: text }
    editor.markHistoryStoppingPoint('highlight comment')
    editor.updateShape({ id: shape.id, type: shape.type, meta: {
      ...shape.meta, voiceComments: [...highlightComments(shape.meta), comment],
    } })
  }
  const dispose = () => finish(false)
  const draft: Draft = {
    id, editor, finish, replacing: false,
    replace(next) {
      previous = draft.id
      unwatch()
      draft.replacing = false
      draft.id = next
      done.disabled = false
      unwatch = watch()
    },
  }
  active = draft
  let unwatch = watch()
  const offTarget = onVoiceTargetChange(() => { if (!ownsHighlightVoice(applyEdit)) finish(true) })
  const offRecording = onRecordingChange(() => { if (!isRecording()) finish(true) })
  editor.disposables.add(dispose)
  done.onclick = () => {
    done.disabled = redraw.disabled = true
    if (!submitWhenVoiceFinal(() => finish(true))) finish(true)
  }
  cancel.onclick = dispose
  redraw.onclick = () => {
    draft.replacing = true
    done.disabled = true
    quote.textContent = 'Draw the correct passage to replace this mark'
  }
  setVoiceAccumulator({
    label: 'Highlight', highlight: transcript, applyEdit, getCursor: () => text.length,
  })
}
