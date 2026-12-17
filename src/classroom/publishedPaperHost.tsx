import { createContext, useContext, useEffect, useState } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import { HtmlPageShapeUtilBase } from '../document-pages/HtmlPageView'
import { SvgPageShapeUtilBase } from '../document-pages/SvgPageView'
import type { ReaderHost } from '../document-pages/readerHost'
import { previewLeanDeclaration } from '../document-pages/previewLeanDeclaration'
import { showNavigateToast } from '../document-pages/navigateToast'
import { hintPaperLeanEntry, alignPaperLeanEntryWithPrinted, jumpToPaperLeanEntry } from '../paperLeanJump'
import { getPaperLeanPlacement, getPaperLeanSections, isPaperLeanHidden } from '../paperLeanVisibility'
import { PAPER_LEAN_READ_WIDTH } from '../paperReadingWidth'
import { handleSvgPageLinkClick } from '../shapes/svgPageLinks'
import { paperTargetLink } from '../../shared/paper-target-link.mjs'
import { dispatchManagedAnnotationViewerHide, dispatchManagedAnnotationViewerRequest } from '../wm/annotation-viewer-surface'
import { classroomReaderHost } from './classroomReaderHost'
import { AvStickyShapeUtil } from '../shapes/AvStickyShape'

export interface PublishedPaperContent {
  leanDocView: EventTarget
  loadPage(index: number): Promise<string | undefined>
  targetOf(index: number): string
  readCrefNames(project: string, target: string): Promise<Record<string, string>>
  owner: { userId: string; deviceId: string }
  destination(anchor: string, target?: string): { shapeId: TLShapeId; bounds: { x: number; y: number; w: number; h: number } } | undefined
}

export const PublishedPaperContext = createContext<PublishedPaperContent | null>(null)

function usePaperContent() {
  const content = useContext(PublishedPaperContext)
  if (!content) throw new Error('The paper page has no published snapshot.')
  return content
}

export function openPaperReference(editor: Editor, content: PublishedPaperContent, anchor: string, title: string, target?: string, from?: Element | null) {
  const destination = content.destination(anchor, target)
  if (!destination) return false
  dispatchManagedAnnotationViewerRequest({
    surfaceKey: `paper-ref:${destination.shapeId}:${anchor}`, bounds: destination.bounds, shapeIds: [destination.shapeId],
    owner: content.owner, label: title || anchor, pinned: true, source: 'paper-reference',
    chipRect: from?.getBoundingClientRect() ?? editor.getContainer().getBoundingClientRect(),
    viewport: { w: window.innerWidth, h: window.innerHeight },
  })
  return true
}

const paperHost: ReaderHost = {
  ...classroomReaderHost,
  usePage(page) {
    const host = classroomReaderHost.usePage(page)
    const content = usePaperContent()
    const report = (message: string) => showNavigateToast(page.editor, page.shapeId, message)
    return {
      ...host,
      openLeanName: name => previewLeanDeclaration(page.editor, page.shapeId, name, true, content.owner,
        name.frame.closest('.annotation-viewer:not([data-lean-verification])') ? undefined : content.leanDocView),
      previewLeanName: (name, clicked) => previewLeanDeclaration(page.editor, page.shapeId, name, clicked, content.owner),
      hintLeanName: (target, label) => hintPaperLeanEntry(page.editor, target, label),
      reportLeanError: report,
      alignLeanWithPrinted: link => {
        void alignPaperLeanEntryWithPrinted(page.editor, { label: link.dataset.printedAt || '', target: link.dataset.printedTarget || '',
          page: Number(link.dataset.printedPage), y: Number(link.dataset.printedY), onError: report })
      },
      dismissPreview: () => dispatchManagedAnnotationViewerHide(),
      previewHovered: at => !!(at ? document.elementFromPoint(at.x, at.y)?.closest('.annotation-viewer:not([data-lean-verification])') : document.querySelector('.annotation-viewer:not([data-lean-verification]):hover')),
    }
  },
  useSvgPage(page, near) {
    const content = usePaperContent()
    const [loaded, setLoaded] = useState<{ index: number; text: string }>()
    const index = page.pageIndex
    useEffect(() => {
      if (!near) return
      let active = true
      void content.loadPage(index).then(text => {
        if (active && text) setLoaded({ index, text })
      })
      return () => { active = false }
    }, [content, index, near])
    return {
      text: loaded?.index === index ? loaded.text : undefined, readCrefNames: content.readCrefNames, tints: [], overlay: null,
      openCitation: (target, label, point, link) => {
        const { editor, shapeId } = page
        const placement = getPaperLeanPlacement(editor)
        const viewport = editor.getViewportPageBounds()
        const first = getPaperLeanSections(editor)[0]
        const column = first && editor.getShapePageBounds(first.shapeId)
        const paper = editor.getShapePageBounds(shapeId)
        // A column to the left can be fully readable with no room at all on the right.
        const fitsLeft = column && paper && column.minX >= viewport.minX && column.maxX <= Math.min(paper.minX, viewport.maxX)
        if (!placement || isPaperLeanHidden(editor) || (!fitsLeft && viewport.maxX < placement.minimumX() + PAPER_LEAN_READ_WIDTH)) {
          void previewLeanDeclaration(editor, shapeId, { target, label, link }, true, content.owner)
          return
        }
        void jumpToPaperLeanEntry(editor, {
          target, label, paperShapeId: shapeId, paperOffsetX: point.x, paperOffsetY: point.y,
          onError: message => showNavigateToast(editor, shapeId, message),
        })
      },
      followClick: event => {
        const from = event.target instanceof Element ? event.target : null
        handleSvgPageLinkClick(event, (anchor, label, target = content.targetOf(index)) => openPaperReference(page.editor, content, anchor, label, target, from),
          href => {
            const link = paperTargetLink(href)
            if (link && openPaperReference(page.editor, content, link.anchor, link.anchor, link.target, from)) return
            const url = new URL(href, location.href)
            if (['https:', 'http:', 'mailto:'].includes(url.protocol)) window.open(url.href, '_blank', 'noopener,noreferrer')
          })
      },
    }
  },
}

class PublishedHtmlPage extends HtmlPageShapeUtilBase { readonly host = paperHost }
class PublishedSvgPage extends SvgPageShapeUtilBase { readonly host = paperHost }
export const PUBLISHED_PAPER_SHAPES = [PublishedHtmlPage, PublishedSvgPage, AvStickyShapeUtil]
