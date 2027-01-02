import { useContext, useRef, useState, useSyncExternalStore } from 'react'
import { appShellIsStale, checkAppShellFreshness, subscribeAppShellFreshness } from './appShellFreshness'
import { hasWaitingFleetWrites } from './fleet/fleet-data.mjs'
import { getLiveSession, subscribeLiveSession } from './livekit/liveSession'
import { PanelContext, ProjectContext } from './PanelContext'
import { getRecorderState, subscribeRecorder } from './recording/recorder'
import { hasUnsettledSourceEditor } from './sourceEditorJump'
import { getStickySession, subscribeStickySession } from './sticky/stickySession'
import { confirmComposerDraftsForReload, rememberComposerCursorForReload } from './stores/composerDraftStore'
import { recoverySnapshotStore } from './tailscale/sessionSnapshot'
import { getActiveVoiceTextarea, isRecording, onRecordingChange } from './voice.mjs'

function recordingOrCallActive() {
  const call = getLiveSession()
  const recorder = getRecorderState()
  return call.intent || call.status === 'connected' || isRecording() ||
    recorder.requested || recorder.status !== 'idle' || getStickySession().status !== 'idle'
}

// A scheduled change of address must honor the same unsent-work checks
// as reloading an old app shell, even during a debounced last keystroke.
if (typeof window !== 'undefined') {
  window.addEventListener('tlda-before-address-change', event => {
    if (recordingOrCallActive() || hasWaitingFleetWrites() || hasUnsettledSourceEditor() ||
        !confirmComposerDraftsForReload()) event.preventDefault()
  })
}

function subscribeToAudioActivity(listener: () => void) {
  const stopCall = subscribeLiveSession(listener)
  const stopDictation = onRecordingChange(listener)
  const stopRecorder = subscribeRecorder(listener)
  const stopSticky = subscribeStickySession(listener)
  return () => { stopCall(); stopDictation(); stopRecorder(); stopSticky() }
}

export function NewVersionNotice() {
  const stale = useSyncExternalStore(subscribeAppShellFreshness, appShellIsStale)
  const audioActive = useSyncExternalStore(subscribeToAudioActivity, recordingOrCallActive)
  const canvasState = useContext(PanelContext)?.canvasReloadState
  const projectName = useContext(ProjectContext)?.projectName
  const [failure, setFailure] = useState('')
  const [checking, setChecking] = useState(false)
  const checkingRef = useRef(false)

  if (!stale || audioActive) return null

  const reload = async () => {
    if (checkingRef.current || recordingOrCallActive()) return
    checkingRef.current = true
    setChecking(true)
    setFailure('')
    const href = window.location.href
    try {
      const freshness = await checkAppShellFreshness('new-version-click')
      if (freshness.status === 'check-failed' || canvasState?.().connected === false) {
        setFailure("Not connected, so this hasn't reloaded")
        return
      }
      if (!appShellIsStale()) return
      const initialCanvas = canvasState?.()
      if (initialCanvas?.settlingAfterReconnect) {
        setFailure("The canvas is still settling after reconnecting, so this hasn't reloaded")
        return
      }
      const settleMs = initialCanvas?.settleMs ?? 0
      if (settleMs) await new Promise<void>(resolve => window.setTimeout(resolve, settleMs))
      if (window.location.href !== href || recordingOrCallActive()) return
      const canvas = canvasState?.()
      if (canvas && !canvas.connected) {
        setFailure("Not connected, so this hasn't reloaded")
        return
      }
      if (canvas?.settlingAfterReconnect) {
        setFailure("The canvas is still settling after reconnecting, so this hasn't reloaded")
        return
      }
      if (canvas && (canvas.pointing || canvas.settleMs > 0)) {
        setFailure("A canvas edit is still in progress, so this hasn't reloaded")
        return
      }
      // The source editor already keeps a private recovery draft. Leave its
      // normal write boundary alone if we cannot confirm the editor is settled.
      const hasSourceDraft = projectName && Object.values(recoverySnapshotStore.getSnapshot().sourceDrafts)
        .some(draft => draft.project === projectName)
      if (hasSourceDraft || hasUnsettledSourceEditor()) {
        setFailure("You have an edit that isn't published, so this hasn't reloaded")
        return
      }
      if (hasWaitingFleetWrites()) {
        setFailure("A send is still pending, so this hasn't reloaded")
        return
      }
      const focused = document.activeElement
      const composer = focused instanceof HTMLTextAreaElement ? focused : getActiveVoiceTextarea()
      if (!confirmComposerDraftsForReload() || !rememberComposerCursorForReload(composer?.isConnected ? composer : null)) {
        setFailure("Couldn't save your draft, so this hasn't reloaded")
        return
      }
      window.location.reload()
    } catch {
      setFailure("Couldn't save your draft, so this hasn't reloaded")
    } finally {
      checkingRef.current = false
      setChecking(false)
    }
  }

  // Keep the composer's focus without cancelling the tap that triggers click on iOS.
  return <button
    type="button"
    className={`new-version-notice${projectName ? ' new-version-notice--document' : ''}`}
    title="Reload to get it"
    aria-busy={checking || undefined}
    disabled={checking}
    onPointerDown={event => event.stopPropagation()}
    onMouseDown={event => event.preventDefault()}
    onClick={event => {
      event.stopPropagation()
      void reload()
    }}
  ><span aria-live="polite">{failure || 'New version'}</span></button>
}
