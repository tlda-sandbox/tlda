/**
 * Quiet chevron button that folds/unfolds a named book part on the front-page
 * index without triggering the part row's own click (open page) or swipe gesture.
 */
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'

export interface BookPartFoldButtonProps {
  partKey: string
  partTitle: string
  expanded: boolean
  onToggle: (partKey: string) => void
}

export function BookPartFoldButton({
  partKey,
  partTitle,
  expanded,
  onToggle,
}: BookPartFoldButtonProps) {
  const label = `${expanded ? 'Fold' : 'Unfold'} ${partTitle}`
  const stopPointer = (event: ReactPointerEvent<HTMLButtonElement>) => {
    event.stopPropagation()
  }
  const onClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation()
    onToggle(partKey)
  }
  return (
    <button
      type="button"
      className="book-container-fold book-part-fold-button"
      data-book-part-fold={partKey}
      aria-expanded={expanded}
      aria-label={label}
      title={label}
      onPointerDown={stopPointer}
      onClick={onClick}
    >{expanded ? '▾' : '▸'}</button>
  )
}
