import { useEffect, useRef } from 'react'
import { onCameraLink } from '../useYjsSync'
import { getRole } from '../viewerRole'
import { getCameraLinked } from '../cameraLink'
import type { Editor } from 'tldraw'

/** Longer than a move takes to be drawn, and than the next one takes to come. */
const FOLLOWING_MS = 400

export function useCameraLink(editorRef: React.MutableRefObject<Editor | null>, isPresentation: boolean) {
  const suppressBroadcastRef = useRef(false)
  const broadcastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    let following: ReturnType<typeof setTimeout> | undefined
    const stop = onCameraLink((signal) => {
      const editor = editorRef.current
      if (!editor) return
      if (!getCameraLinked()) return
      // Presentation: only viewers follow by default
      if (isPresentation && getRole() !== 'viewer') return
      // On its way there this one says nothing: it would take whoever is still
      // moving back to where they were. A reader who moves it leads at once.
      suppressBroadcastRef.current = true
      if (broadcastTimerRef.current) clearTimeout(broadcastTimerRef.current)
      editor.setCamera({ x: signal.x, y: signal.y, z: signal.z }, { animation: { duration: 80 } })
      clearTimeout(following)
      following = setTimeout(() => { suppressBroadcastRef.current = false }, FOLLOWING_MS)
    })
    const lead = () => { suppressBroadcastRef.current = false }
    for (const type of ['wheel', 'pointerdown', 'keydown']) window.addEventListener(type, lead, { capture: true, passive: true })
    return () => {
      stop()
      clearTimeout(following)
      for (const type of ['wheel', 'pointerdown', 'keydown']) window.removeEventListener(type, lead, { capture: true })
    }
  }, [isPresentation])

  return { suppressBroadcastRef, broadcastTimerRef }
}
