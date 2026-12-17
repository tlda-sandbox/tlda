import './JumpControls.css'

interface JumpControlsProps {
  onBack?: () => void
  onCenter?: () => void
  onForward?: () => void
}

export function JumpControls({ onBack, onCenter, onForward }: JumpControlsProps) {
  return (
    <div className="jump-controls" role="group" aria-label="Jump history"
      onPointerDown={event => event.stopPropagation()}
      onPointerUp={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}>
      <button type="button" title="Back" aria-label="Back" disabled={!onBack} onClick={onBack}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M17 10H3m6-6-6 6 6 6" /></svg>
      </button>
      <button type="button" title="Recenter on this jump" aria-label="Recenter" disabled={!onCenter} onClick={onCenter}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="6.5" /><circle cx="10" cy="10" r="2.5" /></svg>
      </button>
      <button type="button" title="Forward" aria-label="Forward" disabled={!onForward} onClick={onForward}>
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 10h14m-6-6 6 6-6 6" /></svg>
      </button>
    </div>
  )
}
