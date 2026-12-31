import { useValue } from 'tldraw'
import { openingVersion } from '../openHistoryVersion'
import './ShadowHistoryOverlay.css'

/**
 * That a version asked for by a link is being got ready, or why it can't be.
 * Said from the press until the version's column can say it, over the place
 * where the version bar is or will be, so nothing on the page moves.
 */
export function VersionOpening() {
  const opening = useValue(openingVersion)
  if (!opening) return null
  if (!opening.error) return <div role="status">Getting {opening.name} ready…</div>
  return (
    <div role="alert" className="shadow-diff-notes">
      <button type="button" className="shadow-scrubber-close" onClick={() => openingVersion.set(null)} title="Close" aria-label="Close this message">×</button>
      {opening.error}
    </div>
  )
}

/** The same with no version bar open, at the height it has over the bar. */
export function VersionOpeningAlone() {
  return useValue(openingVersion) && (
    <div className="shadow-scrubber-container active shadow-scrubber-alone">
      <div className="shadow-scrubber-says"><VersionOpening /></div>
    </div>
  )
}
