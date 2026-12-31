import { useEffect, useState, useSyncExternalStore } from 'react'
import { DATABASE_HTTP } from '../activeConfig'
import { useFleetIdentity } from '../fleet-data-adapter'
import { connectCall, getCall, myCallIdentity, pauseTranscript, resumeTranscript, subscribeCall, type CallState } from './callConnection'
import { getLiveSession, joinLiveSession, leaveLiveSession, probeLiveSessionConfig, subscribeLiveSession, toggleCamera, toggleMute } from './liveSession'
import { CameraIcon, MicrophoneIcon, MoreIcon, MutedMark, PageIcon } from './CallIcons'
import { CameraMenu } from './CameraMenu'
import { getCallMics, subscribeCallMics } from './callMics'
import { namesOf, transcriptLabel } from './callWords'
import { useMenu } from './useMenu'
import './CallButton.css'

type Meeting = { id: string, startedAt: number, endedAt: number | null, names: string[], key: string }

/** Lets whoever has it read this one call: an agent, or your own other device. */
const sharedUrl = ({ id, key }: Meeting) => new URL(`${DATABASE_HTTP}/api/calls/${id}/transcript.md?key=${encodeURIComponent(key)}`, window.location.href).href
const transcriptUrl = (id: string) => `${DATABASE_HTTP}/api/calls/${id}/transcript.md?render=1`

/**
 * The call, in one place on every page. It keeps to its corner: what it says
 * grows to the left, over the page, and nothing else moves.
 */
export function CallButton() {
  const session = useSyncExternalStore(subscribeLiveSession, getLiveSession)
  const call = useSyncExternalStore(subscribeCall, getCall)
  const mics = useSyncExternalStore(subscribeCallMics, getCallMics)
  const { id: humanId } = useFleetIdentity()
  const { root, open, close, toggle } = useMenu<'transcript' | 'camera'>()

  useEffect(() => { void probeLiveSessionConfig() }, [])
  useEffect(() => { if (session.configured) connectCall() }, [session.configured])
  if (!session.configured) return null

  const identity = humanId ? myCallIdentity() : null
  const elsewhere = !session.intent && call.people.some(person => person.identity === identity)
  const there = call.people.filter(person => person.identity !== identity)
  const others = there.map(person => person.name)
  const connected = session.intent && session.status === 'connected'
  const label = transcriptLabel(call)
  const mine = call.people.find(person => person.identity === identity)?.trouble

  return (
    <div ref={root} className={`call-button${session.intent || call.people.length ? ' call-button--live' : ''}`} role="group" aria-label="Call">
      {connected ? (
        <>
          <span className="call-button-who">
            {there.length ? there.map(({ identity, name }, i) => (
              <span key={identity} className={mics.get(identity)?.speaking ? 'is-speaking' : undefined}>
                {i > 0 && ', '}{name}{mics.get(identity)?.muted && <MutedMark />}
              </span>
            )) : 'Nobody else yet'}
          </span>
          <button type="button" className={`call-button-transcript call-button-transcript--${call.connected ? label === 'Transcript on' ? 'on' : call.transcript === 'paused' ? 'paused' : 'failing' : 'failing'}`}
            aria-expanded={open === 'transcript'} title={mine || call.trouble || label} onClick={() => toggle('transcript')}>
            <i aria-hidden="true" /><span>{call.connected ? label : 'Transcript waiting'}</span>
          </button>
          <button type="button" className={`call-button-icon call-button-mic${session.muteIntent ? ' is-off' : ''}`} aria-pressed={!session.muteIntent}
            aria-label={session.muteIntent ? 'Unmute' : 'Mute'} title={session.muteIntent ? 'Unmute' : 'Mute'} onClick={toggleMute}>
            <MicrophoneIcon off={session.muteIntent} />
          </button>
          <button type="button" className={`call-button-icon${session.cameraIntent ? '' : ' is-off'}`} aria-pressed={session.cameraIntent}
            aria-label={session.cameraIntent ? 'Turn camera off' : 'Turn camera on'} title={session.cameraIntent ? 'Turn camera off' : 'Turn camera on'} onClick={toggleCamera}>
            <CameraIcon off={!session.cameraIntent} />
          </button>
          <button type="button" className="call-button-more" aria-label="Which camera" title="Which camera" aria-haspopup="menu" aria-expanded={open === 'camera'} onClick={() => toggle('camera')}><MoreIcon /></button>
          <button type="button" className="call-button-word" onClick={() => { close(); leaveLiveSession() }}>Leave</button>
        </>
      ) : session.intent ? (
        <>
          <span className="call-button-who" role="status">Joining…</span>
          <button type="button" className="call-button-word" onClick={leaveLiveSession}>Leave</button>
        </>
      ) : (
        <>
          {session.status === 'error'
            ? <span className="call-button-who" role="status" title={session.error ?? undefined}>Couldn’t join</span>
            : elsewhere
              ? <span className="call-button-who" role="status">You’re in the call in another tab</span>
              : others.length > 0 && <span className="call-button-who" role="status">{namesOf(others)} {new Set(others).size > 1 ? 'are' : 'is'} in a call</span>}
          <button type="button" className="call-button-icon" aria-label="Transcripts" title="Transcripts of calls" aria-expanded={open === 'transcript'} onClick={() => toggle('transcript')}><PageIcon /></button>
          <button type="button" className="call-button-word" onClick={() => { close(); joinLiveSession() }}>
            {elsewhere ? 'Move here' : session.status === 'error' ? 'Try again' : others.length ? 'Join' : 'Call'}
          </button>
        </>
      )}
      {open === 'camera' && connected && <CameraMenu close={close} />}
      {open === 'transcript' && <TranscriptMenu call={call} inCall={connected} mine={mine ?? null} />}
    </div>
  )
}

function TranscriptMenu({ call, inCall, mine }: { call: CallState, inCall: boolean, mine: string | null }) {
  const [meetings, setMeetings] = useState<Meeting[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const share = (meeting: Meeting) => {
    navigator.clipboard.writeText(sharedUrl(meeting)).then(() => setCopied(meeting.id), reason => setError(`The link wasn’t copied: ${reason instanceof Error ? reason.message : reason}`))
  }
  useEffect(() => {
    let live = true
    fetch(`${DATABASE_HTTP}/api/calls`)
      .then(async response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.json() })
      .then(body => { if (live) setMeetings(body.meetings) }, reason => { if (live) setError(`The list of transcripts didn’t load: ${reason.message}`) })
    return () => { live = false }
  }, [call.meeting])
  const paused = call.transcript === 'paused'
  const now = meetings?.find(meeting => meeting.id === call.meeting)
  const past = meetings?.filter(meeting => meeting.id !== call.meeting) ?? []
  return (
    <div className="call-menu">
      {inCall && (mine || call.trouble) && <p>{mine || call.trouble}</p>}
      {inCall && call.transcript !== 'off' && (
        <button type="button" onClick={paused ? resumeTranscript : pauseTranscript}>{paused ? 'Resume' : 'Pause'} transcript for everyone</button>
      )}
      {now && <TranscriptRow meeting={now} label="This call’s transcript" copied={copied === now.id} share={share} />}
      {past.length > 0 && <h2>Earlier calls</h2>}
      {past.map(meeting => (
        <TranscriptRow key={meeting.id} meeting={meeting} copied={copied === meeting.id} share={share}
          label={new Date(meeting.startedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} names={namesOf(meeting.names)} />
      ))}
      {error ? <p>{error}</p> : meetings && !meetings.length && <p>None yet from this browser.</p>}
      {meetings && meetings.length > 0 && <p>Copy link: Anyone with this link can read this call.</p>}
      <p>Calls are written down. Only the people in a call can read its transcript, and an agent if one of them sends it there.</p>
    </div>
  )
}

function TranscriptRow({ meeting, label, names, copied, share }: { meeting: Meeting, label: string, names?: string, copied: boolean, share: (meeting: Meeting) => void }) {
  return (
    <div className="call-menu-row">
      <a href={transcriptUrl(meeting.id)} target="_blank" rel="noopener">{label}{names && <span>{names}</span>}</a>
      <button type="button" onClick={() => share(meeting)}>{copied ? 'Copied' : 'Copy link'}</button>
    </div>
  )
}
