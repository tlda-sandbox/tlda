import { useCallback, useEffect, useRef } from 'react'
import { broadcastCamera, cameraSentAt, onCameraLink } from '../useYjsSync'
import { getRole } from '../viewerRole'
import { getCameraLinked } from '../cameraLink'
import type { Editor, TLEventInfo } from 'tldraw'

/**
 * Linked cameras go where one reader takes them. A view that is following, or
 * that the app has just fitted to the screen, says nothing, however long that
 * takes on a slow device: it would take whoever is moving back to where they
 * were. It leads (`lead`) once its own reader touches it or opens something. A
 * presentation has a presenter, whose view leads from the start.
 */
export function useCameraLink(editorRef: React.MutableRefObject<Editor | null>, editorMounted: number, isPresentation: boolean) {
  const suppressBroadcastRef = useRef(!isPresentation)
  const broadcastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lead = useCallback(() => { suppressBroadcastRef.current = false }, [])

  useEffect(() => onCameraLink((signal) => {
    const editor = editorRef.current
    if (!editor) return
    if (!getCameraLinked()) return
    // Presentation: only viewers follow by default
    if (isPresentation && getRole() !== 'viewer') return
    // Two who move at once would each take the other's place, and stay apart. The
    // later move stands for both: here it was this one, which they may not take
    // for the later if their clock is ahead, so it is said again.
    if (!suppressBroadcastRef.current && signal.timestamp < cameraSentAt && Date.now() - cameraSentAt < 1000) {
      const { x, y, z } = editor.getCamera()
      broadcastCamera(x, y, z)
      return
    }
    suppressBroadcastRef.current = true
    if (broadcastTimerRef.current) clearTimeout(broadcastTimerRef.current)
    editor.setCamera({ x: signal.x, y: signal.y, z: signal.z }, { animation: { duration: 80 } })
  }), [isPresentation])

  useEffect(() => {
    const editor = editorRef.current
    const types = ['wheel', 'pointerdown', 'touchstart', 'keydown']
    for (const type of types) window.addEventListener(type, lead, { capture: true, passive: true })
    // A wheel or a pinch over a page in a frame of its own comes only through the editor.
    const onEvent = (event: TLEventInfo) => { if (event.type === 'wheel' || event.type === 'pinch') lead() }
    // A press in one comes as a message (server/lib/html-injector.mjs).
    const onMessage = ({ data }: MessageEvent) => { if (data?.type === 'tlda-pointerdown') lead() }
    window.addEventListener('message', onMessage)
    editor?.on('event', onEvent)
    return () => {
      for (const type of types) window.removeEventListener(type, lead, { capture: true })
      window.removeEventListener('message', onMessage)
      editor?.off('event', onEvent)
    }
  }, [lead, editorRef, editorMounted])

  return { suppressBroadcastRef, broadcastTimerRef, lead }
}
