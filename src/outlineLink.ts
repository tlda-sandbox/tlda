import { outlineLinkTarget } from '../shared/outline-link.mjs'
import { openLibraryLink, whenCanvasReady } from './libraryLink'
import { isMyFleetShape } from './shapes/fleet-ownership'
import { getHudEditor } from './wm/editor-host-bridge'
import { visibleSourceEditor, type SourceJump } from './sourceEditorJump'
import { dispatchAnnotationViewerSurfaceRequest } from './wm/annotation-viewer-surface'
import { getDeviceId, getHumanId, whenDeviceReady } from './fleet/fleet-data.mjs'

export type OutlineLinkTarget = NonNullable<ReturnType<typeof outlineLinkTarget>> & Pick<NonNullable<SourceJump['outline']>, 'reading'>

/**
 * An outline is the source editor's. The one on screen goes to it, and the
 * canvas's Back returns; with none, the annotation viewer holds one.
 */
export async function openOutline({ project, file: named, section, depth, reading }: OutlineLinkTarget) {
  const file = section ? named : await import('./shapes/source-editor-outline-file').then(mod => mod.outlineFile(project, named, reading)).catch(() => named)
  const target = { file, line: 1, outline: { section, depth, reading } }
  const editor = visibleSourceEditor(project)
  if (editor?.outline) return editor.outline(target)
  const query = new URLSearchParams({ project, outline: file, ...(section && { section }), ...(depth && { depth: String(depth) }) })
  const x = window.innerWidth / 2, y = window.innerHeight / 2
  dispatchAnnotationViewerSurfaceRequest({
    surfaceKey: `outline:${project}:${file}:${section ?? ''}`,
    bounds: { x: 0, y: 0, w: 1, h: 1 }, label: file, pinned: true, centerOnAnchor: true,
    chipRect: { left: x, right: x, top: y, bottom: y, width: 0, height: 0 },
    owner: { userId: getHumanId() || 'outline-link', deviceId: getDeviceId() || 'outline-link' }, viewport: { w: window.innerWidth, h: window.innerHeight },
    frame: { mode: 'source', href: '/?' + query, project, target },
  })
}

/** Open the outline or Library link an in-app link names, here, without leaving the page. */
export function openOutlineLink(href: string): boolean {
  if (openLibraryLink(href)) return true
  const target = outlineLinkTarget(href, window.location.href)
  if (target) void openOutline(target)
  return !!target
}

let openedFromLocation = false
/** A page opened on an outline link shows that outline over its project, once. */
export async function openOutlineFromLocation() {
  const target = outlineLinkTarget(window.location.href, window.location.href)
  if (!target || openedFromLocation) return
  openedFromLocation = true
  // The editor signs its edits with whoever opened it.
  await Promise.race([whenDeviceReady(), new Promise(resolve => window.setTimeout(resolve, 3000))])
  await whenCanvasReady()
  // An editor left open is on its way. It takes the outline, not the viewer.
  const coming = getHudEditor()?.getCurrentPageShapes().some(shape => String(shape.type) === 'fleet-source-editor' && isMyFleetShape(shape))
  for (let waited = 0; coming && waited < 3000 && !visibleSourceEditor(target.project)?.outline; waited += 100) {
    await new Promise(resolve => window.setTimeout(resolve, 100))
  }
  await openOutline(target)
}
