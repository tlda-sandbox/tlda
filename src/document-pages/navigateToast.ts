import type { Editor, TLShapeId } from 'tldraw'

let navigateToast: HTMLDivElement | null = null
let navigateToastTimer: ReturnType<typeof setTimeout> | null = null

/**
 * Say a dead navigation on the surface, next to the shape it started from.
 * A `tlda-navigate` that matches nothing used to end in a console warning,
 * which is a log-only error: the click visibly does nothing and the reader
 * cannot tell a broken app from a link with nowhere to go. Returns how to take
 * it away before its time.
 */
export function showNavigateToast(editor: Editor, shapeId: TLShapeId, message: string, ms = 4500): () => void {
  try {
    if (navigateToastTimer) clearTimeout(navigateToastTimer)
    navigateToastTimer = null
    if (navigateToast) { navigateToast.remove(); navigateToast = null }
    const bounds = editor.getShapePageBounds(shapeId)
    const screen = bounds
      ? editor.pageToScreen({ x: bounds.maxX, y: bounds.minY })
      : { x: window.innerWidth / 2, y: 80 }
    const toast = document.createElement('div')
    toast.setAttribute('role', 'status')
    toast.textContent = message
    Object.assign(toast.style, {
      position: 'fixed',
      left: `${Math.max(8, Math.min(screen.x - 320, window.innerWidth - 340))}px`,
      top: `${Math.max(screen.y + 8, 8)}px`,
      maxWidth: '320px',
      padding: '8px 12px',
      background: 'rgba(20, 20, 24, 0.92)',
      color: '#fff',
      fontSize: '12px',
      lineHeight: '1.4',
      borderRadius: '6px',
      zIndex: '99999',
      pointerEvents: 'none',
      fontFamily: 'system-ui, sans-serif',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
    })
    document.body.appendChild(toast)
    navigateToast = toast
    const dismiss = () => {
      if (navigateToast !== toast) return
      if (navigateToastTimer) clearTimeout(navigateToastTimer)
      toast.remove()
      navigateToast = null
      navigateToastTimer = null
    }
    navigateToastTimer = setTimeout(dismiss, ms)
    return dismiss
  } catch {
    // A toast that cannot mount must never break the navigation it reports on.
    return () => {}
  }
}
