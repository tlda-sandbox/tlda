/**
 * People whose cameras are linked see what the others open beside the paper.
 *
 * An old version and Show diff's marks are only in the tab that opened them.
 * With linked cameras that would take the other person to an empty place, so
 * what is open goes with the camera, and their tab opens it for itself, at the
 * same height. It closes when it is closed there, or when either unlinks.
 *
 * Everybody linked says what they have open each time they say anything, so one
 * lost message doesn't leave it open for somebody else. "Nothing" closes only
 * what the same person had shown. A tab showing somebody else's says nothing
 * about it, so nothing is echoed back. Somebody who links, reloads linked, or
 * was cut off for a while asks, and is told at once.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Editor } from 'tldraw'
import { getCameraLinked, subscribeCameraLinked } from '../cameraLink'
import { viewSettled } from '../columns/fitBeside'
import { onBackendRecovered } from '../tailscale/connectionRecovery'
import { askWhatIsBeside, broadcastBeside, broadcastCamera, onAskedWhatIsBeside, onBeside, onCameraLink, setLinkedBeside, type LinkedBeside } from '../useYjsSync'

export function useLinkedBeside({ editorRef, editorMounted, own, mirrored, mirror, diffVisible, toggleDiff, lead, mayLead, mayFollow }: {
  editorRef: React.MutableRefObject<Editor | null>
  editorMounted: number
  /** The version this reader opened: null for none, undefined while showing somebody else's. */
  own: Omit<LinkedBeside, 'diff'> | null | undefined
  /** Whether the version showing is somebody else's. */
  mirrored: boolean
  mirror: (version: Omit<LinkedBeside, 'diff'> | null) => void
  diffVisible: boolean
  toggleDiff: () => void
  /** What this reader opened takes the others along, wherever the app puts it. */
  lead: () => void
  mayLead: () => boolean
  mayFollow: () => boolean
}) {
  const linked = useSyncExternalStore(subscribeCameraLinked, getCameraLinked)
  const now = useRef({ own, mirror, diffVisible, mayFollow, mayLead })
  now.current = { own, mirror, diffVisible, mayFollow, mayLead }
  const [theirDiff, setTheirDiff] = useState(false)
  // How many times this tab has been cut off and come back: what was said meanwhile, it didn't hear.
  const [back, setBack] = useState(0)
  useEffect(() => onBackendRecovered(() => setBack(times => times + 1)), [])
  // Whether the others may still have something open that was open here.
  const told = useRef(false)
  // Who it is that this tab shows the version of, and when each last said what they have.
  const from = useRef<string | null>(null), heard = useRef(new Map<string, number>())

  const mine = useCallback(() => {
    const { own, diffVisible } = now.current
    return own && getCameraLinked() ? { ...own, diff: diffVisible } : own === undefined ? undefined : null
  }, [])
  useEffect(() => {
    setLinkedBeside(() => getCameraLinked() ? mine() : undefined)
    return () => setLinkedBeside(() => undefined)
  }, [mine])

  useEffect(() => {
    const hear = ({ beside, viewerId, timestamp }: { beside?: LinkedBeside | null; viewerId: string; timestamp: number }) => {
      if (beside === undefined || !getCameraLinked() || !now.current.mayFollow()) return
      // It comes two ways, which can overtake each other.
      if (timestamp < (heard.current.get(viewerId) ?? 0)) return
      heard.current.set(viewerId, timestamp)
      if (!beside && viewerId !== from.current) return
      from.current = beside ? viewerId : null
      setTheirDiff(!!beside?.diff)
      now.current.mirror(beside)
    }
    const stops = [onCameraLink(hear), onBeside(hear)]
    return () => { for (const stop of stops) stop() }
  }, [])

  useEffect(() => onAskedWhatIsBeside(() => {
    const editor = editorRef.current, open = mine()
    if (!editor || open === undefined || !getCameraLinked() || !now.current.mayLead()) return
    if (!open) { void broadcastBeside(null); return }
    const { x, y, z } = editor.getCamera()
    broadcastCamera(x, y, z)
  }), [editorRef, mine])

  useEffect(() => {
    const editor = editorRef.current
    if (!linked || !editorMounted || !editor || !now.current.mayFollow()) return
    let gone = false
    void viewSettled(editor).then(() => { if (!gone && !now.current.own) askWhatIsBeside() })
    return () => { gone = true }
  }, [linked, back, editorMounted, editorRef])

  // What opens, moves or closes here is told without waiting for the camera to
  // move, and again until it has got through.
  const tell = JSON.stringify([own?.hash, own && Math.round(own.y), diffVisible])
  useEffect(() => {
    const editor = editorRef.current
    if (!editor || !now.current.mayLead()) return
    let timer: ReturnType<typeof setTimeout> | undefined, gone = false
    const say = async () => {
      const open = mine()
      if (open === undefined || (!open && !told.current)) return
      if (open) { told.current = true; const { x, y, z } = editor.getCamera(); broadcastCamera(x, y, z) }
      if (await broadcastBeside(open)) { if (!gone) told.current = !!open } else if (!gone) timer = setTimeout(say, 3000)
    }
    timer = setTimeout(say, 60)
    return () => { gone = true; clearTimeout(timer) }
  }, [linked, tell, editorRef, mine])

  useEffect(() => { if (own) lead() }, [own?.hash, lead])

  useEffect(() => { if (!linked) { from.current = null; now.current.mirror(null) } }, [linked])

  const differs = mirrored && linked && theirDiff !== diffVisible
  useEffect(() => { if (differs) toggleDiff() }, [differs, toggleDiff])
}
