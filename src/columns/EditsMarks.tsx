/** How the Edits column shows a change, and the switch for it over the column. Saved with the reader's settings. */
import { useSyncExternalStore } from 'react'
import { getPref, setPref, subscribePref } from '../preferences'

export function useEditsMarks() {
  return useSyncExternalStore(subscribePref, () => getPref('edits-marks'))
}

const WAYS = [['highlight', 'Highlight changes'], ['cross-out', 'Cross out']] as const

export function EditsMarksSwitch() {
  const marks = useEditsMarks()
  return (
    <div className="column-lane-marks" role="group" aria-label="How changes are shown">
      {WAYS.map(([way, label]) => (
        <button key={way} type="button" aria-pressed={marks === way} onPointerDown={event => event.stopPropagation()} onClick={() => setPref('edits-marks', way)}>{label}</button>
      ))}
    </div>
  )
}
