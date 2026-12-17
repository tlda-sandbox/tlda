import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Tldraw, atom, react, type Box, type Editor, type TLShape, type TLCamera } from 'tldraw'
import { TocTab } from '../panels/TocTab'
import { VersionWheel } from '../VersionWheel'
import { editionLabel, keptEditions, loadNotebookIndex, type NotebookPaper } from '../notebook-index/notebookData'
import { WorkshopEffectsContext } from '../workshopEffects'
import { useFleetTheme } from '../hooks/useFleetTheme'
import { usePanMode } from '../hooks/usePanMode'
import { ClassroomSettings } from './ClassroomSettings'
import { LICENSE_KEY, STORE_HTTP } from '../activeConfig'
import { PaperRoom, personalPlayback } from './PaperFeedback'
import { StickyPassage, StickyPlaybackSource } from '../recording/useDocViewPlayback'
import { scaleSvgPage, scopeSvgPageFonts } from '../svgPageSurface'
import { snapshotResources } from '../../shared/html-snapshot-resources.mjs'
import { INLINE_ASSETS } from '../inlineAssets'
import { AnnotationViewer } from '../overlays/AnnotationViewer'
import { ProjectContext } from '../PanelContext'
import { DocumentPanel, HighlighterButton, PhoneOverlay } from '../DocumentPanel'
import { ReaderPills, readerComponents } from '../document-pages/ReaderControls'
import { beginJump } from '../canvasJump'
import { DarkModeSync } from '../toolbar/ToolbarComponents'
import { PenToolWheel } from '../overlays/PenToolWheel'
import { ToolNameHud } from '../overlays/ToolNameHud'
import { ensureEditorPenWheel } from '../tools/penToolWheel'
import { classroomToolIds } from './classroomTools'
import { createSvgDocumentLayout } from '../loaders/svgLoader'
import { createHtmlDocumentFromPageInfo } from '../loaders/htmlLoader'
import { createSvgShapes, createHtmlShapes } from '../loaders/createShapes'
import { BESIDE_PAPER_ROLE, placeBesidePaper } from '../loaders/besidePaper'
import { watchBesidePaper } from '../besidePaperRestack'
import { SPATIAL_MAP_ZOOM } from '../spatialDocumentWorld'
import { setNavigateToAnchor } from '../stores/anchorIndex'
import { FILES_BASE } from '../pageSource'
import { fetchText, fileUrl, openPaper, type Paper, type PaperReference } from './paperSource'
import { openPaperReference, PublishedPaperContext, PUBLISHED_PAPER_SHAPES, type PublishedPaperContent } from './publishedPaperHost'

const paperComponents = {
  ...readerComponents({ format: 'svg', toolIds: classroomToolIds('svg') }),
  NavigationPanel: null, HelpMenu: null,
}

function paperKey(paper: Paper) {
  const roots = paper.targets.map(t => encodeURIComponent(t.texBase)).join('+')
  return `tlda-paper:${paper.project}/${roots}@${paper.revision}`
}

async function readSnapshot(signal: AbortSignal, reportError: (message: string) => void) {
  const paper = await openPaper(signal)
  let offset = 0
  const pages = createSvgDocumentLayout(paper.project, FILES_BASE, paper.targets.map(target => {
    const pageSizes = paper.pages.slice(offset, offset + target.pages)
    offset += target.pages
    return { name: target.texBase, title: paper.title, pages: target.pages, pageSizes, basePath: FILES_BASE }
  }))
  const parts = createHtmlDocumentFromPageInfo(paper.project + '--parts', FILES_BASE, paper.sections.map(s => ({
    file: s.file, width: s.width, height: s.height, tldaRole: BESIDE_PAPER_ROLE, paperPage: { target: s.target, page: s.page }, paperLeanEntries: s.entries,
  })))
  const targetOf = (index: number) => pages.pages[index].targetName!
  const destinations = new Map<string, PaperReference>(Object.entries(paper.destinations))
  for (const [i, page] of paper.pages.entries()) {
    for (const [id, top, height] of page.views ?? []) {
      destinations.set(`${targetOf(i)}:${id}`, { page: i + 1, top, height })
    }
  }

  // The canvas and reference previews share one read of each immutable page.
  // Layout and navigation use the published positions before the SVG arrives.
  const requests = new Map<number, Promise<string | undefined>>()
  let failed = false
  const content: PublishedPaperContent = {
    leanDocView: new EventTarget(),
    targetOf,
    loadPage(index) {
      const pending = requests.get(index)
      if (pending) return pending
      const { file } = paper.pages[index]
      const request = fetchText(file, signal).then(text => {
        const doc = new DOMParser().parseFromString(text, 'image/svg+xml')
        if (doc.documentElement.localName !== 'svg' || doc.querySelector('parsererror')) throw new Error('Invalid SVG document.')
        return text
      }).catch(error => {
        if (!signal.aborted) {
          failed = true
          delete document.documentElement.dataset.paperReady
          reportError(`Could not display ${file}. ${error.message}`)
        }
        return undefined
      })
      requests.set(index, request)
      return request
    },
    readCrefNames: async (_project, target) => Object.fromEntries(Object.entries(paper.references[target] ?? {})
      .flatMap(([label, ref]) => ref.name ? [[label, ref.name]] : [])),
    owner: { userId: 'reader', deviceId: crypto.randomUUID() },
    destination(anchor, target = paper.targets[0].texBase) {
      const dest = destinations.get(`${target}:${anchor}`) ?? paper.references[target]?.[anchor]
      if (!dest) return undefined
      const page = pages.pages[dest.page - 1]
      if (!page || page.targetName !== target) return undefined
      const { x, y, w, h } = page.bounds
      const top = Math.max(0, Math.min(1, dest.top ?? 0))
      return { shapeId: page.shapeId, bounds: { x, y: y + top * h, w, h: Math.max(1, Math.min(1 - top, dest.height ?? 1) * h) } }
    },
  }
  return { paper, pages, parts, content, failed: () => failed }
}

type Snapshot = Awaited<ReturnType<typeof readSnapshot>>

// Read only the published page, never another reader's marks or SVG supplied
// by the recording. The original can be offscreen and unmounted.
const { prefixSvgIds } = snapshotResources()
let passageId = 0
function PassagePage({ content, index, bounds, crop }: {
  content: PublishedPaperContent; index: number; bounds: Box; crop: Box
}) {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = host.current!
    let active = true
    void content.loadPage(index).then(text => {
      if (!active || !text) return
      const template = el.ownerDocument.createElement('template')
      template.innerHTML = text
      const svg = template.content.querySelector('svg')
      if (!svg) return
      scopeSvgPageFonts(svg)
      scaleSvgPage(svg)
      prefixSvgIds(svg, 'sticky-page-' + ++passageId)
      el.replaceChildren(svg)
    })
    return () => { active = false }
  }, [content, index])
  return <div ref={host} className="svg-page-content" style={{ position: 'absolute',
    left: bounds.x - crop.x, top: bounds.y - crop.y, width: bounds.w, height: bounds.h }} />
}

function installSnapshot(editor: Editor, { paper, pages, parts, content }: Snapshot) {
  const key = paperKey(paper)
  let camera: TLCamera | undefined
  try {
    const previous = localStorage.getItem(key) ?? (paper.targets.length === 1 ? localStorage.getItem(`tlda-paper:${paper.project}@${paper.revision}`) : null)
    if (previous) camera = JSON.parse(previous).camera
  } catch { /* local storage is optional */ }
  const sections = placeBesidePaper(parts.pages, pages.pages, editor.getCurrentPageId())
  editor.run(() => {
    createSvgShapes(editor, pages)
    if (sections.length) createHtmlShapes(editor, { ...parts, pages: sections })
  }, { history: 'ignore', ignoreShapeLock: true })
  // The notes are editable, but even an Unlock all or Erase must leave the
  // published paper and its Lean pages intact. Lean can still resize itself.
  const fixed = new Set([...pages.pages, ...sections].map(page => page.shapeId))
  const stopUnlock = editor.sideEffects.registerBeforeChangeHandler('shape', (before, after) =>
    fixed.has(before.id) && !after.isLocked ? before : after)
  const stopDelete = editor.sideEffects.registerBeforeDeleteHandler('shape', shape => {
    if (fixed.has(shape.id)) return false
  })
  const z = Math.max(0.1, Math.min(1.5, (editor.getViewportScreenBounds().w - 32) / pages.pages[0].width))
  editor.setCamera(camera ?? { x: 16 / z, y: 16 / z, z })
  const stopColumn = watchBesidePaper(editor, sections, pages.pages, paper.project, show => show(content.owner))
  setNavigateToAnchor((anchor, title, target) => openPaperReference(editor, content, anchor, title, target))
  let timer: ReturnType<typeof setTimeout>
  const save = () => {
    const position = JSON.stringify({ camera: editor.getCamera() })
    try {
      localStorage.setItem(key, position)
    } catch (error) {
      // The camera still lives in the editor when the browser refuses persistence.
      if (!(error instanceof DOMException && ['SecurityError', 'QuotaExceededError'].includes(error.name))) throw error
    }
  }
  const stop = react('keep published paper camera', () => { editor.getCamera(); clearTimeout(timer); timer = setTimeout(save, 300) })
  window.addEventListener('pagehide', save)
  return () => {
    stop(); clearTimeout(timer); save(); window.removeEventListener('pagehide', save)
    stopColumn?.(); stopUnlock(); stopDelete(); setNavigateToAnchor(null)
  }
}

// The notebook serves <paper>/app.html and editions/<paper>/<rev12>/app.html.
// Standalone snapshots have no index. Never consult the author's build history.
function PublishedVersions({ revision }: { revision: string }) {
  const base = new URL(FILES_BASE, document.baseURI)
  const root = new URL(/\/editions\/[^/]+\/[a-f0-9]{12}\/$/.test(base.pathname) ? '../../../' : '../', base)
  const [paper, setPaper] = useState<NotebookPaper>()
  useEffect(() => {
    if (FILES_BASE === '/') return
    let active = true
    const here = new URL('app.html', base).href
    void loadNotebookIndex(root.href).then(index => {
      if (active) setPaper(index.papers.find(p => p.editions.some(e =>
        e.revision === revision && e.href && new URL(e.href, root).href === here)))
    }).catch(() => { /* A standalone paper has no notebook. */ })
    return () => { active = false }
  }, [revision])
  if (!paper) return null
  const editions = keptEditions(paper).reverse()
  return <VersionWheel active={editions.findIndex(e => e.revision === revision)}
    entries={editions.map(e => ({
      key: e.revision, hash: e.revision, timestamp: Date.parse(e.publishedAt), text: editionLabel(paper, e),
      href: e.revision === revision ? undefined : new URL(e.href!, root).href,
    }))} />
}

function PaperCanvas({ snapshot }: { snapshot: Snapshot }) {
  const [editor, setEditor] = useState<Editor | null>(null)
  const { paper, pages, content } = snapshot
  const passage = useCallback((crop: Box) => {
    const parts = pages.pages.flatMap(({ bounds }, index) => bounds.collides(crop)
      ? [<PassagePage key={index} content={content} index={index} bounds={bounds} crop={crop} />] : [])
    if (!editor || !parts.length) return null
    return {
      background: <div className="paper-sticky-passage" aria-hidden inert
        style={{ position: 'absolute', inset: 0, overflow: 'hidden', background: 'var(--tlda-canvas-background)' }}>{parts}</div>,
      // Room notes have their own editor. Both layers navigate the paper.
      showInPaper: () => beginJump(editor).centerOnPoint(crop.center, { animation: { duration: 300 } }),
    }
  }, [pages, content, editor])
  const [layerSlot, setLayerSlot] = useState<HTMLDivElement | null>(null)
  const mine = useMemo(() => atom('personal paper notes', true), [])
  const visibility = useMemo(() => (shape: TLShape) =>
    mine.get() || ['svg-page', 'html-page'].includes(shape.type as string) ? 'inherit' as const : 'hidden' as const, [mine])
  const editorRef = useMemo(() => ({ current: editor }), [editor])
  usePanMode(editorRef)
  const headings = useMemo(() => paper.contents.length ? paper.contents : paper.pages.map((_, i) => ({
    title: `Page ${i + 1}`, level: 'section' as const, page: i + 1, y: 0,
  })), [paper])
  const project = useMemo(() => ({ projectName: paper.project, format: 'svg' as const, title: paper.title, pages: pages.pages }), [pages, paper])
  useEffect(() => {
    if (!editor) return
    const stop = installSnapshot(editor, snapshot)
    // tldraw creates the shapes before the shared view paints their SVG.
    // A restored camera can also look at the column or at the zoomed-out map.
    let frame: number
    const checkPaint = () => {
      if (snapshot.failed()) return
      const view = editor.getViewportPageBounds()
      const detail = editor.getZoomLevel() > SPATIAL_MAP_ZOOM
      const painted = pages.pages.filter(p => view.collides(p.bounds)).every(p => {
        const shape = editor.getContainer().querySelector(`[data-shape-id="${CSS.escape(p.shapeId)}"]:not(.tl-shape-background)`)
        return detail ? !!shape?.querySelector('.svg-page-content svg') : !!shape
      })
      if (painted) document.documentElement.dataset.paperReady = 'true'
      else frame = requestAnimationFrame(checkPaint)
    }
    frame = requestAnimationFrame(checkPaint)
    return () => { cancelAnimationFrame(frame); delete document.documentElement.dataset.paperReady; stop() }
  }, [editor, pages, snapshot])
  return <ProjectContext.Provider value={project}><PublishedPaperContext.Provider value={content}>
    <StickyPassage.Provider value={passage}><StickyPlaybackSource.Provider value={personalPlayback}>
    <section className="classroom-reader" aria-label={paper.title} tabIndex={-1}
      onPointerDownCapture={event => {
        // As in the workspace browse tool, keep pointer capture on an SVG link
        // so its click reaches the shared page view.
        if (editor?.isIn('select') && event.target instanceof Element && event.target.closest('.svg-page-content [data-anchor], .svg-page-content [data-href]')) {
          editor?.markEventAsHandled(event.nativeEvent)
        }
      }}>
      <Tldraw shapeUtils={PUBLISHED_PAPER_SHAPES} licenseKey={LICENSE_KEY} assets={INLINE_ASSETS} components={paperComponents} forceMobile
        persistenceKey={paperKey(paper)} getShapeVisibility={visibility}
        onMount={mounted => { ensureEditorPenWheel(mounted, mounted); setEditor(mounted); return () => setEditor(null) }}>
        <DarkModeSync />
        <PublishedVersions revision={paper.revision} />
        <HighlighterButton />
        <PenToolWheel />
        <ToolNameHud />
        <div className="bottom-panels">
          <ReaderPills projectName={paper.project} after={STORE_HTTP && <div ref={setLayerSlot} />} />
        </div>
        <WorkshopEffectsContext.Provider value={false}>
          <DocumentPanel resetOnClose
            header={<div className="paper-details">
              <div><strong>{paper.title}</strong> · <a href={fileUrl(`${paper.targets[0].texBase}.pdf`)} download>PDF</a></div>
              <small title={paper.revision}>Snapshot {paper.revision.slice(0, 12)} · Personal notes stay in this browser</small>
            </div>}
            prefsTab={query => <ClassroomSettings paper query={query} />}
            documentTab={query => <TocTab query={query} paperHeadings={headings} />} />
          <PhoneOverlay />
        </WorkshopEffectsContext.Provider>
        {editor && paper.sections.length > 0 && <AnnotationViewer mainEditor={editor} leanDocView={content.leanDocView} />}
        {editor && <AnnotationViewer mainEditor={editor} />}
      </Tldraw>
      {STORE_HTTP && editor && <PaperRoom origin={STORE_HTTP} paper={paper} editor={editor} mine={mine} layerSlot={layerSlot} />}
    </section>
    </StickyPlaybackSource.Provider></StickyPassage.Provider>
  </PublishedPaperContext.Provider></ProjectContext.Provider>
}

export function PaperReader() {
  useFleetTheme()
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const abort = new AbortController()
    void readSnapshot(abort.signal, setError).then(value => { if (!abort.signal.aborted) setSnapshot(value) })
      .catch(failure => { if (!abort.signal.aborted) setError((failure as Error).message) })
    return () => abort.abort()
  }, [])
  return <main className="classroom-app paper-reader">
    {error && <div role="alert" className="classroom-media-progress">{error}</div>}
    {!error && !snapshot && <div className="classroom-media-progress" role="status">Loading paper…</div>}
    {snapshot && <PaperCanvas snapshot={snapshot} />}
  </main>
}
