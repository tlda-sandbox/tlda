/**
 * People whose cameras are linked see what the others open beside the paper.
 *
 * An old version and Show diff's marks are only in the tab that opened them.
 * With linked cameras that would take the other person to an empty place, so
 * what is open goes with the camera, and their tab opens it for itself, at the
 * same height. It closes when it is closed there, or when either unlinks. A
 * tab showing somebody else's says nothing about it, so nothing is echoed back,
 * and a tab with nothing open says so only when it has just closed something.
 * Somebody who links, or reloads linked, asks, and is told at once.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Editor } from 'tldraw'
import { getCameraLinked, subscribeCameraLinked } from '../cameraLink'
import { viewSettled } from '../columns/fitBeside'
import { askWhatIsBeside, broadcastCamera, onAskedWhatIsBeside, onCameraLink, setLinkedBeside, type LinkedBeside } from '../useYjsSync'

export function useLinkedBeside({ editorRef, editorMounted, own, mirrored, mirror, diffVisible, toggleDiff, mayLead, mayFollow }: {
  editorRef: React.MutableRefObject<Editor | null>
  editorMounted: number
  /** The version this reader opened: null for none, undefined while showing somebody else's. */
  own: Omit<LinkedBeside, 'diff'> | null | undefined
  /** Whether the version showing is somebody else's. */
  mirrored: boolean
  mirror: (version: Omit<LinkedBeside, 'diff'> | null) => void
  diffVisible: boolean
  toggleDiff: () => void
  mayLead: () => boolean
  mayFollow: () => boolean
}) {
  const linked = useSyncExternalStore(subscribeCameraLinked, getCameraLinked)
  const now = useRef({ own, mirror, diffVisible, mayFollow, mayLead })
  now.current = { own, mirror, diffVisible, mayFollow, mayLead }
  const [theirDiff, setTheirDiff] = useState(false)
  // Whether the others were last told of something open here.
  const told = useRef(false)

  useEffect(() => {
    setLinkedBeside(() => {
      const { own, diffVisible } = now.current
      if (own && getCameraLinked()) return { ...own, diff: diffVisible }
      return own !== undefined && told.current ? null : undefined
    })
    return () => setLinkedBeside(() => undefined)
  }, [])

  useEffect(() => onCameraLink(signal => {
    if (signal.beside === undefined || !getCameraLinked() || !now.current.mayFollow()) return
    setTheirDiff(!!signal.beside?.diff)
    now.current.mirror(signal.beside)
  }), [])

  useEffect(() => onAskedWhatIsBeside(() => {
    const editor = editorRef.current
    if (!editor || !getCameraLinked() || !now.current.own || !now.current.mayLead()) return
    const { x, y, z } = editor.getCamera()
    broadcastCamera(x, y, z)
  }), [editorRef])

  useEffect(() => {
    const editor = editorRef.current
    if (!linked || !editorMounted || !editor || !now.current.mayFollow()) return
    let gone = false
    void viewSettled(editor).then(() => { if (!gone && !now.current.own) askWhatIsBeside() })
    return () => { gone = true }
  }, [linked, editorMounted, editorRef])

  // What opens, moves or closes here is told without waiting for the camera to move.
  const tell = JSON.stringify([own?.hash, own && Math.round(own.y), diffVisible])
  useEffect(() => {
    const editor = editorRef.current
    if (!editor || !now.current.mayLead()) return
    if (linked ? !now.current.own && !told.current : !told.current) return
    const timer = setTimeout(() => {
      const { x, y, z } = editor.getCamera()
      broadcastCamera(x, y, z)
      told.current = linked && !!now.current.own
    }, 60)
    return () => clearTimeout(timer)
  }, [linked, tell, editorRef])

  useEffect(() => { if (!linked) now.current.mirror(null) }, [linked])

  const differs = mirrored && linked && theirDiff !== diffVisible
  useEffect(() => { if (differs) toggleDiff() }, [differs, toggleDiff])
}
