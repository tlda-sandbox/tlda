import { useEffect, useMemo, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Tldraw, react, type Editor, type TLCamera } from 'tldraw'
import { TocTab } from '../panels/TocTab'
import { WorkshopEffectsContext } from '../workshopEffects'
import { useFleetTheme } from '../hooks/useFleetTheme'
import { usePanMode } from '../hooks/usePanMode'
import { ClassroomSettings } from './ClassroomSettings'
import { INLINE_ASSETS } from '../inlineAssets'
import { ProjectContext } from '../PanelContext'
import { DocumentPanel, HighlighterButton, PhoneOverlay } from '../DocumentPanel'
import { ReaderPills, readerComponents } from '../document-pages/ReaderControls'
import { DarkModeSync } from '../toolbar/ToolbarComponents'
import { PenToolWheel } from '../overlays/PenToolWheel'
import { ToolNameHud } from '../overlays/ToolNameHud'
import { ensureEditorPenWheel } from '../tools/penToolWheel'
import { classroomToolIds } from './classroomTools'
import { CLASSROOM_SHAPE_UTILS } from './classroomShapeUtils'
import { createHtmlDocumentFromPageInfo } from '../loaders/htmlLoader'
import { createHtmlShapes } from '../loaders/createShapes'
import { canvasIsLicensed } from './homeworkNotebook'
import { keepPrefsInBrowser } from '../preferences'
import { CLASSROOM_PREF_KEYS, CLASSROOM_PREFS_STORAGE_KEY } from './classroomPrefs'
import 'tldraw/tldraw.css'
import '../tldrawChrome.css'
import '../themes.css'
import './ClassroomApp.css'

export interface StaticNotebookHeading {
  title: string
  level: 'part' | 'section' | 'subsection'
  id?: string
  page: number
  y: number
}

export interface StaticNotebookCanvasOptions {
  tldrawKey: string
  title: string
  pageUrl: string
  headings?: StaticNotebookHeading[]
  width?: number
  height?: number
  checkLicense?: (key: string) => Promise<boolean>
}

const staticNotebookComponents = {
  ...readerComponents({ format: 'html', toolIds: classroomToolIds('html') }),
  NavigationPanel: null,
  HelpMenu: null,
}

function staticNotebookKey(pageUrl: string): string {
  try {
    const parsed = new URL(pageUrl, window.location.href)
    return `tlda-static-notebook:${parsed.origin}${parsed.pathname}`
  } catch {
    return `tlda-static-notebook:${pageUrl}`
  }
}

export function StaticNotebookCanvas({
  tldrawKey,
  title,
  pageUrl,
  headings = [],
  width = 1041,
  height = 1200,
}: Omit<StaticNotebookCanvasOptions, 'checkLicense'>) {
  useFleetTheme()
  const [editor, setEditor] = useState<Editor | null>(null)
  const editorRef = useMemo(() => ({ current: editor }), [editor])
  usePanMode(editorRef)

  const storageKey = useMemo(() => staticNotebookKey(pageUrl), [pageUrl])
  const doc = useMemo(() => createHtmlDocumentFromPageInfo('static-notebook', '', [{
    file: 'page.html',
    url: pageUrl,
    width,
    height,
    title,
  }]), [pageUrl, width, height, title])

  const tocHeadings = useMemo(() => headings.length ? headings : [{
    title: title || 'Document',
    level: 'section' as const,
    page: 1,
    y: 0,
  }], [headings, title])

  const project = useMemo(() => ({
    projectName: storageKey,
    format: 'html' as const,
    title: title || 'Notebook',
    pages: doc.pages,
  }), [storageKey, title, doc.pages])

  useEffect(() => {
    if (!editor) return
    const cameraKey = `${storageKey}:camera`
    let savedCamera: TLCamera | undefined
    try {
      const raw = localStorage.getItem(cameraKey)
      if (raw) savedCamera = JSON.parse(raw).camera
    } catch { /* browser storage is optional */ }

    const fixed = new Set(doc.pages.map(page => page.shapeId))
    editor.run(() => {
      // Only create the page shape if browser persistence doesn't already hold it.
      if (!doc.pages.every(page => editor.getShape(page.shapeId))) {
        createHtmlShapes(editor, doc)
      }
    }, { history: 'ignore', ignoreShapeLock: true })

    // Keep the page locked even against "Unlock all" or Erase, matching PaperReader.
    const stopUnlock = editor.sideEffects.registerBeforeChangeHandler('shape', (before, after) =>
      fixed.has(before.id) && !after.isLocked ? before : after)
    const stopDelete = editor.sideEffects.registerBeforeDeleteHandler('shape', shape => {
      if (fixed.has(shape.id)) return false
    })

    const z = Math.max(0.1, Math.min(1.5, (editor.getViewportScreenBounds().w - 32) / doc.pages[0].width))
    editor.setCamera(savedCamera ?? { x: 16 / z, y: 16 / z, z })

    let timer: ReturnType<typeof setTimeout>
    const saveCamera = () => {
      try {
        localStorage.setItem(cameraKey, JSON.stringify({ camera: editor.getCamera() }))
      } catch { /* optional */ }
    }
    const stopCamera = react('keep static notebook camera', () => {
      editor.getCamera()
      clearTimeout(timer)
      timer = setTimeout(saveCamera, 300)
    })
    window.addEventListener('pagehide', saveCamera)
    return () => {
      stopCamera()
      clearTimeout(timer)
      saveCamera()
      window.removeEventListener('pagehide', saveCamera)
      stopUnlock()
      stopDelete()
    }
  }, [editor, doc, storageKey])

  return (
    <ProjectContext.Provider value={project}>
      <main className="classroom-app paper-reader">
        <section className="classroom-reader" aria-label={title || 'Notebook'} tabIndex={-1}>
          <Tldraw
            shapeUtils={CLASSROOM_SHAPE_UTILS}
            licenseKey={tldrawKey}
            assets={INLINE_ASSETS}
            components={staticNotebookComponents}
            forceMobile
            persistenceKey={typeof indexedDB !== 'undefined' ? storageKey : undefined}
            onMount={mounted => {
              ensureEditorPenWheel(mounted, mounted)
              setEditor(mounted)
              return () => setEditor(null)
            }}
          >
            <DarkModeSync />
            <HighlighterButton />
            <PenToolWheel />
            <ToolNameHud />
            <div className="bottom-panels">
              <ReaderPills projectName={storageKey} />
            </div>
            <WorkshopEffectsContext.Provider value={false}>
              <DocumentPanel
                resetOnClose
                header={
                  <div className="paper-details">
                    <div><strong>{title || 'Notebook'}</strong></div>
                    <small>Personal notes stay in this browser</small>
                  </div>
                }
                prefsTab={query => <ClassroomSettings paper query={query} />}
                documentTab={query => <TocTab query={query} paperHeadings={tocHeadings} />}
              />
              <PhoneOverlay />
            </WorkshopEffectsContext.Provider>
          </Tldraw>
          <div id="classroom-notebook-overlay-host" className="classroom-notebook-overlay-host" />
        </section>
      </main>
    </ProjectContext.Provider>
  )
}

/**
 * Lift a standalone Quarto HTML page onto tlda's static tldraw canvas when
 * `tldrawKey` is licensed for this origin. Returns `null` when unlicensed so
 * `notebook/1.js` falls back cleanly to the plain interactive Quarto notebook.
 */
export async function mountStaticNotebookCanvas(
  options: StaticNotebookCanvasOptions,
): Promise<{ unmount: () => void } | null> {
  const key = String(options.tldrawKey || '').trim()
  if (!key) return null
  const licensed = await (options.checkLicense ? options.checkLicense(key) : canvasIsLicensed(key))
  if (!licensed) return null

  keepPrefsInBrowser(CLASSROOM_PREF_KEYS, CLASSROOM_PREFS_STORAGE_KEY)
  const container = document.createElement('div')
  container.id = 'tlda-static-notebook-canvas-root'
  container.style.cssText = 'position:fixed;inset:0;width:100vw;height:100dvh;margin:0;padding:0;overflow:hidden;z-index:2147483640;background:var(--tlda-canvas-background,#e9eaf2);'
  document.body.replaceChildren(container)
  const root: Root = createRoot(container)
  root.render(
    <StaticNotebookCanvas
      tldrawKey={key}
      title={options.title}
      pageUrl={options.pageUrl}
      headings={options.headings}
      width={options.width}
      height={options.height}
    />,
  )
  return {
    unmount() {
      root.unmount()
      container.remove()
    },
  }
}

;(globalThis as typeof globalThis & { TldaStaticNotebookCanvas?: { mountStaticNotebookCanvas: typeof mountStaticNotebookCanvas } }).TldaStaticNotebookCanvas = {
  mountStaticNotebookCanvas,
}
