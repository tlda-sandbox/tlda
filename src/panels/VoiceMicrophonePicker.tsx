import { useEffect, useState, useSyncExternalStore } from 'react'
// @ts-ignore — vanilla JS module
import { chooseVoiceInput, preferredVoiceInput, subscribeVoiceInput, voiceDetails, voiceInputObservation } from '../voice.mjs'
import {
  playbackSuppressionObservation,
  retryPlaybackSuppression,
  setSuppressPlayback,
  subscribeMicAudioPolicy,
} from '../micAudioPolicy'
import {
  getLiveCollaboratorAudioState,
  setIncludeCollaborators,
  subscribeLiveCollaboratorAudio,
} from '../livekit/liveCollaboratorAudio'

export function VoiceMicrophonePicker({ browserManaged }: { browserManaged: boolean }) {
  const [selected, setSelected] = useState(preferredVoiceInput)
  const [capture, setCapture] = useState(voiceInputObservation)
  const [suppression, setSuppression] = useState(playbackSuppressionObservation)
  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([])
  const [access, setAccess] = useState('')
  const [details, setDetails] = useState('')
  const collaborators = useSyncExternalStore(
    subscribeLiveCollaboratorAudio,
    getLiveCollaboratorAudioState,
    getLiveCollaboratorAudioState,
  )

  useEffect(() => {
    const media = navigator.mediaDevices
    let revision = 0
    async function refresh() {
      const turn = ++revision
      setSelected(preferredVoiceInput())
      setCapture(voiceInputObservation())
      setSuppression(playbackSuppressionObservation())
      try {
        const devices = await media.enumerateDevices()
        if (turn !== revision) return
        // "default" follows system routing. It is represented by the first option.
        const exposed = devices.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default')
        setInputs(exposed)
        if (exposed.length) {
          setAccess('')
          return
        }
        let permission
        try { permission = (await navigator.permissions.query({ name: 'microphone' as PermissionName })).state } catch {}
        if (turn !== revision) return
        setAccess(permission === 'denied' ? 'Microphone permission denied.' : permission === 'granted'
          ? 'The browser lists no individual microphones.' : 'Start dictation to grant microphone access.')
      } catch {
        if (turn !== revision) return
        setInputs([])
        setAccess('The browser could not list microphones.')
      }
    }
    void refresh()
    const unsubscribeVoice = subscribeVoiceInput(refresh)
    const unsubscribePolicy = subscribeMicAudioPolicy(() => {
      setSuppression(playbackSuppressionObservation())
    })
    media?.addEventListener('devicechange', refresh)
    window.addEventListener('focus', refresh)
    window.addEventListener('storage', refresh)
    return () => {
      revision++
      unsubscribeVoice()
      unsubscribePolicy()
      media?.removeEventListener('devicechange', refresh)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('storage', refresh)
    }
  }, [])

  const active = capture.active
  const activeName = active && (active.label || inputs.find(d => d.deviceId === active.id)?.label || 'Browser did not report a name')
  const includedNames = collaborators.participants.map(p => (p.muted ? `${p.participantName} (muted)` : p.participantName))

  return <div className="prefs-microphone-group">
    <select aria-label="Dictation microphone" className="prefs-select prefs-microphone-select" value={selected} disabled={browserManaged && !selected} onChange={e => chooseVoiceInput(e.target.value)}>
      <option value="">System default</option>
      {selected && !inputs.some(d => d.deviceId === selected) && <option value={selected}>Saved microphone (not listed)</option>}
      {inputs.map((d, i) => <option key={d.deviceId} value={d.deviceId} disabled={browserManaged}>{d.label || `Microphone ${i + 1}`}</option>)}
    </select>

    <div className="prefs-microphone-option">
      <label className="prefs-check prefs-microphone-toggle">
        <input
          type="checkbox"
          checked={suppression.requested}
          onChange={e => setSuppressPlayback(e.target.checked)}
        />
        <span>Suppress all computer audio</span>
      </label>
      <div className="prefs-hint prefs-microphone-helper">
        Reduce TV, spoken output, and other computer playback picked up by your mic.
      </div>
      <div role="status" className="prefs-section-summary prefs-microphone-substatus prefs-microphone-suppression-status">
        <div>
          Processing · {suppression.headline}
          {suppression.blockedReason === 'permission-denied' && (
            <>
              {' '}
              <button
                type="button"
                className="prefs-inline-btn"
                onClick={() => retryPlaybackSuppression()}
              >
                Retry
              </button>
            </>
          )}
        </div>
        {suppression.detail && <div>{suppression.detail}</div>}
        {suppression.savedForTabOnly && <div>Suppression preference saved for this tab only.</div>}
        {browserManaged && suppression.requested && (
          <div>Browser dictation uses its own mic pipeline; full suppression applies to Deepgram, recordings, and LiveKit calls.</div>
        )}
      </div>
    </div>

    {collaborators.inRoom && (
      <div className="prefs-microphone-option prefs-microphone-collaborators">
        <label className="prefs-check prefs-microphone-toggle">
          <input
            type="checkbox"
            checked={collaborators.includeCollaborators}
            onChange={e => setIncludeCollaborators(e.target.checked)}
          />
          <span>Include collaborators</span>
        </label>
        <div className="prefs-hint prefs-microphone-helper">
          With Deepgram and voice on, include each LiveKit speaker in the project transcript.
          This also includes their audio in recordings without muting the call.
        </div>
        <div role="status" className="prefs-section-summary prefs-microphone-substatus prefs-microphone-collaborators-status">
          {collaborators.includeCollaborators ? (
            includedNames.length > 0
              ? <div>Included ({includedNames.length}) · {includedNames.join(', ')}</div>
              : <div>Included · Waiting for collaborators with audio in this room.</div>
          ) : (
            <div>Recording input · Microphone only</div>
          )}
          {collaborators.savedForTabOnly && <div>Collaborator selection saved for this tab only.</div>}
        </div>
      </div>
    )}

    <div className="prefs-section-summary">While the mic is on, everyone who can read the project can read your speech in Project → Voice transcript, including speech sent to “nowhere”. Turn the mic off to stop.</div>
    <div role="status" className="prefs-section-summary prefs-microphone-status">
      {browserManaged
        ? <div>Browser dictation uses System default and cannot report the active input.{selected && ' Choose System default or use Deepgram with your saved microphone.'}</div>
        : <div>Active input · {activeName || 'None'}</div>}
      {!browserManaged && capture.active && <div>Changes apply to the next dictation.</div>}
      {capture.savedForTabOnly && <div>Saved for this tab only.</div>}
      {capture.fallback && <div>{capture.fallback}</div>}
      {capture.error && <div>{capture.error}</div>}
      {!browserManaged && access && <div>{access}</div>}
    </div>
    <details className="prefs-section-summary" onToggle={e => setDetails(e.currentTarget.open ? voiceDetails() : '')}>
      <summary>Voice details</summary>
      <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{details}</div>
    </details>
  </div>
}
