import { STORE_HTTP } from './activeConfig'
import { resolveBrowserEditorActor } from '../shared/browser-editor-actor.mjs'
import { outlineLinkTarget } from '../shared/outline-link.mjs'
import { openTexOutline } from './TexOutlineView'
import { openLibraryLink } from './libraryLink'
import { getDeviceId, getHumanId, whenDeviceReady } from './fleet/fleet-data.mjs'

export type OutlineLinkTarget = NonNullable<ReturnType<typeof outlineLinkTarget>>

export function openOutline(target: OutlineLinkTarget) {
  openTexOutline({
    endpoint: `${STORE_HTTP.replace(/\/$/, '')}/api/projects/${encodeURIComponent(target.project)}/tex-outline`,
    file: target.file, section: target.section, depth: target.depth,
    editedBy: resolveBrowserEditorActor({ search: window.location.search, fallback: getHumanId() || getDeviceId() || 'outline-link' }),
  })
}

/** Open the outline or Library link an in-app link names, here, without leaving the page. */
export function openOutlineLink(href: string): boolean {
  if (openLibraryLink(href)) return true
  const target = outlineLinkTarget(href, window.location.href)
  if (target) openOutline(target)
  return !!target
}

let openedFromLocation = false
/** A page opened on an outline link shows that outline over its project, once. */
export async function openOutlineFromLocation() {
  const target = outlineLinkTarget(window.location.href, window.location.href)
  if (!target || openedFromLocation) return
  openedFromLocation = true
  // A TeX outline's commit is signed by whoever opened it.
  await Promise.race([whenDeviceReady(), new Promise(resolve => window.setTimeout(resolve, 3000))])
  openOutline(target)
}
