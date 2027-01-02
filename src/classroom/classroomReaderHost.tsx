import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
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
// How a page is laid out and behaves is the view's, the same as in the writing
// app: loading, its size, the wheel and pinch, links, decks, eyes, culling.
// What is the Classroom's own is below: where a followed link goes (its book
// navigation), what a page's address is (the heading being read), and the book
// footer.

/** How long the camera glides to a heading. */
const ARRIVAL_GLIDE_MS = 200

type PageRecord = TLRecord & { x: number; y: number; props: { w: number; h: number; url: string } }

/** A deck is opened in Reveal's scroll view with the deck bridge, as the writing app opens one. */
function deckUrl(url: string): string {
  const base = typeof window === 'undefined' ? 'http://tlda.invalid' : window.location.href
  const parsed = new URL(url, base)
  parsed.searchParams.set('_tldaDeck', '1')
  parsed.searchParams.set('view', 'scroll')
  return /^[a-z][a-z0-9+.-]*:/i.test(url) ? parsed.href : parsed.pathname + parsed.search + parsed.hash
}

/** Where a chapter's text sits on the canvas, which is what the reader's camera opens on. */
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
  // The destination this page was opened at, and where the camera was put for
  // it. A page's headings move while it settles (its fonts and figures load),
  // so the first report of them is not where the heading ends up. The camera
  // is put again at each later report, until the reader moves it.
  const arrival = useRef<{ anchor: string; x: number; y: number; at: number } | null>(null)
  // A page whose publication declares no slide size can still be a deck; its
  // first load says so, and it is then opened as one.
  const [deckDocument, setDeckDocument] = useState(false)
  const [headingsVersion, setHeadingsVersion] = useState(0)

  // What this page does to its own record and frame: one identity per mounted copy, as `page` is.
  const { record, moveTo, showFooter, writeSize } = useMemo(() => {
    const record = () => editor.getShape(shapeId) as unknown as PageRecord | undefined
    /** Bring a heading to 35% from the top. Answers the camera that does it, or null when the heading is not known yet. */
    const moveTo = (anchor: string, glide = true) => {
      const element = page.frame()
      const y = anchor ? htmlHeadingPositions.get(shapeId)?.[anchor] : 0
      const current = record()
      if (!element || !current || y === undefined || !Number.isFinite(y)) return null
      const scale = element.offsetWidth ? current.props.w / element.offsetWidth : 1
      const column = now.current.navigation?.initializeChapterCamera ? chapterColumn(element, current) : { left: current.x, width: current.props.w }
      const view = editor.getViewportPageBounds()
      const point = { x: column.left + column.width / 2, y: current.y + y * scale + view.h * 0.35 }
      editor.centerOnPoint(point, glide ? { animation: { duration: ARRIVAL_GLIDE_MS } } : { immediate: true })
      return { x: -(point.x - view.w / 2), y: -(point.y - view.h / 2) }
    }
    const showFooter = (doc: Document, url: string) => {
      const { navigation: at, bookPages: book } = now.current
      if (book === undefined || at?.addressShape !== shapeId) return
      const base = new URL(FILES_BASE, window.location.href)
      const current = decodeURIComponent(new URL(url, base).pathname.slice(base.pathname.length))
      updateBookFooter(doc, current, book ?? [], base)
    }

    const writeSize = (size: { w: number; h: number }, kind: 'deck' | 'slide' | 'page') => {
      const current = record()
      if (!current) return
      if (kind !== 'deck' && (now.current.navigation?.fixedSize || isDeckNavActive(shapeId))) return
      const props = { ...current.props, w: size.w, h: size.h }
      if (props.w === current.props.w && props.h === current.props.h) return
      // The page is locked, so the record is written directly.
      editor.store.put([{ ...current, props } as unknown as TLRecord])
    }
    return { record, moveTo, showFooter, writeSize }
  }, [editor, shapeId, page])

  /** The camera is where the page put it for the heading it was opened at (or still gliding there). */
  const arrivalHolds = useCallback(() => {
    if (!arrival.current) return false
    const { x, y, at } = arrival.current
    const seen = editor.getCamera()
    return performance.now() - at < ARRIVAL_GLIDE_MS + 100 || (Math.abs(seen.x - x) < 1 && Math.abs(seen.y - y) < 1)
  }, [editor])
  /**
   * Fit the reader's camera to this chapter's text, measured as it is now. The
   * reader decides whether a fit is still wanted (chapterCameraFit.ts). A fit
   * starts from the top of the page, so a page opened at a heading is taken
   * back to it.
   */
  const fitChapter = useCallback(() => {
    const at = now.current.navigation
    const element = page.frame()
    const current = record()
    if (!at?.initializeChapterCamera || at.addressShape !== shapeId || !element || !current) return
    if (!element.contentDocument?.querySelector('main, article')) return
    const placed = arrivalHolds()
    const { left, width } = chapterColumn(element, current)
    at.initializeChapterCamera(editor, left, width, current.y, placed)
    if (placed && arrival.current) {
      const camera = moveTo(arrival.current.anchor, false)
      arrival.current = camera ? { anchor: arrival.current.anchor, ...camera, at: 0 } : null
    }
  }, [editor, shapeId, page, record, moveTo, arrivalHolds])

  // The page's headings arrived or moved: a destination that was waiting for them is reached.
  useEffect(() => subscribeHtmlHeadingOutline(changed => {
    if (changed !== shapeId) return
    setHeadingsVersion(version => version + 1)
    if (pendingAnchor.current !== null) {
      const anchor = pendingAnchor.current
      const camera = moveTo(anchor)
      if (camera) { pendingAnchor.current = null; arrival.current = { anchor, ...camera, at: performance.now() } }
    } else if (arrival.current) {
      // Still where it was put (or still gliding there): the reader has not moved, so follow the heading.
      const camera = arrivalHolds() ? moveTo(arrival.current.anchor, false) : null
      arrival.current = camera ? { anchor: arrival.current.anchor, ...camera, at: 0 } : null
    }
  }), [editor, shapeId, moveTo, arrivalHolds])

  // A new destination on the page already open: open the pane that holds it.
  useEffect(() => {
    const newDestination = previousNavigation.current !== navigation
    previousNavigation.current = navigation
    if (!navigation || (navigation.addressShape && navigation.addressShape !== shapeId)
      || navigation.anchor == null || (!navigation.anchor && !newDestination)) return
    pendingAnchor.current = navigation.anchor
    arrival.current = null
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
  }, [bookPages, navigation?.addressShape, shapeId, page, record, showFooter])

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
  }, [editor, shapeId, shape, declared, record])

  // The page took a new width, which moves its text: it is measured once it
  // has loaded, and a page laid out as the writing app lays it out is wider
  // than its publication declares. Fit the camera to the text where it is now.
  const pageWidth = shape?.w
  useEffect(() => { if (pageWidth) fitChapter() }, [pageWidth, fitChapter])

  const isDeck = !!navigation?.fixedSize || deckDocument

  // What a reader's input reaches: one identity per mounted copy.
  const events = useMemo(() => ({
    followLink: (message: ReaderLinkMessage) => {
      const element = page.frame()
      const anchor = typeof message.anchor === 'string' ? message.anchor : ''
      if (typeof message.targetPath === 'string' && message.targetPath) {
        now.current.navigation?.open(element?.src || window.location.href, message.targetPath, anchor || null, typeof message.targetTitle === 'string' ? message.targetTitle : null)
      } else {
        // The reader chose a place on this page: the destination it opened at no longer holds.
        arrival.current = null
        if (!moveTo(anchor)) pendingAnchor.current = anchor
      }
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
      arrival.current = null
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
     * written at once: a deck's strip, or the size the view measured for a
     * page, as in the writing app. The book footer is inside the page's text
     * (updateBookFooter), so that measure includes it.
     */
    setMeasuredSize: writeSize,
    figuresReported: () => {},
    mermaidReported: () => {},
    textSelected: () => {},
    /**
     * A frame loaded. This runs as the frame is committed, before it paints,
     * so the book footer is in the page when it is first seen.
     */
    attachFrame: (element: HTMLIFrameElement) => {
      const doc = element.contentDocument
      const current = record()
      if (!doc || !current) return () => {}
      const at = now.current.navigation
      const deck = !!doc.querySelector('.reveal')
      if (deck && !at?.fixedSize) setDeckDocument(true)
      showFooter(doc, current.props.url)
      fitChapter()
      const origin = new URL(element.src).origin
      if (pendingAnchor.current) element.contentWindow?.postMessage({ type: 'tlda-activate-pane', anchor: pendingAnchor.current }, origin)
      element.contentWindow?.postMessage({ type: 'tlda-request-figures' }, origin)
      return (at?.addressShape === shapeId && at?.attachFrame?.(element)) || (() => {})
    },
    // A Classroom page has no source to open.
    attachDocument: () => () => {},
  }), [editor, shapeId, page, record, moveTo, showFooter, writeSize, fitChapter])

  return useMemo<PageHost>(() => ({
    ...events,
    exporting: false,
    shownUrl: storedUrl => storedUrl && isDeck ? deckUrl(storedUrl) : storedUrl,
    hidesPage: () => false,
    pageHeader: () => null,
    deckOverlay: () => null,
  }), [events, isDeck])
}

export const classroomReaderHost: PageReaderHost = {
  usePage: useClassroomPage,
  useExporting: () => false,
  drawsPages: () => true,
  // The reader holds one document; it has no map of others to open from.
  openFromMap: () => {},
  pageCompanions: () => null,
}
