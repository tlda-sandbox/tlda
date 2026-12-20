// Apple can render the Unicode diagonal arrows as full-color emoji.
export function FleetDiagonalArrow({ restore = false }: { restore?: boolean }) {
  return (
    <svg width="1em" height="1em" viewBox="0 0 16 16" fill="none" stroke="currentColor"
      strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
      style={{ verticalAlign: 'middle', pointerEvents: 'none' }}>
      <path d="M3 13 13 3M5 3h8v8" transform={restore ? 'rotate(180 8 8)' : undefined} />
    </svg>
  )
}
