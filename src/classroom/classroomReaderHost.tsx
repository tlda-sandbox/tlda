import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useValue, type TLRecord } from 'tldraw'
import { isDeckNavActive } from '../deckNavHandshake'
import { htmlHeadingPositions } from '../document-pages/htmlPageRegistries'
import type { PageHost, PageReaderHost, ReaderLinkMessage, ReaderPage } from '../document-pages/readerHost'
import { getHtmlHeadingOutline, subscribeHtmlHeadingOutline } from '../htmlHeadingOutline'
import { FILES_BASE } from '../pageSource'
import { chapterHeadingInView } from './chapterHeadingInView'
import { ClassroomNavigation } from './ClassroomNavigation'
import { updateBookFooter } from './publishedBookOrder'
import { PublishedBookContext } from './usePublicationPageInfo'

// The Classroom reader's answers to the page view (src/document-pages/readerHost.ts).
//
// How a page behaves is the view's, the same as in the writing app: loading and
// its height, the wheel and pinch, links, decks, eyes, culling. What is the
// Classroom's own is below: where a followed link goes (its book navigation),
// what a page's address is (the heading being read), the book footer, and the
// geometry a published page is drawn at.

/**
 * A chapter's column, as every Classroom page has been drawn.
 *
 * This is geometry, not behaviour, and it is kept on purpose. The marks on a
 * Classroom page (returned grading, a student's own ink, the class layer) are
 * canvas shapes placed against this column. Grading marks follow their text up
 * and down when it reflows; nothing moves a mark sideways. The writing app lays
 * the same chapter out on Quarto's wider grid, which starts its text about
 * 175 px further right, so taking that layout here would leave every existing
 * mark beside the wrong words. The page therefore keeps its published width
 * (`setMeasuredSize` below) and this column. If the column should ever be a
 * property of the publication instead, it moves there with a republish.
 */
/** The space under a chapter's column, where the book footer sits. */
const COLUMN_BOTTOM_PADDING = 48
const CLASSROOM_CHAPTER_LAYOUT_CSS = `
html, body { background: transparent !important; overflow: visible !important; }
#quarto-sidebar, #quarto-sidebar-glass, #quarto-sidebar-toc-left,
#quarto-margin-sidebar, .quarto-alternate-formats, .quarto-other-links,
#TOC, #quarto-header, .presentation-mode-switch { display: none !important; }
#quarto-content.page-columns {
  display: block !important;
  max-width: 860px !important;
  margin: 0 auto !important;
  padding: 16px 36px ${COLUMN_BOTTOM_PADDING}px !important;
  box-sizing: border-box !important;
}
#quarto-content.page-columns main.content,
#quarto-content.page-columns #quarto-document-content {
  width: 100% !important;
  max-width: none !important;
  margin: 0 !important;
  padding: 0 !important;
}
`.trim()

type PageRecord = TLRecord & { x: number; y: number; props: { w: number; h: number; url: string } }

/** A deck is opened in Reveal's scroll view with the deck bridge, as the writing app opens one. */
function deckUrl(url: string): string {
  const base = typeof window === 'undefined' ? 'http://tlda.invalid' : window.location.href
  const parsed = new URL(url, base)
  parsed.searchParams.set('_tldaDeck', '1')
  parsed.searchParams.set('view', 'scroll')
  return /^[a-z][a-z0-9+.-]*:/i.test(url) ? parsed.href : parsed.pathname + parsed.search + parsed.hash
}

/**
 * Where a chapter's column ends. The page view sizes a page to the bottom of
 * its main text, which is where the writing app's page ends. The Classroom's
 * column has padding under that, and the book footer sits in it, so a page
 * sized to the text alone would cut both off.
 *
 * Measured from the text and the footer themselves, never from the column's
 * own box or the document's scroll height: those grow with the frame, so a
 * page sized by them is taller at every report.
 */
function columnBottom(frame: HTMLIFrameElement | null): number {
  try {
    const doc = frame?.contentDocument
    if (!doc?.getElementById('tlda-classroom-chapter-layout')) return 0
    const scrolled = doc.defaultView?.scrollY || 0
    let bottom = 0
    for (const element of [doc.querySelector('main'), doc.querySelector('nav.page-navigation')]) {
      const box = element?.getBoundingClientRect()
      if (box?.height) bottom = Math.max(bottom, box.bottom + scrolled)
    }
    return bottom ? Math.ceil(bottom) + COLUMN_BOTTOM_PADDING : 0
  } catch {
    // A document this reader cannot read keeps the size its bridge reported.
    return 0
  }
}

function chapterColumn(frame: HTMLIFrameElement, shape: PageRecord) {
  const box = frame.contentDocument?.querySelector('main, article')?.getBoundingClientRect()
  if (!box?.width || !frame.offsetWidth) return { left: shape.x, width: shape.props.w }
  const scale = shape.props.w / frame.offsetWidth
  return { left: shape.x + box.left * scale, width: box.width * scale }
}

function useClassroomPage(page: ReaderPage): PageHost {
  const { editor, shapeId } = page
  const navigation = useContext(ClassroomNavigation)
  const bookPages = useContext(PublishedBookContext)?.pages
  // What a listener that outlives a render reads: the destination and book as they are now.
  const now = useRef({ navigation, bookPages })
  useEffect(() => { now.current = { navigation, bookPages } }, [navigation, bookPages])
  const pendingAnchor = useRef<string | null>(navigation?.anchor || null)
  const previousNavigation = useRef(navigation)
  // A page whose publication declares no slide size can still be a deck; its
  // first load says so, and it is then opened as one.
  const [deckDocument, setDeckDocument] = useState(false)
  const [headingsVersion, setHeadingsVersion] = useState(0)

  const record = () => editor.getShape(shapeId) as unknown as PageRecord | undefined
  const moveTo = (anchor: string) => {
    const element = page.frame()
    const y = anchor ? htmlHeadingPositions.get(shapeId)?.[anchor] : 0
    const current = record()
    if (!element || !current || y === undefined || !Number.isFinite(y)) return false
    const scale = element.offsetWidth ? current.props.w / element.offsetWidth : 1
    const column = now.current.navigation?.initializeChapterCamera ? chapterColumn(element, current) : { left: current.x, width: current.props.w }
    editor.centerOnPoint({ x: column.left + column.width / 2, y: current.y + y * scale + editor.getViewportPageBounds().h * 0.35 }, { animation: { duration: 200 } })
    return true
  }
  const showFooter = (doc: Document, url: string) => {
    const { navigation: at, bookPages: book } = now.current
    if (book === undefined || at?.addressShape !== shapeId) return
    const base = new URL(FILES_BASE, window.location.href)
    const current = decodeURIComponent(new URL(url, base).pathname.slice(base.pathname.length))
    updateBookFooter(doc, current, book ?? [], base)
  }

  // The page's headings arrived or moved: a destination that was waiting for them is reached.
  useEffect(() => subscribeHtmlHeadingOutline(changed => {
    if (changed !== shapeId) return
    setHeadingsVersion(version => version + 1)
    if (pendingAnchor.current !== null && moveTo(pendingAnchor.current)) pendingAnchor.current = null
  }), [shapeId])

  // A new destination on the page already open: open the pane that holds it.
  useEffect(() => {
    const newDestination = previousNavigation.current !== navigation
    previousNavigation.current = navigation
    if (!navigation || (navigation.addressShape && navigation.addressShape !== shapeId)
      || navigation.anchor == null || (!navigation.anchor && !newDestination)) return
    pendingAnchor.current = navigation.anchor
    const element = page.frame()
    if (element) {
      const origin = new URL(element.src).origin
      element.contentWindow?.postMessage({ type: 'tlda-activate-pane', anchor: navigation.anchor }, origin)
      element.contentWindow?.postMessage({ type: 'tlda-request-figures' }, origin)
    }
  }, [navigation, shapeId, page])

  // The book's order arrived after the page did.
  useEffect(() => {
    const doc = page.frame()?.contentDocument
    const current = record()
    if (doc && current) showFooter(doc, current.props.url)
  }, [bookPages, navigation?.addressShape, shapeId])

  // A chapter's address follows the heading being read, as a deck's follows
  // its slide (ClassroomDeck), so the Static link and a copied URL open there.
  const readingAt = useValue('Classroom chapter heading in view', () => {
    const current = record()
    const element = page.frame()
    const positions = htmlHeadingPositions.get(shapeId)
    if (!headingsVersion || !positions || navigation?.fixedSize || navigation?.addressShape !== shapeId || !current || !element?.offsetWidth) return null
    return chapterHeadingInView(positions, getHtmlHeadingOutline(shapeId) ?? [], { pageTop: current.y, scale: current.props.w / element.offsetWidth }, editor.getViewportPageBounds())
  }, [editor, shapeId, headingsVersion, navigation?.fixedSize, navigation?.addressShape])
  useEffect(() => {
    if (readingAt === null || pendingAnchor.current !== null || isDeckNavActive(shapeId) || location.hash.startsWith('#/')) return
    const hash = readingAt ? `#${encodeURIComponent(readingAt)}` : ''
    const chapter = navigation?.chapterKey
    if (location.hash !== hash || (chapter && history.state?.tldaReaderRoom !== chapter)) {
      history.replaceState(chapter ? { ...history.state, tldaReaderRoom: chapter } : history.state, '', `${location.pathname}${location.search}${hash}`)
    }
  }, [readingAt, shapeId, navigation?.chapterKey])

  // The reader's saved canvas loads after the page is created, so a deck's
  // declared size is restored here, on the shape as it was loaded, until its
  // strip is measured.
  const declared = navigation?.fixedSize
  const shape = useValue('Classroom page size', () => record()?.props, [editor, shapeId])
  useEffect(() => {
    if (!declared || !shape || isDeckNavActive(shapeId) || (shape.w === declared.w && shape.h === declared.h)) return
    // The page is locked, so write the record as a measurement does.
    const current = record()
    if (current) editor.store.put([{ ...current, props: { ...current.props, w: declared.w, h: declared.h } } as unknown as TLRecord])
  }, [editor, shapeId, shape?.w, shape?.h, declared])

  const isDeck = !!navigation?.fixedSize || deckDocument

  // What a reader's input reaches: one identity per mounted copy.
  const events = useMemo(() => ({
    followLink: (message: ReaderLinkMessage) => {
      const element = page.frame()
      const anchor = typeof message.anchor === 'string' ? message.anchor : ''
      if (typeof message.targetPath === 'string' && message.targetPath) {
        now.current.navigation?.open(element?.src || window.location.href, message.targetPath, anchor || null, typeof message.targetTitle === 'string' ? message.targetTitle : null)
      } else if (!moveTo(anchor)) pendingAnchor.current = anchor
    },
    // The book's own order: the footer's links carry their page, so this is
    // reached only by a page that asks for its neighbour without naming it.
    followRelative: (direction: 'next' | 'prev') => {
      const { navigation: at, bookPages: book } = now.current
      const element = page.frame()
      if (!at || !book || !element) return
      const base = new URL(FILES_BASE, window.location.href)
      const current = decodeURIComponent(new URL(element.src).pathname.slice(base.pathname.length))
      const member = book[book.findIndex(entry => entry.file === current) + (direction === 'next' ? 1 : -1)]
      if (member) at.open(element.src, new URL(member.file, base).href, null, member.title || null)
    },
    showElement: (at: { offsetTop: number; docWidth: number }) => {
      const current = record()
      if (!current) return
      const scale = current.props.w / (at.docWidth > 0 ? at.docWidth : current.props.w)
      editor.centerOnPoint({ x: current.x + current.props.w / 2, y: current.y + at.offsetTop * scale }, { animation: { duration: 300 } })
    },
    // Previews open in the annotation viewer, which this reader does not mount yet.
    previewLink: async () => {},
    previewDocLink: () => {},
    openDocLink: () => {},
    dismissPreview: () => {},
    previewHovered: () => false,
    // A published paper's Lean column is read in the paper reader, not here.
    openLeanName: async () => {},
    previewLeanName: async () => {},
    hintLeanName: () => undefined,
    alignLeanWithPrinted: () => {},
    reportLeanError: () => {},
    // The page's address already carries this reader's credential (ClassroomApp).
    authorizeUrl: (url: string) => url,
    /**
     * The reader's page is its own, never a shared record, so a measurement is
     * written at once. A deck takes its strip. A chapter takes its height and
     * keeps its published width: see CLASSROOM_CHAPTER_LAYOUT_CSS.
     */
    setMeasuredSize: (size: { w: number; h: number }, kind: 'deck' | 'slide' | 'page') => {
      const current = record()
      if (!current) return
      if (kind !== 'deck' && (now.current.navigation?.fixedSize || isDeckNavActive(shapeId))) return
      const props = kind === 'deck'
        ? { ...current.props, w: size.w, h: size.h }
        : { ...current.props, h: Math.max(size.h, columnBottom(page.frame())) }
      if (props.w === current.props.w && props.h === current.props.h) return
      // The page is locked, so the record is written directly.
      editor.store.put([{ ...current, props } as unknown as TLRecord])
    },
    figuresReported: () => {},
    mermaidReported: () => {},
    textSelected: () => {},
    /**
     * A frame loaded. This runs as the frame is committed, before it paints,
     * so a chapter is never seen in any layout but its column.
     */
    attachFrame: (element: HTMLIFrameElement) => {
      const doc = element.contentDocument
      const current = record()
      if (!doc || !current) return () => {}
      const at = now.current.navigation
      const deck = !!doc.querySelector('.reveal')
      if (deck && !at?.fixedSize) setDeckDocument(true)
      if (!deck && !at?.fixedSize && !doc.getElementById('tlda-classroom-chapter-layout')) {
        const style = doc.createElement('style')
        style.id = 'tlda-classroom-chapter-layout'
        style.textContent = CLASSROOM_CHAPTER_LAYOUT_CSS
        ;(doc.head || doc.documentElement).appendChild(style)
      }
      showFooter(doc, current.props.url)
      if (at?.initializeChapterCamera && at.addressShape === shapeId) {
        const { left, width } = chapterColumn(element, current)
        at.initializeChapterCamera(editor, left, width, current.y)
      }
      const origin = new URL(element.src).origin
      if (pendingAnchor.current) element.contentWindow?.postMessage({ type: 'tlda-activate-pane', anchor: pendingAnchor.current }, origin)
      element.contentWindow?.postMessage({ type: 'tlda-request-figures' }, origin)
      return () => {}
    },
    // A Classroom page has no source to open.
    attachDocument: () => () => {},
  }), [page])

  return useMemo<PageHost>(() => ({
    ...events,
    exporting: false,
    shownUrl: storedUrl => storedUrl && isDeck ? deckUrl(storedUrl) : storedUrl,
    hidesPage: () => false,
    pageHeader: () => null,
    deckOverlay: () => null,
  }), [events, isDeck, page])
}

export const classroomReaderHost: PageReaderHost = {
  usePage: useClassroomPage,
  useExporting: () => false,
  drawsPages: () => true,
  // The reader holds one document; it has no map of others to open from.
  openFromMap: () => {},
  pageCompanions: () => null,
}
