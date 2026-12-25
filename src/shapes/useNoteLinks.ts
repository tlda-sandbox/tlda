import { useCallback, useContext, useEffect, useRef } from 'react'
import { stopEventPropagation, type Editor, type TLShapeId } from 'tldraw'
import type { AnchorDocument } from '../annotationSourceAnchor'
import { ProjectContext } from '../PanelContext'
import { linkifyArrowRefs, linkifyAtRefs, linkifyLeanPairs, type LabelRegionInfo } from '../docLinks'
import { PDF_HEIGHT } from '../layoutConstants'
import { SYNCTEX_VIEWBOX_OFFSET } from '../synctexAnchor'
import { SPATIAL_MAP_ZOOM, SPATIAL_MID_ZOOM } from '../spatialDocumentWorld'
// @ts-ignore — vanilla JS module
import { getHumanId, getDeviceId, isDeviceReady } from '../fleet/fleet-data.mjs'
import {
  dispatchManagedAnnotationViewerHide,
  dispatchManagedAnnotationViewerRequest,
} from '../wm/annotation-viewer-surface'
import { bindPreviewEyes, eyeOpenDelayMs, insertPreviewEyes } from '../previewEye'

function currentManagedSurfaceOwner() {
  if (!isDeviceReady()) return { userId: '', deviceId: '' }
  return { userId: getHumanId(), deviceId: getDeviceId() }
}

function managedViewportSize() {
  return {
    w: typeof window === 'undefined' ? 1200 : window.innerWidth,
    h: typeof window === 'undefined' ? 800 : window.innerHeight,
  }
}

type Note = { id: TLShapeId; meta?: Record<string, unknown> }
type InboxOrigin = { editor: Editor; id: TLShapeId }

export function linkifyNote(html: string, shape: Note, labelRegions: Record<string, LabelRegionInfo>) {
  // Before the paper's arrow links, which would take `lean:` names as
  // unresolved paper labels.
  html = linkifyLeanPairs(html, String(shape.meta?.friendly_name || shape.meta?.authorName || shape.meta?.authorId || 'an unnamed reader'))
  if (Object.keys(labelRegions).length > 0) {
    html = linkifyArrowRefs(html, labelRegions)
    html = linkifyAtRefs(html, labelRegions)
  }
  return html
}

/**
 * A note's `[->lean:…]` link followed: the passage is where the note's source
 * anchor resolves now (the note itself may have been dragged aside), and the
 * column's entry comes level with it (paperLeanJump.ts).
 */
async function followLeanPair(
  editor: Editor,
  shape: Note,
  doc: { projectName: string; format?: AnchorDocument['format']; pages: AnchorDocument['pages'] },
  label: string,
  inbox?: InboxOrigin,
) {
  const [{ alignPaperLeanEntryWithPassage }, { showNavigateToast }, { resolveAnnotationSourceAnchor }] = await Promise.all([
    import('../paperLeanJump'), import('../document-pages/navigateToast'), import('../annotationSourceAnchor'),
  ])
  const toast = (message: string) => showNavigateToast(inbox?.editor ?? editor, inbox?.id ?? shape.id, message)
  const anchor = shape.meta?.sourceAnchor as Parameters<typeof resolveAnnotationSourceAnchor>[2] | undefined
  if (!anchor) {
    toast(`This note is not anchored to a passage, so ${label} has nowhere to come beside (note ${shape.id}, at ${new Date().toISOString()}).`)
    return
  }
  const at = await resolveAnnotationSourceAnchor(editor, { name: doc.projectName, format: doc.format, pages: doc.pages }, anchor).catch(() => null)
  if (!at?.anchored) {
    const where = 'file' in anchor && anchor.file ? `${anchor.file}${'line' in anchor && anchor.line ? `:${anchor.line}` : ''}` : 'its source'
    toast(`The passage this note is anchored to (${where}) does not resolve in the current build${at && !at.anchored ? ` (${at.reason})` : ''}, so ${label} was not moved (at ${new Date().toISOString()}).`)
    return
  }
  await alignPaperLeanEntryWithPassage(editor, {
    label, passage: { y: at.canvasY }, onError: toast,
    inbox: inbox ? { minimumZoom: editor.getZoomLevel() <= SPATIAL_MAP_ZOOM ? SPATIAL_MID_ZOOM : undefined } : undefined,
  })
}

export function useNoteLinks(editor: Editor, shape: Note, contentEl: HTMLDivElement | null, inbox?: InboxOrigin) {
  const pageDoc = useContext(ProjectContext)
  // [->label] doc-links: the card they open, and their click.
  const docLinkHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // The place a paper link names, in a card: the preview, or pinned when
  // the reader asked for it (a click on the eye or on the link's words).
  const openDocLinkCard = useCallback((target: HTMLElement, pinned: boolean, delayMs: number) => {
      if (!pageDoc) return
      if (target.classList.contains('doc-link-unresolved') || target.classList.contains('lean-pair-link')) return
      if (docLinkHoverTimerRef.current) clearTimeout(docLinkHoverTimerRef.current)
      docLinkHoverTimerRef.current = setTimeout(() => {
        const page = parseInt(target.dataset.refPage || '')
        const yTop = parseFloat(target.dataset.refYTop || '')
        if (isNaN(page) || !pageDoc) return
        const pageIdx = page - 1
        if (pageIdx < 0 || pageIdx >= pageDoc.pages.length) return
        const pageBounds = pageDoc.pages[pageIdx].bounds
        const REGION_H = pageBounds.height * 0.3
        let cy: number
        if (!isNaN(yTop)) {
          const scale = pageBounds.height / PDF_HEIGHT
          // The build measures from inside the page's top margin.
          cy = pageBounds.y + (yTop + SYNCTEX_VIEWBOX_OFFSET) * scale
        } else {
          cy = pageBounds.y + pageBounds.height / 2
        }
        const bounds = { x: pageBounds.x, y: cy - REGION_H / 2, w: pageBounds.width, h: REGION_H }
        const chipRect = target.getBoundingClientRect()
        const label = target.textContent?.trim() || `p.${page}`
        dispatchManagedAnnotationViewerRequest({
          surfaceKey: `${shape.id}:math-note-doc-link:${label}:${page}:${isNaN(yTop) ? 'page' : yTop}`,
          bounds,
          shapeIds: [],
          label,
          chipRect: { left: chipRect.left, top: chipRect.top, right: chipRect.right, bottom: chipRect.bottom, width: chipRect.width, height: chipRect.height },
          owner: currentManagedSurfaceOwner(),
          source: `${shape.id}:doc-link:${target.dataset.refValue || label}`,
          viewport: managedViewportSize(),
          pinned,
        })
      }, delayMs)
  }, [pageDoc, shape.id])

  const handleDocLinkClick = useCallback((e: React.MouseEvent) => {
    const target = (e.target as HTMLElement).closest('.doc-link') as HTMLElement | null
    if (!target || !pageDoc) return
    const leanPair = target.dataset.leanPair
    if (leanPair) {
      e.stopPropagation()
      void followLeanPair(editor, shape, pageDoc, leanPair, inbox)
      return
    }
    if (target.classList.contains('doc-link-unresolved')) return
    // The place it names, pinned in a card, as a click on its eye opens it.
    e.stopPropagation()
    openDocLinkCard(target, true, 0)
  }, [pageDoc, editor, shape, openDocLinkCard, inbox])

  // A focused Lean pairing follows on Enter or Space, as a link does.
  const handleContentKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    const link = (e.target as HTMLElement).closest<HTMLElement>('.lean-pair-link, .doc-link:not(.doc-link-unresolved)')
    if (!link) return
    e.preventDefault()
    stopEventPropagation(e)
    handleDocLinkClick({ target: link, stopPropagation: () => {} } as unknown as React.MouseEvent)
  }, [handleDocLinkClick])

  const handleContentClick = useCallback((e: React.MouseEvent) => {
    // Followed on the press already (handleContentPointerDown).
    if ((e.target as HTMLElement).closest('.lean-pair-link, .doc-link:not(.doc-link-unresolved)')) return
    handleDocLinkClick(e)
  }, [handleDocLinkClick])

  // [->label] doc-links' preview eyes, on whatever content element is mounted.
  useEffect(() => {
    const el = contentEl
    if (!el) return
    // The eye before a doc-link is its preview trigger (src/previewEye.ts);
    // resting on the link's words previews nothing.
    function onMouseOut(related: Element | null) {
      if (related?.closest('.annotation-viewer')) return false
      if (docLinkHoverTimerRef.current) clearTimeout(docLinkHoverTimerRef.current)
      dispatchManagedAnnotationViewerHide()
    }
    const docLinkSelector = '.doc-link:not(.doc-link-unresolved):not(.lean-pair-link)'
    insertPreviewEyes(el, docLinkSelector)
    const eyeObserver = new MutationObserver(records => {
      for (const record of records) {
        for (const node of Array.from(record.addedNodes)) {
          if (node instanceof Element) insertPreviewEyes(node, docLinkSelector)
        }
      }
    })
    eyeObserver.observe(el, { childList: true, subtree: true })
    const unbindEyes = bindPreviewEyes(el, '.doc-link', {
      open: (link, _eye, trigger) => openDocLinkCard(link, trigger === 'click', eyeOpenDelayMs(trigger, 800)),
      close: (_link, _eye, related) => onMouseOut(related),
    })
    return () => {
      eyeObserver.disconnect()
      unbindEyes()
      if (docLinkHoverTimerRef.current) clearTimeout(docLinkHoverTimerRef.current)
    }
  }, [contentEl, openDocLinkCard])

  return { handleDocLinkClick, handleContentKeyDown, handleContentClick }
}
