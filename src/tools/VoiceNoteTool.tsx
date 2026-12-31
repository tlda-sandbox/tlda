/**
 * VoiceNoteTool — placement StateNode for voice notes.
 *
 * Entered programmatically after the voice note button is tapped.
 * A real math-note shape is created immediately and follows the cursor while
 * recording. The note is what dictation writes to from the start, so tapping to
 * place it changes nothing about where a word being spoken goes.
 * On tap: the shape is committed in place. On ESC: shape is deleted.
 */
import { StateNode, createShapeId, type TLShapeId, type TLShapePartial, type JsonObject } from 'tldraw'
import { noteSourceAnchorMeta } from '../noteSourceAnchor'
import { clearVoiceAccumulator, setVoiceAccumulator } from '../voice.mjs'
import { log } from '../logger'
import { getPref } from '../preferences'

let _stopRecording: (() => void) | null = null
let _finishPlacement: (() => void) | null = null

export function setStopRecordingCallback(fn: (() => void) | null) {
  _stopRecording = fn
}

export function setFinishPlacementCallback(fn: (() => void) | null) {
  _finishPlacement = fn
}

// A6 paper width in canvas units — wide enough to read, small enough to drag
const NOTE_W = 300

export class VoiceNoteTool extends StateNode {
  static override id = 'voice-note'

  private _shapeId: TLShapeId | null = null
  private _applyEdit: ((from: number, to: number, insert: string) => void) | null = null

  private _stopWriting() {
    if (this._applyEdit) clearVoiceAccumulator(this._applyEdit)
    this._applyEdit = null
  }

  // info.initialPoint (page coords) seeds the ghost when there's no cursor to
  // start from — the touch button passes a point just left of itself. Mouse
  // entry passes nothing and uses the live cursor position.
  override onEnter = (info?: { initialPoint?: { x: number; y: number } }) => {
    const { editor } = this
    editor.markHistoryStoppingPoint('voice note')
    const point = info?.initialPoint ?? editor.inputs.currentPagePoint
    const id = createShapeId()
    this._shapeId = id
    editor.createShape({
      id,
      type: 'math-note' as any,
      x: point.x - NOTE_W / 2,
      y: point.y - 10,
      props: { w: NOTE_W, h: 50, text: '', color: getPref('voice-note-color'), autoSize: true, collapsed: false },
      meta: { createdAt: Date.now() } as Partial<JsonObject>,
    })
    // One edit, computed by voice.mjs, spliced into the note's text. Choosing a
    // new destination also clears what an earlier note left in the buffer.
    const text = () => ((editor.getShape(id) as any)?.props?.text as string) || ''
    this._applyEdit = (from, to, insert) => {
      const cur = text()
      const f = Math.max(0, Math.min(from, cur.length))
      const t = Math.max(f, Math.min(to, cur.length))
      editor.updateShape({ id, type: 'math-note' as any, props: { text: cur.slice(0, f) + insert + cur.slice(t) } })
    }
    setVoiceAccumulator({
      applyEdit: this._applyEdit,
      getCursor: () => text().length,
      getCharBefore: () => text().slice(-1),
      label: 'note',
    })
  }

  override onPointerMove = () => {
    if (!this._shapeId) return
    const { editor } = this
    const point = editor.inputs.currentPagePoint
    editor.updateShape({
      id: this._shapeId,
      type: 'math-note' as any,
      x: point.x - NOTE_W / 2,
      y: point.y - 10,
    })
  }

  override onPointerDown = () => {
    // No-op: let pointer flow to pointerUp for commit
  }

  override onPointerUp = async () => {
    if (!this._shapeId) return
    const { editor } = this
    const id = this._shapeId
    const point = { ...editor.inputs.currentPagePoint }

    // Resolve the anchor before committing, the way MathNoteTool does, so the
    // note is never written without one. This used to be attached afterwards by
    // an unawaited promise: nothing retried it, nothing observed it, and its
    // catch only logged — so a note whose resolve never settled stayed
    // unanchored for good, silently. Anchoring on the commit point rather than
    // the creation point is deliberate: the note follows the cursor while
    // recording, so where it lands is what it is about.
    const anchorMeta = await noteSourceAnchorMeta(editor, point.x, point.y)

    // Commit shape at current position — always expanded so the user can
    // immediately read and edit what was recorded
    const transcript = ((editor.getShape(id) as any)?.props?.text as string) || ''
    editor.updateShape({
      id,
      type: 'math-note',
      x: point.x - NOTE_W / 2,
      y: point.y - 10,
      props: { collapsed: false },
      meta: { voiceNote: true, rawTranscript: transcript, ...anchorMeta } as Partial<JsonObject>,
    } as unknown as TLShapePartial)

    log.debug('voice', 'VoiceNoteTool committed', { transcriptLen: transcript.length })
    this._shapeId = null
    // Finish placement without stopping the recorder. The note stays the voice
    // accumulator, so continued speech appends into it until another target is
    // chosen.
    this._applyEdit = null
    if (_finishPlacement) { _finishPlacement(); _finishPlacement = null }
    editor.setCurrentTool('select')
    editor.setSelectedShapes([])
  }

  // The canvas is told of Escape as a cancel, never as a key. Pencil gestures and
  // panels cancel too, and those must not throw away what was said.
  override onCancel = () => {
    if (!this.editor.inputs.keys.has('Escape')) return
    this._stopWriting()
    if (_stopRecording) { _stopRecording(); _stopRecording = null }
    _finishPlacement = null
    // ESC cancels — delete the shape (nothing was committed)
    if (this._shapeId) {
      this.editor.deleteShape(this._shapeId)
      this._shapeId = null
    }
    this.editor.setCurrentTool('select')
  }

  override onExit = () => {
    if (this._shapeId) {
      const shape = this.editor.getShape(this._shapeId)
      const props = shape?.props as { text?: unknown } | undefined
      const text = typeof props?.text === 'string' ? props.text : ''
      if (text.trim() === '') this.editor.deleteShape(this._shapeId)
    }
    this._stopWriting()
    this._shapeId = null
  }
}
