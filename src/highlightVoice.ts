import { react, type Editor, type TLShape, type TLShapeId } from 'tldraw'
import { beginJump } from './canvasJump'
import { getHumanId, getHumanName } from './fleet/fleet-data.mjs'
import { continuesPassage, excerptContext, highlightComments, highlightExcerpt, passageSettled, shiftedStart, speechSegment, spokenComments, type HighlightComment, type Segment } from './highlightCards'
import { getViewerId } from './useYjsSync'
import { YANK_HIGHLIGHT_COLOR } from './highlightYank'
import { highlightTranscript } from './voiceTranscript'
import {
  canDictateHighlight, highlightInterimStart, isRecording, onRecordingChange, onVoiceTargetChange, ownsHighlightVoice,
  releaseHighlightVoice, setVoiceAccumulator, submitWhenVoiceFinal,
} from './voice.mjs'

function allHighlights(editor: Editor): TLShape[] {
  return editor.getPages().flatMap(page => [...editor.getPageShapeIds(page.id)])
    .map(id => editor.getShape(id))
    .filter((shape): shape is TLShape => shape?.type === 'highlight')
}

const createdAt = (shape: TLShape) => Number(shape.meta.createdAt) || 0
const passageText = (shape?: TLShape) => highlightExcerpt(shape?.meta ?? {}).passage
const groupKey = (shape?: TLShape) =>
  typeof shape?.meta.highlightGroup === 'string' && shape.meta.highlightGroup ? shape.meta.highlightGroup : undefined

// The marks of one card, in the order they were drawn.
export function highlightGroup(editor: Editor, id: TLShapeId): TLShapeId[] {
  const key = groupKey(editor.getShape(id))
  if (!key) return [id]
  return allHighlights(editor).filter(shape => groupKey(shape) === key)
    .sort((a, b) => createdAt(a) - createdAt(b)).map(shape => shape.id)
}

type Membership = Array<{ id: TLShapeId; group: unknown }>

// Merged marks share a card. Each keeps its own source anchor and comments.
function joinCards(editor: Editor, into: TLShapeId, other: TLShapeId): Membership {
  const key = groupKey(editor.getShape(into)) || into
  const before = [...new Set([...highlightGroup(editor, into), ...highlightGroup(editor, other)])]
    .flatMap(id => { const shape = editor.getShape(id); return shape ? [{ id, group: shape.meta.highlightGroup }] : [] })
  editor.markHistoryStoppingPoint('merge highlights')
  editor.updateShapes(before.map(({ id }) => {
    const shape = editor.getShape(id)!
    return { id, type: shape.type, meta: { ...shape.meta, highlightGroup: key } }
  }))
  return before
}

function restoreCards(editor: Editor, before: Membership) {
  editor.markHistoryStoppingPoint('unmerge highlights')
  editor.updateShapes(before.flatMap(({ id, group }) => {
    const shape = editor.getShape(id)
    if (!shape) return []
    // tldraw merges meta keys, so an absent key would keep the group.
    return [{ id, type: shape.type, meta: { ...shape.meta, highlightGroup: typeof group === 'string' ? group : null } }]
  }))
}

function jumpToMark(editor: Editor, id: TLShapeId) {
  const shape = editor.getShape(id)
  if (!shape) return
  const page = editor.getAncestorPageId(shape)
  const jump = beginJump(editor)
  const center = () => {
    const bounds = editor.getShapePageBounds(id)
    if (bounds) jump.centerOnPoint(bounds.center, { animation: { duration: 300 } })
  }
  // tldraw restores a page's saved camera during the switch.
  if (page && page !== editor.getCurrentPageId()) {
    editor.setCurrentPage(page)
    setTimeout(center, 100)
  } else center()
}

// The speaker's other cards, newest first. A mark's authorId is a per-tab
// viewer id, so a card is the speaker's if they spoke on one of its marks,
// or drew one in this tab.
function previousCards(editor: Editor, exclude: TLShapeId[]) {
  const viewer = getViewerId()
  const human = getHumanId()
  const cards = new Map<string, TLShape[]>()
  for (const shape of allHighlights(editor)) {
    if (exclude.includes(shape.id)) continue
    const key = groupKey(shape) || shape.id
    cards.set(key, [...(cards.get(key) ?? []), shape])
  }
  return [...cards.values()]
    .filter(marks => marks.some(mark => mark.meta.authorId === viewer ||
      (!!human && highlightComments(mark.meta).some(comment => comment.authorId === human))))
    .map(marks => marks.sort((a, b) => createdAt(a) - createdAt(b)))
    .sort((a, b) => createdAt(b.at(-1)!) - createdAt(a.at(-1)!))
    .map(marks => ({
      id: marks.at(-1)!.id,
      text: marks.map(passageText).filter(Boolean).map(text => '“' + text + '”').join(' + ') || 'Highlight',
      said: marks.flatMap(mark => highlightComments(mark.meta)).sort((a, b) => a.createdAt - b.createdAt).at(-1)?.text,
    }))
}

function excerptLabel(shape?: TLShape) {
  const { passage, uncertain } = highlightExcerpt(shape?.meta ?? {})
  return passage ? (uncertain ? 'Uncertain · ' : '') + passage : 'Highlight · no text identified yet'
}

type Pending = { id: TLShapeId; segment: Segment }
type Draft = {
  editor: Editor
  card: HTMLElement
  dictating: boolean
  id: TLShapeId
  pending: Pending[]
  replacing: boolean
  finish: (save: boolean) => void
  replace: (id: TLShapeId) => void
  extend: (id: TLShapeId) => void
  drop: (id: TLShapeId) => void
  snapped: (id: TLShapeId) => void
}
let active: Draft | null = null

export function commentingOn(id: string) {
  return active?.id === id || !!active?.pending.some(p => p.id === id)
}

// Both snaps have finished with this stroke, whether or not either matched
// text. Only then can an unmatched stroke be known not to continue the card.
export function highlightSnapped(id: TLShapeId) {
  if (commentingOn(id)) active!.snapped(id)
}

export function cancelHighlightVoice(id: TLShapeId) {
  if (active?.id === id) active.finish(false)
  else active?.drop(id)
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
    const about = (comment.passages?.length ?? 0) > 1 ? ' (about ' + comment.passages!.length + ' merged passages)' : ''
    label.textContent = comment.author + ' · ' + comment.text + about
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
    add.onclick = () => beginHighlightCard(editor, id)
    box.append(add)
  }
  card.append(box)
}

// The editor owns the strokes and the shared comments. Unfinished speech
// stays in the tab, split where the speaker drew or merged, and is saved on
// each mark when the card closes.
export function beginHighlightCard(editor: Editor, id: TLShapeId, sourceForStroke?: (mark: TLShapeId) => HTMLElement | null, reviewing = false) {
  if (commentingOn(id) || editor.getIsReadonly()) return
  const existing = !sourceForStroke
  const dictating = canDictateHighlight()
  if (!dictating) {
    // A silent mark can use the same card without taking any voice target.
    const shape = editor.getShape(id)
    if (existing || isRecording() || shape?.type !== 'highlight') return
    if (shape.props.color === YANK_HIGHLIGHT_COLOR) {
      if (active?.editor === editor && !active.dictating) active.finish(false)
      return
    }
  }
  if (active?.editor === editor && active.dictating === dictating && !existing) {
    if (active.replacing) {
      active.replace(id)
      return
    }
    // The same color may continue the passage. Its text is not known yet.
    const open = editor.getShape(active.id)
    const next = editor.getShape(id)
    if (open && next && (open.props as { color?: string }).color === (next.props as { color?: string }).color) {
      if (!dictating) {
        if (reviewing) active.card.remove()
        else if (!active.card.isConnected) document.body.append(active.card)
      }
      active.extend(id)
      return
    }
  }
  active?.finish(true)
  const authorId = getHumanId()
  const author = getHumanName() || authorId
  const card = document.createElement('section')
  card.className = 'highlight-voice-card'
  card.setAttribute('aria-label', 'Highlight comment')
  const actions = document.createElement('div')
  actions.className = 'highlight-voice-actions'
  const quote = document.createElement('div')
  quote.className = 'highlight-voice-quote'
  const speech = document.createElement('div')
  speech.className = 'highlight-voice-speech'
  speech.textContent = 'Listening…'
  const stack = document.createElement('div')
  stack.className = 'highlight-voice-stack'
  stack.setAttribute('aria-label', 'Earlier highlights')
  const button = (label: string, title: string) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = label
    b.title = title
    b.setAttribute('aria-label', title)
    actions.append(b)
    return b
  }
  const done = button('Done', dictating ? 'Finish comment and keep voice on' : 'Finish highlight')
  const redraw = button('Wrong passage', dictating ? 'Redraw the highlight and keep this comment' : 'Redraw the last highlight')
  redraw.hidden = existing
  const unmergeButton = button('Unmerge', 'Separate the highlight just merged into this card')
  unmergeButton.hidden = true
  const cancel = button('×', dictating ? 'Discard comment and keep the highlight' : 'Close and keep the highlight')
  const source = document.createElement('details')
  const summary = document.createElement('summary')
  summary.textContent = 'Source'
  source.hidden = true
  source.append(summary)
  source.ontoggle = () => {
    if (!source.open || active !== draft) return
    const context = sourceForStroke?.(draft.id)
    if (!context) return
    source.replaceChildren(summary, context)
    // Only move this scroller, once on opening. The paper stays where it was.
    const mark = context.querySelector('.hl-source-card-match')?.getClientRects()[0]
    if (mark) context.scrollTop += mark.top + mark.height / 2
      - context.getBoundingClientRect().top - context.clientHeight / 2
  }
  card.append(actions, quote)
  if (dictating) card.append(speech)
  card.append(stack, source)
  // Leaves the keyboard where it was. Done to the pointer instead, WebKit
  // makes no click of a finger's tap, and none of the buttons work.
  card.onpointerdown = e => e.stopPropagation()
  card.onmousedown = e => { e.stopPropagation(); e.preventDefault() }
  card.onclick = e => e.stopPropagation()
  document.querySelectorAll('.hl-source-card').forEach(el => el.remove())
  // Keep grouping consecutive strokes even when Review shows the passage.
  // Dictation still needs its live transcript and recording controls.
  if (!reviewing || dictating) document.body.append(card)

  // Speech after a split or merge goes to the marks it is about. The
  // transcript reads the destination as each final arrives.
  const transcripts = new Map<Segment, ReturnType<typeof highlightTranscript>>()
  const segments: Segment[] = []
  const sink = {
    get destination() {
      const segment = speechSegment(segments, highlightInterimStart(applyEdit))
      return transcripts.get(segment)?.destination
    },
  }
  const open = (start: number, on: TLShapeId, passages: TLShapeId[]) => {
    const segment: Segment = { start, on, passages, createdAt: Date.now() }
    if (dictating) transcripts.set(segment, highlightTranscript(on))
    segments.push(segment)
    return segment
  }
  let firstOnCard = open(0, id, existing ? highlightGroup(editor, id) : [id])

  let text = ''
  const showSpeech = () => {
    speech.textContent = text.slice(firstOnCard.start) || 'Listening…'
    speech.scrollTop = speech.scrollHeight
  }
  const applyEdit = (from: number, to: number, insert: string) => {
    text = text.slice(0, from) + insert + text.slice(to)
    for (const segment of segments) segment.start = shiftedStart(segment.start, from, to, insert.length)
    settleEarlier()
    showSpeech()
  }

  // Save what was said before `end`, one comment per run of segments about
  // the same marks, and name every transcript turn's destination.
  const settle = (parts: Segment[], end: number, save: boolean) => {
    if (!dictating) return
    const updates = new Map<TLShapeId, HighlightComment[]>()
    for (const comment of spokenComments(text, parts, end)) {
      const shape = editor.isDisposed ? undefined : editor.getShape(comment.on as TLShapeId)
      const words = comment.text.trim()
      const keep = save && !!words && getHumanId() === authorId && shape?.type === 'highlight' && !editor.getIsReadonly()
      const names = comment.passages.map(mark => passageText(editor.isDisposed ? undefined : editor.getShape(mark as TLShapeId)))
      for (const part of comment.parts) transcripts.get(part)?.finish(names, keep, comment.on)
      if (!keep || !shape) continue
      const list = updates.get(shape.id) ?? highlightComments(shape.meta)
      list.push({
        author, authorId, createdAt: comment.createdAt, text: words, rawTranscript: comment.text,
        ...(comment.passages.length > 1 ? { passages: comment.passages } : {}),
      })
      updates.set(shape.id, list)
    }
    if (!updates.size) return
    editor.markHistoryStoppingPoint('highlight comment')
    editor.updateShapes([...updates].map(([shapeId, voiceComments]) => {
      const shape = editor.getShape(shapeId)!
      return { id: shapeId, type: shape.type, meta: { ...shape.meta, voiceComments } }
    }))
  }

  // Show the new card immediately, but let the recognizer finish correcting
  // the previous card before saving its comment and transcript destination.
  const settleEarlier = () => {
    const at = segments.indexOf(firstOnCard)
    if (at > 0 && firstOnCard.start <= highlightInterimStart(applyEdit)) {
      settle(segments.splice(0, at), firstOnCard.start, true)
    }
  }

  let lastMerge: Membership | null = null
  const snapped = new Set<TLShapeId>()
  // A stroke continuing the card's last mark joins its card and comment.
  const join = (p: Pending) => {
    const last = draft.id
    const at = segments.indexOf(p.segment)
    for (const segment of segments.slice(0, at)) {
      if (segment.passages.includes(last) && !segment.passages.includes(p.id)) segment.passages = [...segment.passages, p.id]
    }
    p.segment.passages = segments[at - 1].passages
    joinCards(editor, last, p.id)
    draft.id = p.id
  }
  // Anything else starts a new card. Earlier speech is saved on the old one.
  const split = (p: Pending) => {
    // Move the card first: saving repaints it.
    firstOnCard = p.segment
    draft.id = p.id
    lastMerge = null
    showSpeech()
    settleEarlier()
  }
  const settlePending = () => {
    while (active === draft && draft.pending.length) {
      const p = draft.pending[0]
      const next = editor.getShape(p.id)
      const bounds = next && editor.getShapePageBounds(p.id)
      // The same test that keeps a dot from being matched to text.
      if (!next || (next.type === 'highlight' && next.props.isComplete && bounds && bounds.width < 5 && bounds.height < 10)) {
        draft.drop(p.id)
        continue
      }
      if (!passageSettled(next.meta) && !snapped.has(p.id)) return
      draft.pending.shift()
      const last = editor.getShape(draft.id)
      if (last && continuesPassage(last.meta, next.meta)) join(p)
      else split(p)
    }
    refresh()
  }

  const merge = (other: TLShapeId) => {
    if (draft.pending.length || draft.replacing) return
    lastMerge = joinCards(editor, other, draft.id)
    open(text.length, draft.id, highlightGroup(editor, draft.id))
    refresh()
  }
  unmergeButton.onclick = () => {
    if (!lastMerge || draft.pending.length) return
    restoreCards(editor, lastMerge)
    lastMerge = null
    open(text.length, draft.id, highlightGroup(editor, draft.id))
    refresh()
  }

  let replaced: { old: TLShapeId; next: TLShapeId } | null = null
  let shown = ''
  const refresh = () => {
    const current = editor.getShape(draft.id)
    if (!current) {
      queueMicrotask(() => { if (active === draft && !editor.getShape(draft.id)) finish(false) })
      return
    }
    if (replaced) {
      const next = editor.getShape(replaced.next)
      if (next?.type === 'highlight' && next.props.isComplete) {
        // A canceled pen gesture must not erase the mark it would have replaced.
        const { old } = replaced
        replaced = null
        queueMicrotask(() => {
          if (editor.isDisposed) return
          const shape = editor.getShape(old)
          if (shape && !highlightComments(shape.meta).length) editor.deleteShape(old)
        })
      }
    }
    if (draft.pending.some(p => {
      const shape = editor.getShape(p.id)
      return !shape || passageSettled(shape.meta) || (shape.type === 'highlight' && shape.props.isComplete)
    })) {
      queueMicrotask(settlePending)
    }
    // An undo or redo can change the card's marks while it listens. What
    // is said next goes with the marks the card now holds.
    const group = highlightGroup(editor, draft.id)
    const said = segments.at(-1)!.passages
    if (!draft.pending.length && !draft.replacing &&
      (said.length !== group.length || said.some(mark => !group.includes(mark as TLShapeId)))) {
      open(text.length, draft.id, group)
      lastMerge = null
    }
    const marks = [...group, ...draft.pending.map(p => p.id)]
    const rows = marks.map(mark => {
      const shape = editor.getShape(mark)
      const text = excerptLabel(shape)
      return { id: mark, text, context: shape && excerptContext(shape.meta, text) }
    })
    const earlier = previousCards(editor, marks)
    const signature = JSON.stringify([rows, earlier, draft.replacing, !!lastMerge, draft.pending.length])
    if (signature === shown) return
    shown = signature
    card.dataset.highlight = draft.id
    source.hidden = !sourceForStroke || draft.replacing || !!draft.pending.length || !highlightExcerpt(current.meta).hasSource
    if (source.hidden || source.dataset.mark !== draft.id) {
      source.open = false
      source.dataset.mark = draft.id
      source.replaceChildren(summary)
    }
    unmergeButton.hidden = !lastMerge
    if (draft.replacing) quote.textContent = 'Draw the correct passage to replace this mark'
    else {
      quote.replaceChildren(...rows.map(row => {
        const excerpt = document.createElement('button')
        excerpt.type = 'button'
        excerpt.className = 'highlight-voice-excerpt'
        const matched = document.createElement('strong')
        matched.textContent = row.text
        excerpt.append(row.context?.before ?? '', matched, row.context?.after ?? '')
        excerpt.title = rows.length > 1 ? 'Go to this passage' : ''
        excerpt.onclick = () => jumpToMark(editor, row.id)
        return excerpt
      }))
    }
    // Older cards sit above the newest. Pulling down scrolls back through
    // them; a repaint keeps the card being read in place.
    const reading = stack.scrollTop + stack.clientHeight < stack.scrollHeight - 1
      ? (stack.children[Math.round(stack.scrollTop / Math.max(1, stack.clientHeight))] as HTMLElement | undefined)?.dataset.highlight
      : undefined
    stack.replaceChildren(...[...earlier].reverse().map(previous => {
      const row = document.createElement('div')
      row.className = 'highlight-voice-previous'
      row.dataset.highlight = previous.id
      const label = document.createElement('span')
      label.textContent = previous.text + (previous.said ? ' · ' + previous.said : '')
      const join = document.createElement('button')
      join.type = 'button'
      join.textContent = 'Merge'
      join.title = 'Merge that highlight into this card'
      join.disabled = draft.pending.length > 0 || draft.replacing
      join.onclick = () => merge(previous.id)
      row.append(label, join)
      return row
    }))
    stack.hidden = earlier.length === 0
    const keep = reading ? [...stack.children].find(row => (row as HTMLElement).dataset.highlight === reading) as HTMLElement | undefined : undefined
    stack.scrollTop = keep ? keep.offsetTop - stack.offsetTop : stack.scrollHeight
  }

  const finish = (save: boolean) => {
    if (active !== draft) return
    active = null
    offTarget()
    offRecording()
    unwatch()
    editor.disposables.delete(dispose)
    if (dictating) releaseHighlightVoice(applyEdit)
    card.remove()
    settleEarlier()
    // Strokes still unmatched keep their own comments.
    settle(segments, text.length, save && !draft.replacing)
  }
  const dispose = () => finish(false)
  const draft: Draft = {
    id, editor, card, dictating, finish, replacing: false, pending: [],
    replace(next) {
      // Wrong passage redraws the last stroke only.
      const last = draft.pending.at(-1)
      const old = last ? last.id : draft.id
      replaced = { old, next }
      draft.replacing = false
      if (last) last.id = next
      else draft.id = next
      for (const segment of segments) {
        segment.passages = segment.passages.map(mark => mark === old ? next : mark)
        if (segment.on === old) segment.on = next
      }
      const group = editor.getShape(old)?.meta.highlightGroup
      const shape = editor.getShape(next)
      if (group !== undefined && shape) editor.updateShape({ id: next, type: shape.type, meta: { ...shape.meta, highlightGroup: group } })
      done.disabled = false
      refresh()
    },
    extend(next) {
      draft.pending.push({ id: next, segment: open(text.length, next, [next]) })
      refresh()
    },
    snapped(mark) {
      snapped.add(mark)
      settlePending()
    },
    drop(gone) {
      const at = draft.pending.findIndex(p => p.id === gone)
      if (at < 0) return
      const [p] = draft.pending.splice(at, 1)
      const before = segments[segments.indexOf(p.segment) - 1]
      p.segment.passages = before.passages
      p.segment.on = before.on
      refresh()
    },
  }
  active = draft
  const unwatch = react('voice-highlight-card', refresh)
  const offTarget = onVoiceTargetChange(() => { if (dictating && !ownsHighlightVoice(applyEdit)) finish(true) })
  const offRecording = onRecordingChange(() => { if (isRecording() !== dictating) finish(true) })
  editor.disposables.add(dispose)
  done.onclick = () => {
    done.disabled = redraw.disabled = true
    if (!dictating || !submitWhenVoiceFinal(() => finish(true))) finish(true)
  }
  cancel.onclick = dispose
  redraw.onclick = () => {
    draft.replacing = true
    done.disabled = true
    refresh()
  }
  if (dictating) setVoiceAccumulator({
    label: 'Highlight', highlight: sink, applyEdit, getCursor: () => text.length,
  })
}
