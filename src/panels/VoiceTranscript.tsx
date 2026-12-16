import { useSyncExternalStore } from 'react'
import { getHumanId, subscribe } from '../fleet/fleet-data.mjs'
import { clearTranscript, readTranscript, subscribeTranscript, transcriptStorageError } from '../voiceTranscript'
import { isClassroomSurface } from '../classroom/classroomSurface'
import { isClassroomDocumentWorkspace } from '../classroom/classroomDocumentWorkspace'

function subscribeIdentity(notify: () => void) {
  return subscribe('identity', null, notify)
}

export function VoiceTranscript() {
  const human = useSyncExternalStore(subscribeIdentity, getHumanId, () => '')
  const owner = human && !isClassroomSurface() && !isClassroomDocumentWorkspace(window.location.search) ? human : ''
  const text = useSyncExternalStore(subscribeTranscript, () => readTranscript(owner), () => '')
  if (!owner) return null
  const download = () => {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([text + '\n'], { type: 'text/markdown;charset=utf-8' }))
    link.download = 'voice-transcript.md'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }
  return <details className="voice-transcript" onKeyDown={e => e.stopPropagation()}>
    <summary>Voice transcript</summary>
    <div>Voice keeps a Markdown transcript in this tab, even between destinations. Choose “nowhere” to pause it. Download before closing the tab.</div>
    {transcriptStorageError() && <div role="alert">{transcriptStorageError()}</div>}
    <textarea readOnly rows={9} aria-label="Voice transcript in Markdown" value={text} placeholder="No speech yet" />
    <button disabled={!text} type="button" onClick={download}>Download Markdown</button>
    <button disabled={!text} type="button" onClick={() => {
      if (confirm('Clear the voice transcript from this tab?')) clearTranscript(owner)
    }}>Clear</button>
  </details>
}
