import { useEffect, useMemo, useState } from 'react'
import { Tldraw, react, type Editor, type TLCamera, type TLRecord } from 'tldraw'
import { LICENSE_KEY } from '../activeConfig'
import { INLINE_ASSETS } from '../inlineAssets'
import { AnnotationViewer } from '../overlays/AnnotationViewer'
import { ProjectContext } from '../PanelContext'
import { createSvgDocumentLayout } from '../loaders/svgLoader'
import { createHtmlDocumentFromPageInfo } from '../loaders/htmlLoader'
import { createSvgShapes, createHtmlShapes } from '../loaders/createShapes'
import { BESIDE_PAPER_ROLE, besidePaperX, placeBesidePaper, stackBesidePaper, paperPageTop } from '../loaders/besidePaper'
import { registerPaperLeanEditor } from '../paperLeanVisibility'
import { SPATIAL_MAP_ZOOM } from '../spatialDocumentWorld'
import { setNavigateToAnchor } from '../stores/anchorIndex'
import { FILES_BASE } from '../pageSource'
import { fetchText, fileUrl, openPaper } from './paperSource'
import { openPaperReference, PublishedPaperContext, PUBLISHED_PAPER_SHAPES, type PublishedPaperContent } from './publishedPaperHost'

const readerComponents = { PageMenu: null, MainMenu: null, SharePanel: null, CursorChatBubble: null, Toolbar: null, StylePanel: null, NavigationPanel: null, HelpMenu: null, ActionsMenu: null, QuickActions: null }

async function readSnapshot(signal: AbortSignal, progress: (message: string) => void) {
  const paper = await openPaper()
  const pages = createSvgDocumentLayout(paper.project, FILES_BASE, [{ name: paper.target, title: paper.title,
    pages: paper.pages.length, pageSizes: paper.pages, basePath: FILES_BASE }])
  const parts = createHtmlDocumentFromPageInfo(paper.project + '--parts', FILES_BASE, paper.sections.map(s => ({
    file: s.file, width: s.width, height: s.height, tldaRole: BESIDE_PAPER_ROLE, paperPage: { target: s.target, page: s.page }, paperLeanEntries: s.entries,
  })))
  const svg: string[] = []
  const destinations = new Map<string, { page: number; top: number; height: number }>()
  for (const [i, page] of paper.pages.entries()) {
    const text = await fetchText(page.file, signal)
    signal.throwIfAborted()
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml')
    const root = doc.documentElement
    if (root.localName !== 'svg' || doc.querySelector('parsererror')) throw new Error(`Published page ${page.file} is not an SVG document.`)
    svg.push(text)
    const [, minY, , height] = (root.getAttribute('viewBox') || '').trim().split(/\s+/).map(Number)
    for (const view of root.querySelectorAll('view[id][viewBox]')) {
      const [, y, , h] = view.getAttribute('viewBox')!.trim().split(/\s+/).map(Number)
      if (height > 0 && Number.isFinite(y) && h > 0) destinations.set(view.id, { page: i, top: (y - minY) / height, height: h / height })
    }
    progress(`Loaded page ${i + 1} of ${paper.pages.length}`)
  }
  const names = Object.fromEntries(Object.entries(paper.references).flatMap(([label, ref]) => ref.name ? [[label, ref.name]] : []))
  const content: PublishedPaperContent = {
    svg, readCrefNames: async () => names,
    // This viewer and its store exist only in this signed-out browser tab.
    owner: { userId: 'reader', deviceId: crypto.randomUUID() },
    destination(anchor, target) {
      if (target && target !== paper.target) return undefined
      const dest = destinations.get(anchor)
      const page = dest ? pages.pages[dest.page] : pages.pages[(paper.references[anchor]?.page ?? 0) - 1]
      if (!page) return undefined
      const { x, y, w, h } = page.bounds
      const top = Math.max(0, Math.min(1, dest?.top ?? 0))
      return { shapeId: page.shapeId, bounds: { x, y: y + top * h, w, h: Math.max(1, Math.min(1 - top, dest?.height ?? 1) * h) } }
    },
  }
  return { paper, pages, parts, content }
}

type Snapshot = Awaited<ReturnType<typeof readSnapshot>>

function installSnapshot(editor: Editor, { paper, pages, parts, content }: Snapshot) {
  const key = `tlda-paper:${paper.project}@${paper.revision}`
  let camera: TLCamera | undefined
  try { camera = JSON.parse(localStorage.getItem(key) ?? '{}').camera } catch { /* local storage is optional */ }
  const sections = placeBesidePaper(parts.pages, pages.pages, editor.getCurrentPageId())
  editor.updateInstanceState({ isReadonly: false })
  try {
    editor.run(() => {
      createSvgShapes(editor, pages)
      if (sections.length) createHtmlShapes(editor, { ...parts, pages: sections })
    }, { history: 'ignore', ignoreShapeLock: true })
  } finally { editor.updateInstanceState({ isReadonly: true }) }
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
    minimumX: () => x, paperPage: (target, number) => target === paper.target ? pages.pages[number - 1] : undefined,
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
    stopSize(); unregister(); setNavigateToAnchor(null)
  }
}

function PaperCanvas({ snapshot }: { snapshot: Snapshot }) {
  const [editor, setEditor] = useState<Editor | null>(null)
  const { paper, pages, content } = snapshot
  const project = useMemo(() => ({ projectName: paper.project, title: paper.title, pages: pages.pages }), [pages, paper])
  useEffect(() => {
    if (!editor) return
    const stop = installSnapshot(editor, snapshot)
    // tldraw creates the shapes before the shared view paints their SVG.
    // A restored camera can also look at the column or at the zoomed-out map.
    let frame: number
    const checkPaint = () => {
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
        if (event.target instanceof Element && event.target.closest('.svg-page-content [data-anchor], .svg-page-content [data-href]')) {
          editor?.markEventAsHandled(event.nativeEvent)
        }
      }}>
      <Tldraw shapeUtils={PUBLISHED_PAPER_SHAPES} licenseKey={LICENSE_KEY} assets={INLINE_ASSETS} components={readerComponents} forceMobile
        onMount={mounted => { mounted.updateInstanceState({ isReadonly: true }); setEditor(mounted); return () => setEditor(null) }}>
        {editor && <AnnotationViewer mainEditor={editor} />}
      </Tldraw>
    </section>
  </PublishedPaperContext.Provider></ProjectContext.Provider>
}

export function PaperReader() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [progress, setProgress] = useState('Loading paper…')
  const [error, setError] = useState('')
  useEffect(() => {
    const abort = new AbortController()
    void readSnapshot(abort.signal, setProgress).then(value => { if (!abort.signal.aborted) setSnapshot(value) })
      .catch(failure => { if (!abort.signal.aborted) setError((failure as Error).message) })
    return () => abort.abort()
  }, [])
  const paper = snapshot?.paper
  return <main className="classroom-app paper-reader">
    <header className="classroom-toolbar">
      <strong>{paper?.title || 'Paper'}</strong>
      {paper && <a href={fileUrl(`${paper.target}.pdf`)} download>PDF</a>}
      {paper?.revision && <span title={`Published snapshot of revision ${paper.revision}`}>Snapshot {paper.revision.slice(0, 12)}</span>}
    </header>
    {error && <div role="alert" className="classroom-message">{error}</div>}
    {!error && !snapshot && <div className="classroom-media-progress" role="status">{progress}</div>}
    {snapshot && <PaperCanvas snapshot={snapshot} />}
  </main>
}
