import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Tldraw, react, useEditor, type Editor, type TLCamera, type TLRecord } from 'tldraw'
import katex from 'katex'
import { LICENSE_KEY, STORE_HTTP } from '../activeConfig'
import { PaperFeedback } from './PaperFeedback'
import { INLINE_ASSETS } from '../inlineAssets'
import { AnnotationViewer } from '../overlays/AnnotationViewer'
import { ProjectContext } from '../PanelContext'
import { DocumentPanel, HighlighterButton, PhoneOverlay } from '../DocumentPanel'
import { FormatToolbar } from '../toolbar/FormatToolbar'
import { DarkModeSync, PenHelperButtons } from '../toolbar/ToolbarComponents'
import { PenToolWheel } from '../overlays/PenToolWheel'
import { ToolNameHud } from '../overlays/ToolNameHud'
import { ensureEditorPenWheel } from '../tools/penToolWheel'
import { pdfToCanvas } from '../synctexAnchor'
import { classroomToolIds } from './classroomTools'
import { createSvgDocumentLayout } from '../loaders/svgLoader'
import { createHtmlDocumentFromPageInfo } from '../loaders/htmlLoader'
import { createSvgShapes, createHtmlShapes } from '../loaders/createShapes'
import { BESIDE_PAPER_ROLE, besidePaperX, placeBesidePaper, stackBesidePaper, paperPageTop } from '../loaders/besidePaper'
import { getPaperLeanSections, isPaperLeanHidden, registerPaperLeanEditor, subscribePaperLeanVisibility } from '../paperLeanVisibility'
import { LeanCircuit } from '../LeanCircuit'
import { PaperLeanTogglePill } from '../pills/PaperLeanTogglePill'
import { SPATIAL_MAP_ZOOM } from '../spatialDocumentWorld'
import { setNavigateToAnchor } from '../stores/anchorIndex'
import { FILES_BASE } from '../pageSource'
import { fetchText, fileUrl, openPaper, type Paper, type PaperHeading, type PaperReference } from './paperSource'
import { openPaperReference, PublishedPaperContext, PUBLISHED_PAPER_SHAPES, type PublishedPaperContent } from './publishedPaperHost'

const tools = classroomToolIds('svg')

function PaperLeanLayer() {
  const editor = useEditor()
  const sections = useSyncExternalStore(subscribePaperLeanVisibility, () => getPaperLeanSections(editor))
  const hidden = useSyncExternalStore(subscribePaperLeanVisibility, () => isPaperLeanHidden(editor))
  if (!sections.length) return null
  if (!hidden) return <LeanCircuit />
  // Keep the measured frames mounted so showing Lean preserves its position.
  const selectors = sections.map(s => `.paper-reader [data-shape-id="${CSS.escape(s.shapeId)}"]:not(.annotation-viewer *)`)
  return <style>{selectors.join(',') + ' {visibility:hidden!important;opacity:0!important;pointer-events:none!important}'}</style>
}

const readerComponents = {
  OnTheCanvas: PaperLeanLayer,
  PageMenu: null, MainMenu: null, SharePanel: null, CursorChatBubble: null, NavigationPanel: null, HelpMenu: null,
  Toolbar: () => <FormatToolbar toolIds={tools} />, HelperButtons: () => <PenHelperButtons />,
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
  let dx = 0, dy = 0
  const x = besidePaperX(pages.pages)
  const tops = sections.map(s => paperPageTop(pages.pages, s.paperPage))
  function restack() {
    const shapes = sections.map(s => editor.getShape(s.shapeId))
    const ys = stackBesidePaper(tops.map(t => t === null ? null : t + dy), shapes.map(s => s && 'h' in s.props ? Number(s.props.h) : 0), pages.pages[0].bounds.y + dy)
    const moves = shapes.flatMap((s, i) => s && (s.x !== x + dx || s.y !== ys[i]) ? [{ ...s, x: x + dx, y: ys[i] } as TLRecord] : [])
    if (moves.length) editor.store.put(moves)
  }
  const stopSize = editor.sideEffects.registerAfterChangeHandler('shape', (before, after) => {
    if (sections.some(s => s.shapeId === after.id) && 'h' in before.props && 'h' in after.props && before.props.h !== after.props.h) restack()
  })
  const unregister = registerPaperLeanEditor(editor, paper.project, sections, {
    minimumX: () => x, paperPage: (target, number) => pages.pages.find(p => p.targetName === target && p.pageInTarget === number),
    moveBy: (x, y) => { dx = Math.max(0, dx + x); dy += y; restack(); return true },
  })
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
    stopUnlock(); stopDelete(); stopSize(); unregister(); setNavigateToAnchor(null)
  }
}

function PaperContents({ editor, snapshot: { paper, pages }, query }: { editor: Editor; snapshot: Snapshot; query: string }) {
  const entries = paper.contents.length ? paper.contents : paper.pages.map((_, i) => ({
    title: `Page ${i + 1}`, level: 'section' as const, page: i + 1, y: 0,
  }))
  const rows = entries.filter(row => row.title.toLowerCase().includes(query.trim().toLowerCase()))
  function jump(row: PaperHeading) {
    const page = pages.pages[row.page - 1]
    const pos = pdfToCanvas(row.page, 0, row.y, pages.pages)
    if (!pos) return
    const viewport = editor.getViewportPageBounds()
    editor.centerOnPoint({ x: page.bounds.x + page.bounds.w / 2, y: pos.y + viewport.h * 0.35 }, { animation: { duration: 300 } })
    window.dispatchEvent(new CustomEvent('toc-toggle', { detail: { open: false } }))
  }
  return <nav className="doc-panel-content" aria-label="Table of contents">
    {!rows.length && <div className="classroom-message">No matching headings</div>}
    {rows.map((row, i) => <button type="button" key={i} className={`toc-item ${row.level}`} onClick={() => jump(row)}>
      <span className="toc-title">{row.title.split(/\$([^$]+)\$/).map((part, n) => n % 2
        ? <span key={n} dangerouslySetInnerHTML={{ __html: katex.renderToString(part, { throwOnError: false }) }} />
        : part)}</span>
      {paper.contents.length > 0 && <span className="toc-item-type">{row.page}</span>}
    </button>)}
  </nav>
}

function PaperCanvas({ snapshot }: { snapshot: Snapshot }) {
  const [editor, setEditor] = useState<Editor | null>(null)
  const { paper, pages, content } = snapshot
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
    <section className="classroom-reader" aria-label={paper.title} tabIndex={-1}
      onPointerDownCapture={event => {
        // As in the workspace browse tool, keep pointer capture on an SVG link
        // so its click reaches the shared page view.
        if (editor?.isIn('select') && event.target instanceof Element && event.target.closest('.svg-page-content [data-anchor], .svg-page-content [data-href]')) {
          editor?.markEventAsHandled(event.nativeEvent)
        }
      }}>
      <Tldraw shapeUtils={PUBLISHED_PAPER_SHAPES} licenseKey={LICENSE_KEY} assets={INLINE_ASSETS} components={readerComponents} forceMobile
        persistenceKey={paperKey(paper)}
        onMount={mounted => { ensureEditorPenWheel(mounted, mounted); setEditor(mounted); return () => setEditor(null) }}>
        <DarkModeSync />
        <HighlighterButton />
        <PenToolWheel />
        <ToolNameHud />
        <DocumentPanel resetOnClose documentTab={query => editor && <PaperContents editor={editor} snapshot={snapshot} query={query} />} />
        <PhoneOverlay />
        {editor && <AnnotationViewer mainEditor={editor} />}
      </Tldraw>
      {STORE_HTTP && editor && <PaperFeedback origin={STORE_HTTP} paper={paper} pages={pages.pages} editor={editor} />}
    </section>
  </PublishedPaperContext.Provider></ProjectContext.Provider>
}

export function PaperReader() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const abort = new AbortController()
    void readSnapshot(abort.signal, setError).then(value => { if (!abort.signal.aborted) setSnapshot(value) })
      .catch(failure => { if (!abort.signal.aborted) setError((failure as Error).message) })
    return () => abort.abort()
  }, [])
  const paper = snapshot?.paper
  return <main className="classroom-app paper-reader">
    <header className="classroom-toolbar">
      <strong>{paper?.title || 'Paper'}</strong>
      {paper && <a href={fileUrl(`${paper.targets[0].texBase}.pdf`)} download>PDF</a>}
      {paper && paper.sections.length > 0 && <PaperLeanTogglePill projectName={paper.project} />}
      {paper?.revision && <span title={`Published snapshot of revision ${paper.revision}`}>Snapshot {paper.revision.slice(0, 12)}</span>}
      {paper && <span>{STORE_HTTP ? 'Personal notes stay in this browser' : 'Notes stay in this browser'}</span>}
    </header>
    {error && <div role="alert" className="classroom-media-progress">{error}</div>}
    {!error && !snapshot && <div className="classroom-media-progress" role="status">Loading paper…</div>}
    {snapshot && <PaperCanvas snapshot={snapshot} />}
  </main>
}
