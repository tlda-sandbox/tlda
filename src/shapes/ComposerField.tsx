/**
 * ComposerField — the shared composer primitive.
 *
 * One textarea + voice-target registration + touch inputMode policy + draft
 * persistence + sent-history + injectable key policy, used by both the chat
 * ChatComposer (keyPolicy='chat') and the terminal hover pane
 * (keyPolicy='terminal').
 *
 * The touch/keyboard policy lives here exactly once: the field suppresses the
 * on-screen keyboard only while voice is recording, on touch devices. Both
 * composers converge on it so a change lands once.
 *
 * Deliberately NOT shared: transport (chat message + viewer context vs PTY
 * bytes — the host owns that via onSend), traffic filter (chat-only),
 * source-line/ref attachments (chat-only), PTY controls (terminal-only,
 * via onTerminalControl), hover read-only peek (the terminal pane renders no
 * field at all when unpinned — decided at the call site, not here).
 */
import { stopEventPropagation } from 'tldraw'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
// @ts-ignore — vanilla JS module
import { setVoiceTarget, clearVoiceTarget, completeMessageSend, submitWhenVoiceFinal, isRecording, onRecordingChange, getActiveVoiceTextarea, hasActiveVoiceTarget, isVoiceAccumulatorActive, keepWordsLeftBehind } from '../voice.mjs'
import { stripPendingSpeechMark } from '../voice-pending-mark.mjs'
import { getComposerDraft, saveComposerDraft, flushComposerDraftIfUnchanged, flushAllComposerDrafts, clearComposerDraft, restoreComposerCursorAfterReload } from '../stores/composerDraftStore'
import { dictationBetween } from '../fleet/conversationalMode'

type DispatchedComposerSend = {
  accepted: true
  settlement: Promise<boolean | void>
}
export type ComposerFieldSend = (text: string, targets: string[]) => boolean | void | Promise<boolean | void | DispatchedComposerSend> | DispatchedComposerSend
export type ComposerFieldVoiceHandle = {
  sendTargets: string[]
  agentNames: Record<string, string>
  getSendTargets: () => string[]
  getAgentNames: () => Record<string, string>
  getTargetKind?: () => string
  savePendingDraft?: (before: string, text: string) => boolean
  submitCurrent: (submittedText?: string, extraDictation?: string) => boolean
  captureSubmit: () => (extraDictation?: string) => boolean
  submitAlternate?: (submittedText?: string) => boolean
}
/** Pre-send command hook (chat only, e.g. /terminal). Return true if consumed. */
export type ComposerFieldCommand = (text: string, targets: string[], ta: HTMLTextAreaElement) => boolean

/** Single touch/keyboard policy source. The on-screen keyboard is suppressed
 *  only while voice is recording on a touch device — available whenever voice
 *  is idle. Both composers use this; neither computes inputMode itself. */
export function composerInputMode(isTouchDevice: boolean, recording: boolean): 'none' | undefined {
  return isTouchDevice && recording ? 'none' : undefined
}

const composerCachedMaxHeight = new WeakMap<HTMLTextAreaElement, number>()

export function resolveComposerMaxHeight(
  ta: HTMLTextAreaElement,
  configuredMaxHeight?: number | string,
): number {
  if (typeof configuredMaxHeight === 'number' && Number.isFinite(configuredMaxHeight) && configuredMaxHeight > 0) {
    return configuredMaxHeight
  }
  if (typeof configuredMaxHeight === 'string') {
    const parsed = parseFloat(configuredMaxHeight)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  const inlineMax = parseFloat(ta.style?.maxHeight || '')
  if (Number.isFinite(inlineMax) && inlineMax > 0) return inlineMax
  const cached = composerCachedMaxHeight.get(ta)
  if (cached !== undefined) return cached
  const view = ta.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null)
  if (view && typeof view.getComputedStyle === 'function') {
    const computedMax = parseFloat(view.getComputedStyle(ta).maxHeight || '')
    if (Number.isFinite(computedMax) && computedMax > 0) {
      composerCachedMaxHeight.set(ta, computedMax)
      return computedMax
    }
  }
  return 200
}

/** Synchronize textarea vertical overflow so subpixel line-height rounding
 *  below maxHeight never paints a scrollbar; only switch to overflow-y: auto
 *  when content genuinely exceeds maxHeight. */
export function syncComposerOverflow(
  ta: HTMLTextAreaElement | null | undefined,
  configuredMaxHeight?: number | string,
  observedBorderHeight?: number,
): 'hidden' | 'auto' {
  if (!ta) return 'hidden'
  // An empty textarea never overflows; skipping layout reads avoids forced
  // synchronous layout across every mounted empty composer on mount/resize.
  if (ta.value.length === 0) {
    if (ta.style.overflowY !== 'hidden') ta.style.overflowY = 'hidden'
    return 'hidden'
  }
  const maxH = resolveComposerMaxHeight(ta, configuredMaxHeight)
  const boxH = typeof observedBorderHeight === 'number' && observedBorderHeight > 0
    ? observedBorderHeight
    : ta.offsetHeight
  const belowMaxBox = boxH > 0 && boxH < maxH - 1
  const next: 'hidden' | 'auto' = !belowMaxBox && ta.scrollHeight > maxH + 2 ? 'auto' : 'hidden'
  if (ta.style.overflowY !== next) {
    ta.style.overflowY = next
  }
  return next
}

export function ComposerField({
  sendTargets,
  agentNames,
  onSend,
  onCommand,
  onTerminalControl,
  onKeyActivity,
  onDrop,
  onDragOver,
  onPaste,
  inputRef: externalRef,
  className,
  placeholder = '',
  isTouchDevice = false,
  style,
  draftKey,
  draftFollows = false,
  voiceTargetSnapshotRef,
  onAlternateSend,
  keyPolicy,
  voiceKind = 'chat',
  submitViaVoiceFinal = true,
  onVoiceEnter,
  clearVoiceOnBlur = false,
  claimVoiceOnMount = false,
}: {
  sendTargets: string[]
  agentNames: Record<string, string>
  onSend: ComposerFieldSend
  onCommand?: ComposerFieldCommand
  /** Terminal PTY byte-sender (terminal policy only): Tab / Ctrl-C / Ctrl-D /
   *  Escape-as-byte go through here instead of submitting. */
  onTerminalControl?: (data: string) => void
  onKeyActivity?: () => void
  onDrop?: (e: React.DragEvent<HTMLTextAreaElement>) => void
  onDragOver?: (e: React.DragEvent<HTMLTextAreaElement>) => void
  onPaste?: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void
  inputRef?: React.RefObject<HTMLTextAreaElement | null>
  className?: string
  placeholder?: string
  isTouchDevice?: boolean
  style?: React.CSSProperties
  /** Identifies this composer's unsent text across unmounts — `chat:<shape.id>`,
   *  `inbox:<partnerId>`, `terminal:<agentId>`. Omit and the draft is not kept. */
  draftKey?: string
  /** When `draftKey` changes: the words stay in the field, rather than staying
   *  behind with the old key. */
  draftFollows?: boolean
  voiceTargetSnapshotRef?: React.MutableRefObject<(() => ComposerFieldVoiceHandle) | null>
  onAlternateSend?: ComposerFieldSend
  /** 'chat': message-oriented keys. 'terminal': PTY control bytes preserved,
   *  Enter carries the empty-guard, arrows walk sent-history. */
  keyPolicy: 'chat' | 'terminal'
  /** 'terminal' registers getTargetKind so the voice HUD marks the terminal
   *  glyph; 'chat' leaves the default. */
  voiceKind?: 'chat' | 'terminal'
  /** Chat defers Enter through submitWhenVoiceFinal so the dictated tail lands
   *  before send. The terminal submits directly (its long-standing behavior). */
  submitViaVoiceFinal?: boolean
  onVoiceEnter?: () => void
  /** Terminal clears its voice target on blur; chat keeps it until unmount. */
  clearVoiceOnBlur?: boolean
  /** Explicit user-initiated composer creation/pinning claims the voice target
   *  even when another composer is already mounted or voice was in <nowhere>. */
  claimVoiceOnMount?: boolean
}) {
  const localRef = useRef<HTMLTextAreaElement>(null)
  const inputRef = externalRef ?? localRef
  const draggingWithinField = useRef(false)
  useLayoutEffect(() => {
    const textarea = inputRef.current
    return () => { if (textarea) clearVoiceTarget(textarea) }
  }, [inputRef])
  useLayoutEffect(() => {
    const textarea = inputRef.current
    if (!textarea) return
    syncComposerOverflow(textarea, style?.maxHeight)
    const onNativeInput = () => {
      syncComposerOverflow(textarea, style?.maxHeight)
    }
    textarea.addEventListener('input', onNativeInput)
    const Observer =
      (textarea.ownerDocument?.defaultView as (Window & typeof globalThis) | undefined)?.ResizeObserver ??
      (typeof ResizeObserver !== 'undefined' ? ResizeObserver : undefined)
    let observer: ResizeObserver | null = null
    if (typeof Observer === 'function') {
      observer = new Observer((entries) => {
        if (textarea.value.length === 0) {
          if (textarea.style.overflowY !== 'hidden') textarea.style.overflowY = 'hidden'
          return
        }
        const entry = entries?.[0]
        const borderBox = entry?.borderBoxSize
        const observedH = Array.isArray(borderBox) ? borderBox[0]?.blockSize : undefined
        syncComposerOverflow(textarea, style?.maxHeight, observedH)
      })
      observer.observe(textarea)
    }
    return () => {
      textarea.removeEventListener('input', onNativeInput)
      observer?.disconnect()
    }
  }, [inputRef, style?.maxHeight])
  // Unsent text outlives the textarea. Anything that unmounts this component —
  // filter mode opening on a chat panel, the viewport culling shell, an inbox
  // thread switch, a terminal pane dismiss — used to destroy the only copy.
  // Restore on mount. The field stays uncontrolled: we read and set `.value`,
  // never feed it back through a `value` prop.
  //
  // Every change to the field is recorded as it happens (recordDraft, on the
  // input event voice also sends), so the store already holds the draft. The
  // way out only writes the store through. It never writes this field's value:
  // two composers can share a key (a panel shown in the HUD and maximized), and
  // a twin that was empty or stale deleted or rolled back the draft on reload.
  const shownDraftKey = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!draftKey) return
    const ta = inputRef.current
    const before = shownDraftKey.current
    shownDraftKey.current = draftKey
    if (ta && before && before !== draftKey) {
      const saved = getComposerDraft(draftKey)
      let next = saved
      if (draftFollows) {
        // The same conversation, or one that had nobody to send to: the words stay.
        next = saved && ta.value && saved !== ta.value ? `${saved}\n${ta.value}` : ta.value || saved
        clearComposerDraft(before)
        saveComposerDraft(draftKey, next)
      } else {
        // Another conversation. What was written, dictated words still on their
        // way included, stays with the agent it was for.
        if (getActiveVoiceTextarea?.() === ta) {
          setVoiceTarget(ta, voiceTargetRef.current)
          keepWordsLeftBehind((add: (text: string) => string) => {
            if (shownDraftKey.current !== before) return saveComposerDraft(before, add(getComposerDraft(before)))
            ta.value = add(ta.value)
            ta.dispatchEvent(new Event('input', { bubbles: true }))
          })
        }
        saveComposerDraft(before, stripPendingSpeechMark(ta.value))
        saveComposerDraft(draftKey, saved)
      }
      if (next !== ta.value) {
        ta.value = next
        syncComposerOverflow(ta, style?.maxHeight)
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      }
    } else if (ta && !ta.value) {
      const saved = getComposerDraft(draftKey)
      if (saved) {
        ta.value = saved
        syncComposerOverflow(ta, style?.maxHeight)
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      }
    }
    if (ta) restoreComposerCursorAfterReload(ta, draftKey)
    return () => { flushAllComposerDrafts() }
  // Only a change of key moves words; `draftFollows` says how it does.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, inputRef, style?.maxHeight])
  const [recording, setRecording] = useState(() => isRecording())
  useEffect(() => onRecordingChange(setRecording), [])
  const inputMode = composerInputMode(isTouchDevice, recording)
  // Sent-message history (ArrowUp/Down) — composer-owned.
  const sentHistoryRef = useRef<string[]>([])
  const historyIndexRef = useRef<number>(-1)
  const submitCurrentRef = useRef<(submittedText?: string, field?: HTMLTextAreaElement | null, extraDictation?: string) => boolean>(() => false)
  const submitAlternateRef = useRef<(submittedText?: string) => boolean>(() => false)
  const pendingDrafts = useRef(new Set<string | undefined>())
  const draftGeneration = useRef(0)
  const sendOwnerRef = useRef(0)
  useEffect(() => () => { sendOwnerRef.current += 1 }, [])
  const voiceTargetRef = useRef<ComposerFieldVoiceHandle>({
    sendTargets: [],
    agentNames: {},
    getSendTargets() { return this.sendTargets },
    getAgentNames() { return this.agentNames },
    submitCurrent(submittedText, extraDictation) { return submitCurrentRef.current(submittedText, undefined, extraDictation) },
    captureSubmit() {
      // The live handle follows the selected chat. A tap owns this render's
      // recipients, draft and dispatch even if the answer arrives in another.
      const submit = submitCurrentRef.current, field = inputRef.current
      return (extraDictation?: string) => submit(undefined, field, extraDictation)
    },
  })
  voiceTargetRef.current.sendTargets = sendTargets
  voiceTargetRef.current.agentNames = agentNames
  if (voiceKind === 'terminal') {
    voiceTargetRef.current.getTargetKind = () => 'terminal'
  } else {
    delete voiceTargetRef.current.getTargetKind
  }
  voiceTargetRef.current.submitAlternate = onAlternateSend
    ? (submittedText) => submitAlternateRef.current(submittedText)
    : undefined
  voiceTargetRef.current.savePendingDraft = draftKey ? (before, text) => {
    const key = shownDraftKey.current
    return key ? flushComposerDraftIfUnchanged(key, before, text) : false
  } : undefined
  if (voiceTargetSnapshotRef) {
    voiceTargetSnapshotRef.current = () => voiceTargetRef.current
  }
  const sendTargetsKey = sendTargets.join('\u0000')
  const claimedVoiceOnMountRef = useRef(false)
  useEffect(() => {
    const ta = inputRef.current
    if (!ta) return
    if (claimVoiceOnMount && !claimedVoiceOnMountRef.current) {
      claimedVoiceOnMountRef.current = true
      if (!isVoiceAccumulatorActive?.()) {
        setVoiceTarget(ta, voiceTargetRef.current)
        return
      }
    }
    if (getActiveVoiceTextarea?.() === ta) {
      setVoiceTarget(ta, voiceTargetRef.current)
      return
    }
    if (voiceKind === 'chat' && (recording || isRecording()) && !hasActiveVoiceTarget?.() && !isVoiceAccumulatorActive?.()) {
      setVoiceTarget(ta, voiceTargetRef.current)
    }
  }, [claimVoiceOnMount, voiceKind, recording, sendTargetsKey, agentNames, inputRef])

  /** Persist what is in the field right now. Called from every path that changes
   *  `.value`, including the ones that bypass the input event (Escape, history). */
  const recordDraft = (ta: HTMLTextAreaElement, skipOverflowSync = false) => {
    draftGeneration.current++
    if (draftKey) saveComposerDraft(draftKey, ta.value)
    if (!skipOverflowSync) syncComposerOverflow(ta, style?.maxHeight)
  }

  const submitCurrent = (submittedText?: string, ta = inputRef.current, extraDictation?: string) => {
    // Send can finish after this same panel has switched to someone else.
    // Use the original recipient's stored draft and leave the new field alone.
    const offscreen = () => ta !== inputRef.current || ta?.dataset.composerDraftKey !== draftKey
    const fieldValue = draftKey && offscreen() ? getComposerDraft(draftKey) : ta?.value || ''
    const mergedValue = extraDictation
      ? (() => {
          if (!ta || offscreen()) return `${fieldValue}${dictationBetween(fieldValue, extraDictation, '')}`
          const from = ta.selectionStart ?? fieldValue.length
          const to = ta.selectionEnd ?? fieldValue.length
          const before = fieldValue.slice(0, from), after = fieldValue.slice(to)
          return `${before}${dictationBetween(before, extraDictation, after)}${after}`
        })()
      : fieldValue
    const rawText = stripPendingSpeechMark(mergedValue)
    const text = keyPolicy === 'terminal' ? rawText : rawText.trim()
    if (!ta || !text.trim() || sendTargets.length === 0 || pendingDrafts.current.has(draftKey)) return false
    if (keyPolicy === 'chat' && onCommand?.(text, sendTargets, ta)) {
      syncComposerOverflow(ta, style?.maxHeight)
      return true
    }
    const sendOwner = sendOwnerRef.current
    const submittedGeneration = draftGeneration.current
    const restore = () => {
      if (sendOwnerRef.current !== sendOwner) return
      if (draftKey && offscreen()) {
        const later = getComposerDraft(draftKey)
        saveComposerDraft(draftKey, later ? `${rawText}\n${later}` : rawText)
        return
      }
      ta.value = ta.value ? `${rawText}\n${ta.value}` : rawText
      recordDraft(ta)
      syncComposerOverflow(ta, style?.maxHeight)
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const finish = (sent: boolean) => {
      // The textarea that submitted may have been replaced while transport was
      // pending. Its settlement does not own the replacement instance's draft.
      if (sendOwnerRef.current !== sendOwner) return
      pendingDrafts.current.delete(draftKey)
      if (draftKey && offscreen()) {
        if (sent) flushComposerDraftIfUnchanged(draftKey, fieldValue, '')
        return
      }
      if (!sent) {
        recordDraft(ta)
        return
      }
      // Voice may revise the field while the transport is pending. Clear only
      // the exact text this operation submitted; newer words are the next draft.
      if (ta.value === fieldValue && draftGeneration.current === submittedGeneration) {
        ta.value = ''
        if (draftKey) clearComposerDraft(draftKey)
        ta.style.height = ''
        // Clearing `.value` does not always make `field-sizing: content`
        // recompute, so force it the way the chat send does.
        ta.style.height = 'auto'
        void ta.offsetHeight
        ta.style.height = ''
        syncComposerOverflow(ta, style?.maxHeight)
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      } else {
        recordDraft(ta)
      }
      completeMessageSend(submittedText ?? text, draftKey)
      sentHistoryRef.current = [...sentHistoryRef.current, text]
      historyIndexRef.current = -1
    }
    const acceptDispatched = (dispatched: DispatchedComposerSend) => {
      finish(true)
      void dispatched.settlement.then(value => { if (value === false) restore() }, restore)
    }
    const result = onSend(text, sendTargets)
    if (result && typeof result === 'object' && 'accepted' in result && result.accepted === true) {
      acceptDispatched(result)
    } else if (result && typeof (result as Promise<boolean | void>).then === 'function') {
      pendingDrafts.current.add(draftKey)
      // A promise may resolve to the same dispatched-send shape a sync send
      // returns (the chat gate resolves dead targets via the server before it
      // can dispatch): wire its settlement exactly like the sync shape, so a
      // later transport failure still restores the text.
      void Promise.resolve(result).then(value => {
        if (value && typeof value === 'object' && 'accepted' in value && (value as DispatchedComposerSend).accepted === true) acceptDispatched(value as DispatchedComposerSend)
        else finish(value !== false)
      }, () => finish(false))
    } else {
      finish(result !== false)
    }
    return true
  }
  submitCurrentRef.current = submitCurrent

  /** What Enter calls on the chat policy. When voice has a tail on screen that
   *  Deepgram has not committed, `submitWhenVoiceFinal` takes the send and runs
   *  it once the final lands. The terminal policy submits directly. */
  const submitOnEnter = () => {
    if (submitViaVoiceFinal) {
      if (onVoiceEnter) return onVoiceEnter()
      if (submitWhenVoiceFinal(voiceTargetRef.current.captureSubmit(), { draftKey })) return
      submitCurrent()
    } else {
      submitCurrent()
    }
  }
  submitAlternateRef.current = (submittedText?: string) => {
    if (!onAlternateSend) return false
    const ta = inputRef.current
    const text = stripPendingSpeechMark(ta?.value || '').trim()
    if (!ta || !text || sendTargets.length === 0) return false
    onAlternateSend(text, sendTargets)
    ta.value = ''
    if (draftKey) clearComposerDraft(draftKey)
    ta.style.height = ''
    syncComposerOverflow(ta, style?.maxHeight)
    ta.dispatchEvent(new Event('input', { bubbles: true }))
    completeMessageSend(submittedText ?? text)
    sentHistoryRef.current = [...sentHistoryRef.current, text]
    historyIndexRef.current = -1
    return true
  }

  const walkHistory = (ta: HTMLTextAreaElement, direction: 1 | -1) => {
    const history = sentHistoryRef.current
    if (history.length === 0) return
    if (direction === 1) {
      if (historyIndexRef.current === -1 && ta.value !== '') return
      const nextIdx = historyIndexRef.current + 1
      if (nextIdx < history.length) {
        historyIndexRef.current = nextIdx
        ta.value = history[history.length - 1 - nextIdx]
        ta.setSelectionRange(ta.value.length, ta.value.length)
        recordDraft(ta)
        syncComposerOverflow(ta, style?.maxHeight)
      }
      return
    }
    if (historyIndexRef.current === -1) return
    const nextIdx = historyIndexRef.current - 1
    historyIndexRef.current = nextIdx
    if (nextIdx < 0) {
      ta.value = ''
      ta.style.height = ''
    } else {
      ta.value = history[history.length - 1 - nextIdx]
      ta.setSelectionRange(ta.value.length, ta.value.length)
    }
    recordDraft(ta)
    syncComposerOverflow(ta, style?.maxHeight)
  }

  const mergedClassName = className ? `tlda-composer-field ${className}` : 'tlda-composer-field'
  const mergedStyle = { overflowY: 'hidden' as const, ...style }

  return (
    <textarea
      ref={inputRef as any}
      className={mergedClassName}
      data-composer-draft-key={draftKey}
      placeholder={placeholder}
      rows={1}
      inputMode={inputMode}
      autoCorrect="off"
      autoCapitalize="off"
      autoComplete="off"
      spellCheck={false}
      onKeyDown={(e) => {
        stopEventPropagation(e)
        const ta = e.currentTarget
        if (keyPolicy === 'terminal') {
          onKeyActivity?.()
          if (e.key === 'Enter' && !e.shiftKey) {
            const val = ta.value
            if (val.trim() === '') {
              e.preventDefault() // suppress on empty
              return
            }
            e.preventDefault()
            submitOnEnter()
            return
          }
          if (e.key === 'c' && e.ctrlKey) {
            e.preventDefault()
            onTerminalControl?.('\x03')
            ta.value = ''
            ta.style.height = ''
            recordDraft(ta)
            return
          }
          if (e.key === 'd' && e.ctrlKey) {
            e.preventDefault()
            onTerminalControl?.('\x04')
            return
          }
          if (e.key === 'Tab') {
            e.preventDefault()
            onTerminalControl?.('\t')
            return
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault()
            walkHistory(ta, 1)
            return
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            walkHistory(ta, -1)
            return
          }
          if (e.key === 'Escape') {
            e.preventDefault()
            onTerminalControl?.('\x1b')
            return
          }
          return
        }
        if (e.key === 'Escape') {
          if (e.defaultPrevented) return // it closed something open over the chat
          e.preventDefault()
          if (ta.value !== '') {
            ta.value = ''
            ta.style.height = ''
            recordDraft(ta)
          }
          return
        }
        onKeyActivity?.()
        if (e.key === 'ArrowUp') {
          const history = sentHistoryRef.current
          if (history.length === 0) return
          if (historyIndexRef.current === -1 && ta.value !== '') return
          e.preventDefault()
          walkHistory(ta, 1)
          return
        }
        if (e.key === 'ArrowDown') {
          if (historyIndexRef.current === -1) return
          e.preventDefault()
          walkHistory(ta, -1)
          return
        }
        if (e.key === 'Enter' && !e.shiftKey) {
          const val = ta.value
          if (val.trim() === '') {
            e.preventDefault() // suppress on empty
            return
          }
          // Host command (e.g. /terminal) — consumes input without sending. The
          // command owns its own clearing, so the composer just stops here.
          if (onCommand && onCommand(val.trim(), sendTargets, ta)) {
            e.preventDefault()
            syncComposerOverflow(ta, style?.maxHeight)
            return
          }
          // Get text before cursor on current line (blank line = double-enter send,
          // trailing space = newline, otherwise send).
          const before = val.substring(0, ta.selectionStart || val.length)
          const lastNewline = before.lastIndexOf('\n')
          const lineText = before.substring(lastNewline + 1)

          if (lineText.trim() === '') {
            e.preventDefault()
            submitOnEnter()
          } else if (lineText.endsWith(' ')) {
            return
          } else {
            e.preventDefault()
            submitOnEnter()
          }
        }
      }}
      onInput={(e) => { recordDraft(e.currentTarget, true); onKeyActivity?.() }}
      onPointerDown={(e) => {
        stopEventPropagation(e)
        // Register this field as the voice target — dictated text appends here and
        // Voice supplies text; saying "send" invokes the same composer submit as Enter.
        setVoiceTarget(e.currentTarget, voiceTargetRef.current)
      }}
      onFocus={(e) => {
        stopEventPropagation(e)
        setVoiceTarget(e.currentTarget, voiceTargetRef.current)
      }}
      onBlur={clearVoiceOnBlur ? (e) => { clearVoiceTarget(e.currentTarget); e.currentTarget.style.boxShadow = '' } : undefined}
      // Claim the drop before the canvas's native bubble listener redirects it.
      onDragStartCapture={onDrop ? () => { draggingWithinField.current = true } : undefined}
      onDragEndCapture={onDrop ? () => { draggingWithinField.current = false } : undefined}
      onDropCapture={onDrop ? (e) => {
        if (draggingWithinField.current) {
          // Keep an internal selection drag from inserting a second copy.
          e.preventDefault()
          e.stopPropagation()
          draggingWithinField.current = false
          return
        }
        onDrop(e)
      } : undefined}
      onDragOver={onDragOver}
      onPaste={onPaste}
      style={mergedStyle}
    />
  )
}
