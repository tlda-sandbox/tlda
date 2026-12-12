import { showLeanLocal } from '../leanLocal'
import { useContext, useEffect, useRef, useState } from 'react'
/* eslint-disable react-refresh/only-export-components -- tldraw instantiates this exported shape utility, whose render component stays private. It is not a React-refresh component entry; remove this exception if the utility is split from its renderer. */
import { BaseBoxShapeUtil, HTMLContainer, Vec, useEditor, useValue, type TLBaseShape, type TLRecord } from 'tldraw'
import { customShapeSchemas } from '../../shared/document-shape-schemas.mjs'
import { HtmlPageFrame } from '../shapes/HtmlPageFrame'
import { htmlIframeElements, noteHtmlIframeLoaded } from '../htmlIframeRegistry'
import { applyIframeDarkMode } from '../iframeTheme'
import { applyIframeCueTrigger } from '../iframeCueTrigger'
import { subscribePref } from '../preferences'
import { ClassroomNavigation } from './ClassroomNavigation'
import { isDeckNavActive } from '../deckNavHandshake'
import { chapterHeadingInView } from './chapterHeadingInView'
import { PublishedBookContext } from './usePublicationPageInfo'
import { updateBookFooter } from './publishedBookOrder'
import { FILES_BASE } from '../pageSource'
import { attachBrowsePencilGestures } from '../tools/browsePencilGestures'

/** A name clicked in a published paper's Lean column: the reader shows its definition. */
export const PAPER_LEAN_OPEN = 'tlda-paper-lean-open'

/** The shared HTML frame and bridge, without the writing workspace composition. */
type ClassroomPageShape = TLBaseShape<'html-page', { w: number; h: number; url: string }>
// The product's custom shapes are runtime-schema types outside tldraw's default TLShape union.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class ClassroomPageShapeUtil extends BaseBoxShapeUtil<any> {
  static override type = 'html-page' as const
  static override props = customShapeSchemas['html-page'].props
  getDefaultProps() { return { w: 800, h: 1100, url: '' } }
  override canEdit = () => false
  override canResize = () => false
  override canBind = () => false
  // The reader holds one page, and only its frame can report a deck's strip.
  // Culled, the frame unmounts: a deck reopened on a later slide restores its
  // camera down the strip while the page loads at one slide's size, so the
  // page was out of view, never mounted, never reported, and stayed blank.
  override canCull = () => false
  component(shape: ClassroomPageShape) { return <ClassroomPage shape={shape} /> }
  getIndicatorPath(shape: ClassroomPageShape) { const path = new Path2D(); path.rect(0, 0, shape.props.w, shape.props.h); return path }
  indicator(shape: ClassroomPageShape) { return <rect width={shape.props.w} height={shape.props.h} /> }
}

const CLASSROOM_CHAPTER_LAYOUT_CSS = `
html, body { background: transparent !important; overflow: visible !important; }
#quarto-sidebar, #quarto-sidebar-glass, #quarto-sidebar-toc-left,
#quarto-margin-sidebar, .quarto-alternate-formats, .quarto-other-links,
#TOC, #quarto-header, .presentation-mode-switch { display: none !important; }
#quarto-content.page-columns {
  display: block !important;
  max-width: 860px !important;
  margin: 0 auto !important;
  padding: 16px 36px 48px !important;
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

function measureChapterHeight(doc: Document): number {
  const main = doc.querySelector('main')
  let h = 0
  if (main) {
    const rect = main.getBoundingClientRect()
    h = Math.max(h, rect.bottom + (doc.defaultView?.scrollY || 0) + 48)
  }
  if (doc.body) {
    h = Math.max(h, doc.body.scrollHeight)
  }
  return Math.max(200, Math.ceil(h))
}

function chapterColumn(frame: HTMLIFrameElement, shape: ClassroomPageShape) {
  const box = frame.contentDocument?.querySelector('main, article')?.getBoundingClientRect()
  if (!box?.width || !frame.offsetWidth) return { left: shape.x, width: shape.props.w }
  const scale = shape.props.w / frame.offsetWidth
  return { left: shape.x + box.left * scale, width: box.width * scale }
}

function ClassroomPage({ shape }: { shape: ClassroomPageShape }) {
  const editor = useEditor()
  const navigation = useContext(ClassroomNavigation)
  const bookPages = useContext(PublishedBookContext)?.pages
  const positions = useRef<Record<string, number>>({})
  const pendingAnchor = useRef<string | null>(navigation?.anchor || null)
  const previousNavigation = useRef(navigation)
  const frame = useRef<HTMLIFrameElement | null>(null)
  const detachPencil = useRef<(() => void) | undefined>(undefined)
  const detachChapterSupport = useRef<(() => void) | undefined>(undefined)
  const navigationRef = useRef(navigation)
  navigationRef.current = navigation
  const showFooter = () => {
    const doc = frame.current?.contentDocument
    if (!doc || bookPages === undefined || navigation?.addressShape !== shape.id) return
    const base = new URL(FILES_BASE, window.location.href)
    const current = decodeURIComponent(new URL(shape.props.url, base).pathname.slice(base.pathname.length))
    updateBookFooter(doc, current, bookPages ?? [], base)
  }
  useEffect(showFooter, [bookPages, shape.props.url, shape.id, navigation?.addressShape])
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [headings, setHeadings] = useState<{ positions: Record<string, number>; outline: { id?: string }[] } | null>(null)
  const active = useValue('Classroom document interaction', () => editor.getCurrentToolId() === 'select', [editor])
  const dark = useValue('Classroom document theme', () => editor.user.getIsDarkMode(), [editor])
  const source = new URL(shape.props.url, window.location.href)
  source.searchParams.set('_tldaShape', shape.id)
  // Deck mode, for every page: the flags are read only by a reveal deck's
  // bridge and by reveal itself (the scroll view is taken at initialize), so a
  // chapter ignores them, and a deck reports its extent to ClassroomDeck
  // instead of locking to its first slide as a legacy per-slide frame.
  source.searchParams.set('_tldaDeck', '1')
  source.searchParams.set('view', 'scroll')
  if (retry) source.searchParams.set('_tldaReload', String(retry))
  useEffect(() => {
    const newDestination = previousNavigation.current !== navigation
    previousNavigation.current = navigation
    if (!navigation || (navigation.addressShape && navigation.addressShape !== shape.id)
      || navigation.anchor == null || (!navigation.anchor && !newDestination)) return
    pendingAnchor.current = navigation.anchor
    const element = frame.current
    if (element) {
      const origin = new URL(element.src).origin
      element.contentWindow?.postMessage({ type: 'tlda-activate-pane', anchor: navigation.anchor }, origin)
      element.contentWindow?.postMessage({ type: 'tlda-request-figures' }, origin)
    }
  }, [navigation, shape.id])
  useEffect(() => { if (frame.current) applyIframeDarkMode(frame.current, dark) }, [dark])
  useEffect(() => subscribePref(() => { if (frame.current) applyIframeCueTrigger(frame.current, 'from-document') }), [])
  // A chapter's address follows the heading being read, as a deck's follows
  // its slide (ClassroomDeck), so the Static link and a copied URL open there.
  const readingAt = useValue('Classroom chapter heading in view', () => {
    const current = editor.getShape(shape.id) as unknown as ClassroomPageShape | undefined
    const element = frame.current
    if (!headings || navigation?.fixedSize || navigation?.addressShape !== shape.id || !current || !element?.offsetWidth) return null
    return chapterHeadingInView(headings.positions, headings.outline, { pageTop: current.y, scale: current.props.w / element.offsetWidth }, editor.getViewportPageBounds())
  }, [editor, shape.id, headings, navigation?.fixedSize, navigation?.addressShape])
  useEffect(() => {
    if (readingAt === null || pendingAnchor.current !== null || isDeckNavActive(shape.id) || location.hash.startsWith('#/')) return
    const hash = readingAt ? `#${encodeURIComponent(readingAt)}` : ''
    const chapter = navigation?.chapterKey
    if (location.hash !== hash || (chapter && history.state?.tldaReaderRoom !== chapter)) {
      history.replaceState(chapter ? { ...history.state, tldaReaderRoom: chapter } : history.state, '', `${location.pathname}${location.search}${hash}`)
    }
  }, [readingAt, shape.id, navigation?.chapterKey])
  // The reader's saved canvas loads after the page is created, so a deck's
  // declared size is restored here, on the shape as it was loaded, until
  // ClassroomDeck sizes the shape to its full slide strip.
  const declared = navigation?.fixedSize
  useEffect(() => {
    if (!declared || isDeckNavActive(shape.id) || (shape.props.w === declared.w && shape.props.h === declared.h)) return
    // The page is locked, so write the record as the resize handler does.
    const current = editor.getShape(shape.id) as unknown as ClassroomPageShape | undefined
    if (current) editor.store.put([{ ...current, props: { ...current.props, w: declared.w, h: declared.h } } as unknown as TLRecord])
  }, [editor, shape.id, shape.props.w, shape.props.h, declared])
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const element = frame.current
      if (!element || event.source !== element.contentWindow || event.origin !== new URL(element.src).origin || event.data?.shapeId !== shape.id) return
      const data = event.data
      const move = (anchor: string) => {
        const y = anchor ? positions.current[anchor] : 0
        const current = editor.getShape(shape.id) as unknown as ClassroomPageShape | undefined
        if (!current || !Number.isFinite(y)) return false
        const scale = element.offsetWidth ? current.props.w / element.offsetWidth : 1
        const column = navigation?.initializeChapterCamera ? chapterColumn(element, current) : { left: current.x, width: current.props.w }
        editor.centerOnPoint({ x: column.left + column.width / 2, y: current.y + y * scale + editor.getViewportPageBounds().h * 0.35 }, { animation: { duration: 200 } })
        return true
      }
      if (data.type === 'tlda-headings' && data.positions) {
        positions.current = data.positions
        setHeadings({ positions: data.positions, outline: Array.isArray(data.outline) ? data.outline : [] })
        if (pendingAnchor.current !== null && move(pendingAnchor.current)) pendingAnchor.current = null
      }
      if (data.type === 'tlda-navigate') {
        if (typeof data.targetPath === 'string' && data.targetPath) navigation?.open(element.src, data.targetPath, data.anchor, data.targetTitle)
        else if (!move(typeof data.anchor === 'string' ? data.anchor : '')) pendingAnchor.current = data.anchor || ''
      }
      // A deck's size is its declared slide size or its strip (ClassroomDeck); its bridge's height reports measure one slide.
      if (data.type === 'tlda-resize' && !navigation?.fixedSize && !isDeckNavActive(shape.id) && Number.isFinite(data.height) && data.height > 0) {
        const current = editor.getShape(shape.id) as unknown as ClassroomPageShape | undefined
        if (current && Math.abs(current.props.h - Math.max(200, data.height)) > 1)
          editor.store.put([{ ...current, props: { ...current.props, h: Math.max(200, Math.round(data.height)) } } as unknown as TLRecord])
      }
      if (data.type === 'tlda-wheel') {
        const box = element.getBoundingClientRect()
        const scale = element.offsetWidth ? box.width / element.offsetWidth : 1
        const deltaScale = data.deltaInFramePx ? scale : 1
        const modeFactor = data.deltaMode === 1 ? 16 : data.deltaMode === 2 ? box.height : 1
        editor.dispatch({ type: 'wheel', name: 'wheel', delta: new Vec(-(data.deltaX || 0) * modeFactor * deltaScale, -(data.deltaY || 0) * modeFactor * deltaScale, 0),
          point: new Vec(box.left + (data.clientX || 0) * scale, box.top + (data.clientY || 0) * scale),
          shiftKey: false, altKey: false, ctrlKey: !!data.ctrlKey, metaKey: !!data.metaKey, accelKey: !!(data.ctrlKey || data.metaKey) })
      }
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [editor, shape.id, navigation])
  return <HTMLContainer style={{ width: shape.props.w, height: shape.props.h, pointerEvents: active ? 'auto' : 'none' }}>
    <HtmlPageFrame url={source.href} title="Classroom document" active={active} frameRef={frame}
      onCommit={() => { if (frame.current) {
        detachPencil.current?.()
        detachChapterSupport.current?.()
        const iframe = frame.current
        const doc = iframe.contentDocument
        detachPencil.current = doc ? attachBrowsePencilGestures(editor, doc, iframe) : undefined
        const isDeckDoc = Boolean(navigationRef.current?.fixedSize || doc?.querySelector('.reveal'))
        if (doc && !isDeckDoc) {
          // Ensure embedded chapters stay wide and clean (no Quarto margin sidebar / Other Formats),
          // grow to their full height, scroll under the pointer, and keep link clicks in-app —
          // even on published reader pages that do not carry the injected bridge script.
          if (!doc.getElementById('tlda-classroom-chapter-layout')) {
            const style = doc.createElement('style')
            style.id = 'tlda-classroom-chapter-layout'
            style.textContent = CLASSROOM_CHAPTER_LAYOUT_CSS
            ;(doc.head || doc.documentElement).appendChild(style)
          }
          const syncHeight = () => {
            if (navigationRef.current?.fixedSize || isDeckNavActive(shape.id)) return
            const measured = measureChapterHeight(doc)
            const current = editor.getShape(shape.id) as unknown as ClassroomPageShape | undefined
            if (current && Math.abs(current.props.h - measured) > 4) {
              editor.store.put([{ ...current, props: { ...current.props, h: measured } } as unknown as TLRecord])
            }
          }
          const onWheel = (e: WheelEvent) => {
            if (e.defaultPrevented) return
            if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
              let node = e.target as HTMLElement | null
              while (node && node !== doc.body) {
                const ov = doc.defaultView?.getComputedStyle(node).overflowX
                if ((ov === 'auto' || ov === 'scroll') && node.scrollWidth > node.clientWidth) return
                node = node.parentElement
              }
            }
            e.preventDefault()
            const box = iframe.getBoundingClientRect()
            const scale = iframe.offsetWidth ? box.width / iframe.offsetWidth : 1
            const modeFactor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? box.height : 1
            editor.dispatch({
              type: 'wheel',
              name: 'wheel',
              delta: new Vec(-e.deltaX * modeFactor * scale, -e.deltaY * modeFactor * scale, 0),
              point: new Vec(box.left + e.clientX * scale, box.top + e.clientY * scale),
              shiftKey: e.shiftKey,
              altKey: e.altKey,
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
              accelKey: !!(e.ctrlKey || e.metaKey),
            })
          }
          const onClick = (e: MouseEvent) => {
            if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
            // A published paper's Lean column: a local lights where it is
            // bound; a name asks the reader to show its definition.
            const local = (e.target as Element | null)?.closest?.<HTMLElement>('[data-lean-bound]')
            if (local) { e.preventDefault(); showLeanLocal(local); return }
            const name = (e.target as Element | null)?.closest?.<HTMLElement>('[data-lean-jump-label]')
            if (name?.dataset.leanJumpLabel) {
              e.preventDefault()
              window.dispatchEvent(new CustomEvent(PAPER_LEAN_OPEN, { detail: {
                label: name.dataset.leanJumpLabel, target: name.dataset.leanJumpTarget || '', shapeId: shape.id,
                offsetY: name.getBoundingClientRect().top + (doc.defaultView?.scrollY || 0),
              } }))
              return
            }
            const anchor = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
            if (!anchor) return
            const rawHref = anchor.getAttribute('href') || ''
            if (!rawHref || rawHref.startsWith('#') || /^(?:mailto:|javascript:|tel:)/i.test(rawHref)) return
            let resolved: URL
            try { resolved = new URL(rawHref, iframe.src) } catch { return }
            if (resolved.origin !== new URL(iframe.src, window.location.href).origin) return
            e.preventDefault()
            navigationRef.current?.open(iframe.src, resolved.href, resolved.hash ? resolved.hash.slice(1) : null, anchor.textContent?.trim() || null)
          }
          doc.addEventListener('wheel', onWheel, { passive: false })
          doc.addEventListener('click', onClick)
          let ro: ResizeObserver | null = null
          const RO = doc.defaultView?.ResizeObserver || window.ResizeObserver
          if (RO && doc.body) {
            ro = new RO(() => syncHeight())
            ro.observe(doc.body)
          }
          syncHeight()
          void doc.fonts?.ready?.then(() => syncHeight()).catch(() => {})
          detachChapterSupport.current = () => {
            doc.removeEventListener('wheel', onWheel)
            doc.removeEventListener('click', onClick)
            ro?.disconnect()
          }
        }
        noteHtmlIframeLoaded(shape.id, iframe); applyIframeDarkMode(iframe, dark); applyIframeCueTrigger(iframe, 'from-document'); setError('')
        showFooter()
        if (navigation?.initializeChapterCamera && navigation.addressShape === shape.id) {
          const { left, width } = chapterColumn(iframe, shape)
          navigation.initializeChapterCamera(editor, left, width, shape.y)
        }
        const origin = new URL(iframe.src).origin
        if (pendingAnchor.current) iframe.contentWindow?.postMessage({ type: 'tlda-activate-pane', anchor: pendingAnchor.current }, origin)
        iframe.contentWindow?.postMessage({ type: 'tlda-request-figures' }, origin)
      } }}
      onError={(_url, failure) => setError(failure)} isFailed={() => false}
      onDispose={element => {
        detachPencil.current?.()
        detachPencil.current = undefined
        detachChapterSupport.current?.()
        detachChapterSupport.current = undefined
        if (htmlIframeElements.get(shape.id) === element) htmlIframeElements.delete(shape.id)
      }} />
    {error && <div role="alert">{error}<button type="button" onClick={() => setRetry(Date.now())}>Retry document</button></div>}
  </HTMLContainer>
}
