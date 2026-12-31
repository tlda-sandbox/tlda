import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { DATABASE_HTTP } from '../activeConfig'
import { useFleetIdentity } from '../fleet-data-adapter'
import { connectCall, getCall, pauseTranscript, resumeTranscript, subscribeCall, type CallState } from './callConnection'
import { getLiveSession, joinLiveSession, leaveLiveSession, probeLiveSessionConfig, subscribeLiveSession, toggleCamera, toggleMute } from './liveSession'
import { callIdentity } from './callIdentity'
import './CallButton.css'

type Meeting = { id: string, startedAt: number, endedAt: number | null, names: string[] }

const transcriptUrl = (id: string) => `${DATABASE_HTTP}/api/calls/${id}/transcript.md?render=1`

/** "Robin", "Robin and Wren", "Robin, Wren and Finch". */
export function namesOf(names: readonly string[]) {
  const all = [...new Set(names)]
  return all.length < 2 ? all[0] ?? '' : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`
}

export function transcriptLabel({ transcript, pausedBy, people }: Pick<CallState, 'transcript' | 'pausedBy' | 'people'>) {
  if (transcript === 'off') return 'No transcript'
  if (transcript === 'paused') return pausedBy ? `Transcript paused by ${pausedBy}` : 'Transcript paused'
  if (transcript === 'failing') return 'Transcript not working'
  const missing = people.filter(person => person.trouble).map(person => person.name)
  return missing.length ? `Transcript is missing ${namesOf(missing)}` : 'Transcript on'
}

/**
 * The call, in one place on every page. It keeps to its corner: what it says
 * grows to the left, over the page, and nothing else moves.
 */
export function CallButton() {
  const session = useSyncExternalStore(subscribeLiveSession, getLiveSession)
  const call = useSyncExternalStore(subscribeCall, getCall)
  const { id: humanId } = useFleetIdentity()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)

  useEffect(() => { void probeLiveSessionConfig() }, [])
  useEffect(() => { if (session.configured) connectCall() }, [session.configured])
  useEffect(() => {
    if (!open) return
    const away = (event: Event) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    window.addEventListener('pointerdown', away, true)
    window.addEventListener('keydown', escape)
    return () => { window.removeEventListener('pointerdown', away, true); window.removeEventListener('keydown', escape) }
  }, [open])

  if (!session.configured) return null

  const identity = humanId ? callIdentity() : null
  const elsewhere = !session.intent && call.people.some(person => person.identity === identity)
  const others = call.people.filter(person => person.identity !== identity).map(person => person.name)
  const connected = session.intent && session.status === 'connected'
  const label = transcriptLabel(call)
  const mine = call.people.find(person => person.identity === identity)?.trouble

  return (
    <div ref={root} className={`call-button${session.intent || call.people.length ? ' call-button--live' : ''}`} role="group" aria-label="Call">
      {connected ? (
        <>
          <span className="call-button-who" role="status">{others.length ? namesOf(others) : 'Nobody else yet'}</span>
          <button type="button" className={`call-button-transcript call-button-transcript--${call.connected ? label === 'Transcript on' ? 'on' : call.transcript === 'paused' ? 'paused' : 'failing' : 'failing'}`}
            aria-expanded={open} title={mine || call.trouble || label} onClick={() => setOpen(!open)}>
            <i aria-hidden="true" /><span>{call.connected ? label : 'Transcript waiting'}</span>
          </button>
          <button type="button" className={`call-button-icon${session.muteIntent ? ' is-off' : ''}`} aria-pressed={!session.muteIntent}
            aria-label={session.muteIntent ? 'Unmute' : 'Mute'} title={session.muteIntent ? 'Unmute' : 'Mute'} onClick={toggleMute}>
            <MicrophoneIcon off={session.muteIntent} />
          </button>
          <button type="button" className={`call-button-icon${session.cameraIntent ? '' : ' is-off'}`} aria-pressed={session.cameraIntent}
            aria-label={session.cameraIntent ? 'Turn camera off' : 'Turn camera on'} title={session.cameraIntent ? 'Turn camera off' : 'Turn camera on'} onClick={toggleCamera}>
            <CameraIcon off={!session.cameraIntent} />
          </button>
          <button type="button" className="call-button-word" onClick={() => { setOpen(false); leaveLiveSession() }}>Leave</button>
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
          <button type="button" className="call-button-icon" aria-label="Transcripts" title="Transcripts of calls" aria-expanded={open} onClick={() => setOpen(!open)}><PageIcon /></button>
          <button type="button" className="call-button-word" onClick={() => { setOpen(false); joinLiveSession() }}>
            {elsewhere ? 'Move here' : session.status === 'error' ? 'Try again' : others.length ? 'Join' : 'Call'}
          </button>
        </>
      )}
      {open && <TranscriptMenu call={call} inCall={connected} mine={mine ?? null} />}
    </div>
  )
}

function TranscriptMenu({ call, inCall, mine }: { call: CallState, inCall: boolean, mine: string | null }) {
  const [meetings, setMeetings] = useState<Meeting[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    fetch(`${DATABASE_HTTP}/api/calls`)
      .then(async response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.json() })
      .then(body => { if (live) setMeetings(body.meetings) }, reason => { if (live) setError(`The list of transcripts didn’t load: ${reason.message}`) })
    return () => { live = false }
  }, [call.meeting])
  const paused = call.transcript === 'paused'
  const past = meetings?.filter(meeting => meeting.id !== call.meeting) ?? []
  return (
    <div className="call-button-menu">
      {inCall && (mine || call.trouble) && <p>{mine || call.trouble}</p>}
      {inCall && call.transcript !== 'off' && (
        <button type="button" onClick={paused ? resumeTranscript : pauseTranscript}>{paused ? 'Resume' : 'Pause'} transcript for everyone</button>
      )}
      {call.meeting && <a href={transcriptUrl(call.meeting)} target="_blank" rel="noopener">This call’s transcript</a>}
      {past.length > 0 && <h2>Earlier calls</h2>}
      {past.map(meeting => (
        <a key={meeting.id} href={transcriptUrl(meeting.id)} target="_blank" rel="noopener">
          {new Date(meeting.startedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
          <span>{namesOf(meeting.names)}</span>
        </a>
      ))}
      {error ? <p>{error}</p> : meetings && !meetings.length && !call.meeting && <p>No calls yet.</p>}
      <p>Calls are written down. Everyone who can open this tlda can read them.</p>
    </div>
  )
}

const icon = { viewBox: '0 0 24 24', width: 18, height: 18, fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const
const MicrophoneIcon = ({ off }: { off: boolean }) => <svg {...icon}><rect x="9" y="3.5" width="6" height="11" rx="3" /><path d="M5.8 11.5a6.2 6.2 0 0 0 12.4 0M12 17.7v2.8" />{off && <path d="M4.5 4.5l15 15" />}</svg>
const CameraIcon = ({ off }: { off: boolean }) => <svg {...icon}><rect x="3.5" y="7" width="11.5" height="10" rx="2.2" /><path d="m15 10.5 5-2.7v8.4l-5-2.7" />{off && <path d="M4.5 4.5l15 15" />}</svg>
const PageIcon = () => <svg {...icon}><path d="M6.5 3.5h7.5l4 4v13H6.5z" /><path d="M9.5 11h5.5M9.5 14h5.5M9.5 17h3.5" /></svg>
