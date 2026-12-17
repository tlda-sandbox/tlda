import type { Editor, TLShapeId } from 'tldraw'
import type { ReaderLeanName } from './readerHost'
import { showNavigateToast } from './navigateToast'
import { paperLeanEntryBounds } from '../paperLeanJump'
import { dispatchManagedAnnotationViewerRequest } from '../wm/annotation-viewer-surface'
import type { ManagedSurfaceOwner } from '../wm/managed-surfaces'

export async function previewLeanDeclaration(mainEditor: Editor, shapeId: TLShapeId,
  { target, label, link, frame: iframe }: Omit<ReaderLeanName, 'frame'> & { frame?: HTMLIFrameElement },
  clicked: boolean, owner: ManagedSurfaceOwner | null, docView?: EventTarget) {
  const onError = (message: string) => showNavigateToast(mainEditor, shapeId, message)
  if (!owner?.userId || !owner.deviceId) {
    onError(`Paper ⇄ Lean could not show ${label} at ${new Date().toISOString()}: this viewer's identity is not ready.`)
    return
  }
  const local = link.getBoundingClientRect()
  const frameScale = link.ownerDocument === window.document || !iframe?.offsetWidth ? 1 : iframe.getBoundingClientRect().width / iframe.offsetWidth
  const origin = !iframe || link.ownerDocument === window.document ? { left: 0, top: 0 } : iframe.getBoundingClientRect()
  const chipRect = {
    left: origin.left + local.left * frameScale, top: origin.top + local.top * frameScale,
    right: origin.left + local.right * frameScale, bottom: origin.top + local.bottom * frameScale,
    width: local.width * frameScale, height: local.height * frameScale,
  }
  const entry = await paperLeanEntryBounds(mainEditor, target, label, onError)
  if (!entry) return
  const leanNotation = docView ? undefined : link.dataset.leanNotation
  const request = {
    surfaceKey: `${shapeId}:paper-lean:${target}:${label}`,
    bounds: entry.bounds,
    shapeIds: [entry.shapeId],
    label: entry.title,
    leanNotation,
    leanDeclaration: true,
    // A name inside an opened viewer replaces what it shows; its
    // Back steps back over the hop.
    hop: !!docView || !!iframe?.closest('.annotation-viewer'),
    // A click opens it to read; only resting on a name previews it.
    // Opened unpinned, a clicked name closed itself 0.3 s later.
    pinned: clicked,
    chipRect,
    owner,
    source: `${shapeId}:paper-lean`,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  }
  dispatchManagedAnnotationViewerRequest(request, docView)
}
