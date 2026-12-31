/** How the Edits column shows a change, and the switch for it over the column. Saved with the reader's settings. */
import { useSyncExternalStore } from 'react'
import { getPref, setPref, subscribePref } from '../preferences'

export function useEditsMarks() {
  return useSyncExternalStore(subscribePref, () => getPref('edits-marks'))
}

const WAYS = [['highlight', 'Highlight changes'], ['cross-out', 'Cross out']] as const

/** `narrow`: one button saying what it is now, where there is no room for both. */
export function EditsMarksSwitch({ narrow = false }: { narrow?: boolean }) {
  const marks = useEditsMarks()
  if (narrow) {
    const crossed = marks === 'cross-out'
    return (
      <div className="column-lane-marks">
        <button type="button" aria-pressed="true" aria-label={`Changes are ${crossed ? 'crossed out' : 'highlighted'}. Press to change`} onPointerDown={event => event.stopPropagation()} onClick={() => setPref('edits-marks', crossed ? 'highlight' : 'cross-out')}>{crossed ? 'Cross out' : 'Highlight'}</button>
      </div>
    )
  }
  return (
    <div className="column-lane-marks" role="group" aria-label="How changes are shown">
      {WAYS.map(([way, label]) => (
        <button key={way} type="button" aria-pressed={marks === way} onPointerDown={event => event.stopPropagation()} onClick={() => setPref('edits-marks', way)}>{label}</button>
      ))}
    </div>
  )
}
