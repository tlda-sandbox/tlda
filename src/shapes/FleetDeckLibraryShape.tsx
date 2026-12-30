import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import {
  stopEventPropagation,
  useEditor,
  type TLBaseShape,
} from 'tldraw'
import {
  parseDeckOutline,
  type DeckOutlineSectionNode,
  type DeckOutlineSlideNode,
} from '../../shared/deck-outline.mjs'
import {
  copyToClipboardAndVimRegister,
  extractSlideCopyItems,
  formatProvenanceAttr,
  stampCopiedDeckMaterial,
  type CopyableDeckKind,
  type SlideCopyableBlock,
  type SlideCopyableNote,
} from '../deckLibraryCopy'
import {
  createOutlineRichHtmlRenderer,
  extractQmdMacros,
  renderLibraryItemBodyHtml,
  type KatexMacroMap,
  type OutlineRichHtml,
} from '../deckOutlineRichText'
import {
  deckPagePath,
  deckSlideHref,
  fetchDeckSource,
  listLibraryProjects,
  listProjectLibraryFiles,
  resolveLibraryAssetUrl,
  searchLibraryIndex,
  type LibraryProjectSummary,
  type LibrarySearchHit,
} from '../deckOutlineSources'
import { buildLibraryLinkHref, pickDefaultLibraryFile } from '../../shared/library-link.mjs'
import { consumePendingLibraryFocus, insertTextIntoOpenChatComposer } from '../libraryLink'
import { openSourceAt } from '../sourceEditorJump'
import { fetchProofInfo } from '../docInfoCache'
import { getSourceAnchorStatic } from '../synctexLookup'
import { PDF_HEIGHT, PDF_WIDTH } from '../layoutConstants'
import { SYNCTEX_VIEWBOX_OFFSET } from '../synctexAnchor'
import type { LabelRegionInfo } from '../docLinks'
import { createDocCard, paperCardPoint, type LibraryCardMeta } from './InlineDocShape'
import { useProjectPreambleMacros } from '../fleet/useProjectPreambleMacros'
import { fetchShadowVersions, fetchSourceRevisions, type ShadowVersion } from '../historyStore'
import { htmlSourceLineAnchorAtCanvasPoint } from '../htmlSourceAnchors'
import { slideIframe } from '../deckNavHandshake'
import { currentSpeakerNoteLine } from '../deckLibrarySpeakerNote'
import { getActiveMacros } from '../katexMacros'
import { ProjectContext } from '../PanelContext'
import { subscribePref } from '../preferences'
import { readabilityStyleVars } from '../readabilityProfile'
import { SlidePicture } from '../SlidePicture'
import { loadPictureDeck, type PictureDeck } from '../slidePictures'
import { pictureCopyBoxes, sectionPictureNode, titlePictureNode } from '../deckLibraryPictures'
import { showAnySlidePreview } from '../sourceSlideHover'
import { onBuildProgressSignal } from '../useYjsSync'
import { getMainEditor } from '../wm/editor-host-bridge'
import { parseLibraryCaptureSections } from '../../shared/library-capture.mjs'
import { FleetPanelButtonGroup } from './FleetPanelChrome'
import { DeckLibraryPicker } from './DeckLibraryPicker'
import { isTwoMarginLayoutShape } from './fleet-layout-plan'
import { restoreFleetPanel } from './fleet-maximize'
import './fleet-chat.css'
import './fleet-deck-library.css'

export type DeckLibraryLayout = 'tiles' | 'stream'
type SlideScopeFilter = 'library' | 'staged' | 'all'

export interface FleetDeckLibraryShapeProps {
  w: number
  h: number
  userId: string
  deviceId: string
  sourceProject?: string
  sourceFile?: string
  sourceRevision?: string
  layout?: string
  showNotes?: boolean
  query?: string
}

declare module 'tldraw' {
  export interface TLGlobalShapePropsMap {
    'fleet-deck-library': FleetDeckLibraryShapeProps
  }
}

export type FleetDeckLibraryShape = TLBaseShape<'fleet-deck-library', FleetDeckLibraryShapeProps>

function UniversalCopyButton({
  title,
  onCopy,
  className = '',
}: {
  title: string
  onCopy: () => void
  className?: string
}) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }, [])

  const handleClick = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation()
    e.preventDefault()
    onCopy()
    setCopied(true)
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setCopied(false)
    }, 1200)
  }

  return (
    <button
      type="button"
      className={`fleet-deck-copy-btn${copied ? ' is-copied' : ''}${className ? ` ${className}` : ''}`}
      title={copied ? 'Copied' : title}
      aria-label={copied ? 'Copied' : title}
      onPointerDown={stopEventPropagation}
      onClick={handleClick}
    >
      {copied ? (
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path
            d="M3.2 8.4l3.1 3.1 6.5-6.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <rect
            x="5.2"
            y="5.2"
            width="8.2"
            height="8.2"
            rx="1.3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M3.8 10.6H3.2A1.3 1.3 0 0 1 1.9 9.3V3.2A1.3 1.3 0 0 1 3.2 1.9h6.1a1.3 1.3 0 0 1 1.3 1.3v.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
      )}
    </button>
  )
}

function stripHeadingLine(rawSource: string): string {
  const lines = String(rawSource || '').replace(/\r\n?/g, '\n').split('\n')
  if (lines.length && /^#{1,2}[ \t]+\S/.test(lines[0])) {
    return lines.slice(1).join('\n').trim()
  }
  return lines.join('\n').trim()
}

function TransientActionButton({
  label,
  title,
  onAction,
}: {
  label: string
  title: string
  onAction: () => void | Promise<void>
}) {
  const [done, setDone] = useState(false)
  const timerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
  }, [])
  return (
    <button
      type="button"
      className={`fleet-deck-library-action-btn${done ? ' is-done' : ''}`}
      title={done ? `${label} done` : title}
      aria-label={done ? `${label} done` : title}
      onPointerDown={stopEventPropagation}
      onClick={e => {
        e.stopPropagation()
        e.preventDefault()
        void onAction()
        setDone(true)
        if (timerRef.current !== null) window.clearTimeout(timerRef.current)
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null
          setDone(false)
        }, 1200)
      }}
    >
      {done ? '✓' : label}
    </button>
  )
}

function DeckLibrarySlidePreviewBox({
  slide, deckHtmlPath, pictureDeck, project, file, sourceRevision, wholeSlideRaw, blocks, onCopyMaterial, onPullToChat, onPinCard, renderRich, renderRichBody,
}: {
  slide: DeckOutlineSlideNode
  deckHtmlPath: string
  pictureDeck: PictureDeck | null
  project: string
  file: string
  sourceRevision: string
  wholeSlideRaw: string
  blocks: SlideCopyableBlock[]
  onCopyMaterial: (rawText: string, kind: CopyableDeckKind, slideIdHint?: string) => void
  onPullToChat: (slide: DeckOutlineSlideNode) => void | Promise<void>
  onPinCard: (slide: DeckOutlineSlideNode) => void
  renderRich: (text: string) => OutlineRichHtml
  renderRichBody: (rawSource: string) => OutlineRichHtml
}) {
  const captureMeta = useMemo(() => {
    const found = parseLibraryCaptureSections(wholeSlideRaw || slide.rawSource || '')
    return found[0] || null
  }, [wholeSlideRaw, slide.rawSource])

  return <div className="fleet-deck-library-preview-box">
    {deckHtmlPath ? <SlidePicture project={project} file={file} slideId={slide.id} title={slide.title} documentPath={deckHtmlPath} deck={pictureDeck}>
      {(picture, current) => current && sourceRevision.startsWith(picture.sourceRevision) && picture.sourceRevision
        ? <div className="fleet-deck-library-hit-layer">
          {pictureCopyBoxes(picture.sourceBoxes, file, blocks).map(item =>
            <div key={item.block.id} className={`fleet-deck-library-block-zone is-${item.block.kind}`}
              style={{ left: `${item.left * 100}%`, top: `${item.top * 100}%`, width: `${item.width * 100}%`, height: `${item.height * 100}%` }}>
              {item.block.kind === 'bullet' && <button type="button" className="fleet-deck-library-bullet-marker-hit"
                title="Copy bullet" onClick={e => { e.stopPropagation(); onCopyMaterial(item.block.rawText, 'bullet') }} />}
              <UniversalCopyButton title={item.block.label} onCopy={() => onCopyMaterial(item.block.rawText, item.block.kind)} />
            </div>)}
        </div> : null}
    </SlidePicture> : <div className="fleet-deck-library-fallback-card">
      <div className="fleet-deck-library-fallback-title" dangerouslySetInnerHTML={renderRich(slide.title)} />
      {slide.rawSource
        ? <div className="fleet-deck-library-rich-body" dangerouslySetInnerHTML={renderRichBody(slide.rawSource)} />
        : blocks.map(block => <div key={block.id} className="fleet-deck-library-fallback-item">
          {block.kind === 'bullet' ? <span className="fleet-deck-library-fallback-bullet"
            title="Click bullet marker to copy bullet" onClick={event => {
              event.stopPropagation()
              onCopyMaterial(block.rawText, 'bullet')
            }}>•</span> : <span className="fleet-outline-preview-tag">{block.tag} </span>}
          <span dangerouslySetInnerHTML={renderRich(block.text)} />
          <UniversalCopyButton title={block.label} onCopy={() => onCopyMaterial(block.rawText, block.kind)} />
        </div>)}
    </div>}
    <div className="fleet-deck-library-slide-copy">
      <TransientActionButton
        label="Chat"
        title="Pull link to chat composer (also copies link; never auto-sends)"
        onAction={() => onPullToChat(slide)}
      />
      <TransientActionButton
        label="Pin"
        title="Pin as drawable card beside page (0 manuscript edits)"
        onAction={() => onPinCard(slide)}
      />
      {captureMeta?.editable === true && typeof captureMeta.itemId === 'string' && (
        <button
          type="button"
          className="fleet-source-editor-face-btn fleet-deck-library-open"
          title="Reopen editable native drawing on canvas (edits save as next version)"
          onClick={event => {
            event.stopPropagation()
            if (event.currentTarget.closest('.fleet-maximized-panel')) restoreFleetPanel()
            window.dispatchEvent(new CustomEvent('tlda-library-capture-reopen', {
              detail: { project, itemId: captureMeta.itemId, libraryFile: file },
            }))
          }}
        >
          Reopen
        </button>
      )}
      {deckHtmlPath && <button type="button" className="fleet-source-editor-face-btn fleet-deck-library-open" onClick={event => {
        event.stopPropagation()
        const near = event.currentTarget.getBoundingClientRect()
        if (event.currentTarget.closest('.fleet-maximized-panel')) restoreFleetPanel()
        void showAnySlidePreview(`${deckHtmlPath}#${encodeURIComponent(slide.id)}`, near, 'library-open')
      }}>Open</button>}
      {wholeSlideRaw && <UniversalCopyButton
        title="Promote copy to source (strips .library/.staged/for= and stamps provenance)"
        onCopy={() => onCopyMaterial(wholeSlideRaw, 'slide', slide.id)}
      />}
    </div>
  </div>
}

function useFleetStyleVars(): CSSProperties {
  const [vars, setVars] = useState(() => readabilityStyleVars() as CSSProperties)
  useEffect(() => subscribePref(() => setVars(readabilityStyleVars() as CSSProperties)), [])
  return vars
}

function resolveOpenDeckSourceFile(mainEditor: any, fallbackFile?: string): string {
  if (fallbackFile && /\.qmd$/i.test(fallbackFile)) return fallbackFile.replace(/^\.\//, '')
  const shapes = mainEditor?.getCurrentPageShapes?.() || []
  for (const s of shapes) {
    if (s?.type === 'html-page' && typeof s.props?.source === 'string' && /\.qmd$/i.test(s.props.source)) {
      return s.props.source.replace(/^\.\//, '')
    }
  }
  for (const s of shapes) {
    if (s?.type === 'fleet-source-editor' && typeof s.props?.file === 'string' && /\.qmd$/i.test(s.props.file)) {
      return s.props.file.replace(/^\.\//, '')
    }
  }
  return fallbackFile ? fallbackFile.replace(/^\.\//, '') : ''
}

function currentDeckSourceLineInViewport(mainEditor: any): number | null {
  if (!mainEditor) return null
  const vp = mainEditor.getViewportPageBounds?.()
  if (!vp) return null
  const cx = Number(vp.minX ?? vp.x ?? 0) + Number(vp.width ?? vp.w ?? 0) / 2
  const cy = Number(vp.minY ?? vp.y ?? 0) + Number(vp.height ?? vp.h ?? 0) / 2
  const shapes = (mainEditor.getCurrentPageShapes?.() || []).filter((s: any) => s?.type === 'html-page')
  for (const s of shapes) {
    const bounds = mainEditor.getShapePageBounds?.(s.id)
    const anchor = htmlSourceLineAnchorAtCanvasPoint(s, bounds, { x: cx, y: cy })
    if (anchor?.anchored && anchor.line) return anchor.line
  }
  return null
}

function currentPaperViewportPlace(
  mainEditor: any,
  projectName: string,
  labelRegions: Record<string, LabelRegionInfo> | null,
): Promise<{ line: number | null; file: string | null; labels: string[] }> {
  if (!mainEditor) return Promise.resolve({ line: null, file: null, labels: [] })
  const vp = mainEditor.getViewportPageBounds?.()
  if (!vp) return Promise.resolve({ line: null, file: null, labels: [] })
  const cx = Number(vp.minX ?? vp.x ?? 0) + Number(vp.width ?? vp.w ?? 0) / 2
  const cy = Number(vp.minY ?? vp.y ?? 0) + Number(vp.height ?? vp.h ?? 0) / 2
  const svgPages = (mainEditor.getCurrentPageShapes?.() || []).filter((s: any) => s?.type === 'svg-page')
  let bestPage: { shape: any; bounds: any; dist: number } | null = null
  for (const s of svgPages) {
    const b = mainEditor.getShapePageBounds?.(s.id)
    if (!b) continue
    const minY = Number(b.minY ?? b.y ?? 0)
    const maxY = minY + Number(b.height ?? b.h ?? 0)
    const dist = cy < minY ? minY - cy : cy > maxY ? cy - maxY : 0
    if (!bestPage || dist < bestPage.dist) bestPage = { shape: s, bounds: b, dist }
  }
  if (!bestPage) return Promise.resolve({ line: null, file: null, labels: [] })
  const page = Number(bestPage.shape.props?.pageIndex ?? 0) + 1
  const bx = Number(bestPage.bounds.minX ?? bestPage.bounds.x ?? 0)
  const by = Number(bestPage.bounds.minY ?? bestPage.bounds.y ?? 0)
  const bw = Number(bestPage.bounds.width ?? bestPage.bounds.w ?? PDF_WIDTH) || PDF_WIDTH
  const bh = Number(bestPage.bounds.height ?? bestPage.bounds.h ?? PDF_HEIGHT) || PDF_HEIGHT
  const pdfX = ((cx - bx) / bw) * PDF_WIDTH - SYNCTEX_VIEWBOX_OFFSET
  const pdfY = ((cy - by) / bh) * PDF_HEIGHT - SYNCTEX_VIEWBOX_OFFSET
  const labels: string[] = []
  if (labelRegions) {
    const ranked: Array<{ label: string; dist: number }> = []
    for (const [label, info] of Object.entries(labelRegions)) {
      if (!info || info.page !== page) continue
      const top = Number(info.yTop ?? 0)
      const bottom = Number(info.yBottom ?? top)
      const dist = pdfY < top ? top - pdfY : pdfY > bottom ? pdfY - bottom : 0
      ranked.push({ label, dist })
    }
    ranked.sort((a, b) => a.dist - b.dist)
    for (const item of ranked.slice(0, 6)) labels.push(item.label)
  }
  return getSourceAnchorStatic(projectName, page, Math.max(0, pdfX), Math.max(0, pdfY))
    .then(anchor => ({
      line: anchor?.line ?? null,
      file: anchor?.file ?? null,
      labels,
    }))
    .catch(() => ({ line: null, file: null, labels }))
}

function anchorMatchesTarget(
  anchor: string | null | undefined,
  target: { line: number | null; file: string | null; labels: string[]; slideId?: string | null },
): boolean {
  if (!anchor) return false
  const clean = anchor.trim()
  if (!clean) return false
  if (target.slideId && clean === target.slideId) return true
  if (target.labels.includes(clean)) return true
  const fileLine = clean.match(/^(.+):(\d+)$/)
  if (fileLine && target.line != null) {
    const wantedFile = fileLine[1].replace(/^\.\//, '')
    const wantedLine = Number(fileLine[2])
    if (Math.abs(wantedLine - target.line) <= 25 && (!target.file || target.file.replace(/^\.\//, '') === wantedFile)) {
      return true
    }
  }
  if (/^\d+$/.test(clean) && target.line != null) {
    return Math.abs(Number(clean) - target.line) <= 25
  }
  return false
}

export function FleetDeckLibraryComponent({ shape }: { shape: FleetDeckLibraryShape }) {
  const editor = useEditor()
  const mainEditor = getMainEditor(editor) || editor
  const doc = useContext(ProjectContext)
  const styleVars = useFleetStyleVars()

  const hostProject = doc?.projectName || ''
  const selectedProject: string = typeof shape.props.sourceProject === 'string' ? shape.props.sourceProject : ''
  const selectedFile: string = typeof shape.props.sourceFile === 'string' ? shape.props.sourceFile : ''
  const selectedRevision: string = typeof shape.props.sourceRevision === 'string' ? shape.props.sourceRevision : ''
  const layout: DeckLibraryLayout = shape.props.layout === 'stream' ? 'stream' : 'tiles'
  const showNotes: boolean = shape.props.showNotes !== false
  const persistedQuery: string = typeof shape.props.query === 'string' ? shape.props.query : ''

  const [searchInput, setSearchInput] = useState(persistedQuery)
  useEffect(() => {
    setSearchInput(persistedQuery)
  }, [persistedQuery])

  const updateLibraryProps = useCallback(
    (patch: Partial<FleetDeckLibraryShapeProps>) => {
      editor.updateShape<FleetDeckLibraryShape>({
        id: shape.id,
        type: 'fleet-deck-library',
        props: { ...shape.props, ...patch },
      })
    },
    [editor, shape],
  )

  const effectiveProject = selectedProject || hostProject
  const isExternalOrHistorical = Boolean(selectedProject && selectedProject !== hostProject) || Boolean(selectedRevision)
  const [libraryProjects, setLibraryProjects] = useState<LibraryProjectSummary[]>([])
  const [projectFiles, setProjectFiles] = useState<string[]>([])
  const [projectFilesReadyFor, setProjectFilesReadyFor] = useState('')
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null)
  const [labelRegions, setLabelRegions] = useState<Record<string, LabelRegionInfo> | null>(null)
  const [crossSearchHits, setCrossSearchHits] = useState<LibrarySearchHit[]>([])
  const [scopeFilter, setScopeFilter] = useState<SlideScopeFilter>(() =>
    isExternalOrHistorical ? 'all' : 'library',
  )
  const [shadowBuilds, setShadowBuilds] = useState<ShadowVersion[]>([])
  const [sourceRevs, setSourceRevs] = useState<ShadowVersion[]>([])
  const [sourceSnapshot, setSourceSnapshot] = useState<{
    source: string
    revision: string
    file: string
    loading: boolean
    error: string | null
  }>({ source: '', revision: '', file: '', loading: true, error: null })
  const loadedSourceScope = useRef('')
  const [buildEpoch, setBuildEpoch] = useState(0)
  const [pictureDeck, setPictureDeck] = useState<PictureDeck | null>(null)
  const [pictureReadyKey, setPictureReadyKey] = useState('')
  const [pictureError, setPictureError] = useState<string | null>(null)

  useEffect(() => {
    const ctrl = new AbortController()
    void listLibraryProjects(ctrl.signal)
      .then(list => setLibraryProjects(list))
      .catch(() => setLibraryProjects([]))
    return () => ctrl.abort()
  }, [])

  useEffect(() => {
    if (!effectiveProject) {
      setProjectFiles([])
      setProjectFilesReadyFor('')
      return
    }
    const ctrl = new AbortController()
    void listProjectLibraryFiles(effectiveProject, ctrl.signal)
      .then(list => {
        if (!ctrl.signal.aborted) {
          setProjectFiles(list)
          setProjectFilesReadyFor(effectiveProject)
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) {
          setProjectFiles([])
          setProjectFilesReadyFor(effectiveProject)
        }
      })
    return () => ctrl.abort()
  }, [effectiveProject, buildEpoch])

  useEffect(() => {
    if (!hostProject || doc?.format === 'slides') {
      setLabelRegions(null)
      return
    }
    let live = true
    void fetchProofInfo(hostProject)
      .then((data: any) => { if (live) setLabelRegions(data?.labelRegions || null) })
      .catch(() => { if (live) setLabelRegions(null) })
    return () => { live = false }
  }, [hostProject, doc?.format, buildEpoch])

  useEffect(() => {
    if (!effectiveProject) return
    let cancelled = false
    void fetchShadowVersions(effectiveProject, 40).then(v => {
      if (!cancelled) setShadowBuilds(v)
    })
    void fetchSourceRevisions(effectiveProject, 40)
      .then(v => {
        if (!cancelled) setSourceRevs(v)
      })
      .catch(() => {
        if (!cancelled) setSourceRevs([])
      })
    return () => {
      cancelled = true
    }
  }, [effectiveProject, buildEpoch])

  // Refresh live source and clear cached HTML addresses whenever a build completes.
  useEffect(() => {
    return onBuildProgressSignal(signal => {
      if (signal.phase === 'done' || signal.phase === 'hot') {
        setBuildEpoch(n => n + 1)
      }
    })
  }, [hostProject])

  const hostDeckFile = useMemo(
    () => resolveOpenDeckSourceFile(mainEditor),
    [mainEditor, hostProject, buildEpoch],
  )

  const effectiveProjectSummary = useMemo(
    () => libraryProjects.find(p => p.name === effectiveProject) || null,
    [libraryProjects, effectiveProject],
  )
  const isHostDeck = effectiveProject === hostProject && Boolean(hostDeckFile)
  const isEffectiveDeckProject = effectiveProjectSummary
    ? effectiveProjectSummary.kind === 'slides'
    : isHostDeck

  useEffect(() => {
    if (!effectiveProject) {
      setSourceSnapshot({ source: '', revision: '', file: '', loading: false, error: 'No open project' })
      return
    }
    const ctrl = new AbortController()
    let retry: number | undefined
    let retryDelay = 2000
    const load = async () => {
      if (ctrl.signal.aborted) return
      try {
        let targetFile = selectedFile.replace(/^\.\//, '')
        if (!targetFile) {
          if (isHostDeck && hostDeckFile) {
            targetFile = hostDeckFile
          } else if (effectiveProjectSummary?.kind === 'slides' && effectiveProjectSummary.deckFile) {
            targetFile = effectiveProjectSummary.deckFile
          } else if (projectFilesReadyFor === effectiveProject) {
            targetFile = pickDefaultLibraryFile(projectFiles, hostDeckFile, isEffectiveDeckProject)
          } else {
            // Wait briefly for project file list on non-deck projects before showing empty state.
            return
          }
        }
        if (!targetFile) {
          setSourceSnapshot({
            source: '',
            revision: '',
            file: '',
            loading: false,
            error: projectFiles.length > 0
              ? 'Choose a Markdown or Quarto library file above.'
              : 'No .md or .qmd library file found in this project yet.',
          })
          return
        }
        const scope = JSON.stringify([effectiveProject, targetFile, selectedRevision])
        // A refresh of the loaded source keeps its preview frames mounted.
        // Initial loads and project/file/revision switches retain the loader.
        setSourceSnapshot(prev => ({
          ...prev,
          loading: !prev.file || loadedSourceScope.current !== scope,
          error: null,
        }))
        const snap = await fetchDeckSource(
          effectiveProject,
          targetFile,
          selectedRevision || null,
          ctrl.signal,
        )
        if (ctrl.signal.aborted) return
        loadedSourceScope.current = scope
        setSourceSnapshot({
          source: snap.source,
          revision: snap.revision,
          file: targetFile,
          loading: false,
          error: null,
        })
      } catch (err: unknown) {
        if (ctrl.signal.aborted) return
        setSourceSnapshot({
          source: '',
          revision: '',
          file: '',
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        })
        // A transient source failure must recover even when no build follows it.
        // Keep the error visible between reads, and cap the retry rate during an outage.
        retry = window.setTimeout(() => { void load() }, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 30000)
      }
    }
    void load()
    return () => {
      ctrl.abort()
      if (retry !== undefined) window.clearTimeout(retry)
    }
  }, [
    effectiveProject,
    hostProject,
    hostDeckFile,
    selectedFile,
    effectiveProjectSummary,
    isHostDeck,
    isEffectiveDeckProject,
    projectFiles,
    projectFilesReadyFor,
    selectedRevision,
    buildEpoch,
  ])

  const isDeckSource = useMemo(() => {
    const file = sourceSnapshot.file || selectedFile
    if (!file || !/\.qmd$/i.test(file)) return false
    if (effectiveProjectSummary?.kind === 'slides' && file === effectiveProjectSummary.deckFile) return true
    if (effectiveProject === hostProject && file === hostDeckFile) return true
    return /(^|\/)decks\//.test(file)
  }, [sourceSnapshot.file, selectedFile, effectiveProjectSummary, effectiveProject, hostProject, hostDeckFile])

  useEffect(() => {
    setScopeFilter(isExternalOrHistorical || (sourceSnapshot.file && !isDeckSource) ? 'all' : 'library')
  }, [isExternalOrHistorical, sourceSnapshot.file, isDeckSource])

  const projectMacros = useProjectPreambleMacros(effectiveProject)
  const macros = useMemo<KatexMacroMap>(() => {
    const active = (getActiveMacros?.() || {}) as Record<string, string>
    return {
      ...active,
      ...projectMacros,
      ...extractQmdMacros(sourceSnapshot.source),
    }
  }, [projectMacros, sourceSnapshot.source])

  const trimmedQuery = searchInput.trim()
  const renderRich = useMemo(
    () => createOutlineRichHtmlRenderer(macros, trimmedQuery),
    [macros, trimmedQuery],
  )
  const renderRichBody = useMemo(() => {
    const cache = new Map<string, OutlineRichHtml>()
    return (rawSource: string): OutlineRichHtml => {
      let html = cache.get(rawSource)
      if (!html) {
        html = {
          __html: renderLibraryItemBodyHtml(stripHeadingLine(rawSource), {
            macros,
            highlightQuery: trimmedQuery,
            resolveAssetUrl: src => resolveLibraryAssetUrl(src, {
              project: effectiveProject,
              file: sourceSnapshot.file,
              revision: selectedRevision || null,
            }),
          }),
        }
        cache.set(rawSource, html)
      }
      return html
    }
  }, [macros, trimmedQuery, effectiveProject, sourceSnapshot.file, selectedRevision])

  useEffect(() => {
    if (!effectiveProject || trimmedQuery.length < 2) {
      setCrossSearchHits([])
      return
    }
    const ctrl = new AbortController()
    const timer = window.setTimeout(() => {
      void searchLibraryIndex(effectiveProject, trimmedQuery, 'all', ctrl.signal)
        .then(hits => {
          if (ctrl.signal.aborted) return
          const openFile = sourceSnapshot.file.replace(/^\.\//, '')
          setCrossSearchHits(
            hits.filter(hit => !(hit.project === effectiveProject && hit.file.replace(/^\.\//, '') === openFile)),
          )
        })
        .catch(() => {
          if (!ctrl.signal.aborted) setCrossSearchHits([])
        })
    }, 250)
    return () => {
      ctrl.abort()
      window.clearTimeout(timer)
    }
  }, [effectiveProject, trimmedQuery, sourceSnapshot.file])

  const outline = useMemo(
    () => parseDeckOutline({ source: sourceSnapshot.source, sourceFile: sourceSnapshot.file, slides: isDeckSource ? pictureDeck?.slides : undefined }),
    [sourceSnapshot.source, sourceSnapshot.file, isDeckSource, pictureDeck],
  )

  const orderedEntries = useMemo(() => {
    const items: Array<
      | { type: 'section'; section: DeckOutlineSectionNode; library: boolean }
      | { type: 'slide'; slide: DeckOutlineSlideNode; copyData: ReturnType<typeof extractSlideCopyItems> }
    > = []
    const pushSlide = (slide: DeckOutlineSlideNode) => {
      items.push({
        type: 'slide',
        slide,
        copyData: extractSlideCopyItems(sourceSnapshot.source, slide),
      })
    }

    if (outline.titleSlide) pushSlide(titlePictureNode(outline.titleSlide))
    for (const slide of outline.orphanSlides) pushSlide(slide)
    for (const sec of outline.sections) {
      items.push({ type: 'section', section: sec, library: false })
      pushSlide(sectionPictureNode(sec, sourceSnapshot.source))
      for (const slide of sec.slides) pushSlide(slide)
    }
    if (outline.library.length > 0) {
      for (const entry of outline.library) {
        if (entry.kind === 'section') {
          items.push({ type: 'section', section: entry, library: true })
          pushSlide(sectionPictureNode(entry, sourceSnapshot.source))
          for (const slide of entry.slides) pushSlide(slide)
        } else {
          pushSlide(entry)
        }
      }
    }
    return items
  }, [outline, sourceSnapshot.source])

  const effectiveScope: SlideScopeFilter =
    layout === 'stream' ? 'all' : scopeFilter
  // The `.library` / `.staged` marker is worth its space only where items mix.
  const showsLibraryMarker = (slide: DeckOutlineSlideNode) =>
    (slide.library && effectiveScope !== 'library') || (slide.staged && effectiveScope !== 'staged')

  const matchesQuery = useCallback(
    (slide: DeckOutlineSlideNode, notes: SlideCopyableNote[]) => {
      if (!trimmedQuery) return true
      const needle = trimmedQuery.toLowerCase()
      if (slide.title.toLowerCase().includes(needle)) return true
      if (slide.anchor?.toLowerCase().includes(needle)) return true
      if (slide.rawSource?.toLowerCase().includes(needle)) return true
      for (const n of notes) {
        if (n.text.toLowerCase().includes(needle)) return true
        if (n.version?.toLowerCase().includes(needle)) return true
        if (n.source?.toLowerCase().includes(needle)) return true
      }
      return false
    },
    [trimmedQuery],
  )

  const visibleEntries = useMemo(() => {
    const filteredSlides = new Set<string>()
    for (const item of orderedEntries) {
      if (item.type !== 'slide') continue
      if (effectiveScope === 'library' && !item.slide.library) continue
      if (effectiveScope === 'staged' && !item.slide.staged) continue
      if (!matchesQuery(item.slide, item.copyData.notes)) continue
      filteredSlides.add(`${item.slide.id}:${item.slide.sourceLine}`)
    }
    return orderedEntries.filter(item => {
      if (item.type === 'slide') {
        return filteredSlides.has(`${item.slide.id}:${item.slide.sourceLine}`)
      }
      if (effectiveScope === 'library' && !item.section.library) return false
      if (effectiveScope === 'staged' && !item.section.staged) return false
      return item.section.slides.some(s => filteredSlides.has(`${s.id}:${s.sourceLine}`))
    })
  }, [orderedEntries, effectiveScope, matchesQuery])

  const visibleSlides = useMemo(
    () =>
      visibleEntries.filter(
        (e): e is Extract<(typeof visibleEntries)[number], { type: 'slide' }> => e.type === 'slide',
      ),
    [visibleEntries],
  )

  const deckHtmlPath = useMemo(() => {
    if (!effectiveProject || !sourceSnapshot.file || !isDeckSource) return ''
    if (selectedRevision && !selectedRevision.startsWith('build-')) {
      // Raw git revision without a recorded shadow build uses the rich-text fallback card,
      // unless a shadow build matches the same 7-char prefix.
      const matchingShadow = shadowBuilds.find(
        b => b.hash.slice(0, 7) === selectedRevision.slice(0, 7),
      )
      if (!matchingShadow) return ''
      const href = deckSlideHref(
        effectiveProject,
        sourceSnapshot.file,
        'top',
        `build-${matchingShadow.hash}`,
      )
      return href.split('#')[0]
    }
    const href = deckSlideHref(effectiveProject, sourceSnapshot.file, 'top', selectedRevision || null)
    return href.split('#')[0]
  }, [effectiveProject, sourceSnapshot.file, isDeckSource, selectedRevision, shadowBuilds])

  const pictureScope = JSON.stringify([deckHtmlPath, buildEpoch])
  const pictureLoading = Boolean(deckHtmlPath) && pictureReadyKey !== pictureScope
  useEffect(() => {
    let cancelled = false
    if (!deckHtmlPath) {
      setPictureDeck(null)
      setPictureError(null)
      return
    }
    void loadPictureDeck(deckHtmlPath, buildEpoch)
      .then(deck => { if (!cancelled) { setPictureDeck(deck); setPictureReadyKey(pictureScope); setPictureError(null) } })
      .catch(error => { if (!cancelled) setPictureError(String(error.message || error)) })
    return () => { cancelled = true }
  }, [deckHtmlPath, buildEpoch, pictureScope])

  const provAttr = useMemo(
    () =>
      formatProvenanceAttr(
        effectiveProject,
        hostProject,
        selectedRevision || sourceSnapshot.revision,
      ),
    [effectiveProject, hostProject, selectedRevision, sourceSnapshot.revision],
  )

  const handleCopyMaterial = useCallback(
    (rawText: string, kind: CopyableDeckKind, slideIdHint?: string) => {
      const stamped = stampCopiedDeckMaterial(rawText, kind, provAttr, slideIdHint)
      void copyToClipboardAndVimRegister(stamped)
    },
    [provAttr],
  )

  const itemHrefFor = useCallback(
    (slide: DeckOutlineSlideNode) => {
      if (deckHtmlPath) return `${deckHtmlPath}#${encodeURIComponent(slide.id)}`
      return buildLibraryLinkHref({
        project: effectiveProject,
        file: sourceSnapshot.file,
        itemId: slide.id,
      })
    },
    [deckHtmlPath, effectiveProject, sourceSnapshot.file],
  )

  const handlePullToChat = useCallback(
    async (slide: DeckOutlineSlideNode) => {
      const href = itemHrefFor(slide)
      await insertTextIntoOpenChatComposer(`[${slide.title}](${href})`)
    },
    [itemHrefFor],
  )

  const handlePinCard = useCallback(
    (slide: DeckOutlineSlideNode) => {
      if (!mainEditor) return
      const pt = paperCardPoint(mainEditor)
      const ensureVisible = (cardId: ReturnType<typeof createDocCard>) => {
        const b = mainEditor.getShapePageBounds?.(cardId)
        const vp = mainEditor.getViewportPageBounds?.()
        if (!b || !vp) return
        const overlaps = b.maxX > vp.minX && b.minX < vp.maxX && b.maxY > vp.minY && b.minY < vp.maxY
        if (!overlaps) {
          mainEditor.centerOnPoint?.({ x: b.midX, y: b.midY }, { animation: { duration: 180 } })
        }
      }
      if (deckHtmlPath) {
        ensureVisible(createDocCard(mainEditor, pt, {
          url: `${deckHtmlPath}#${encodeURIComponent(slide.id)}`,
          title: slide.title,
          line: slide.sourceLine,
          file: sourceSnapshot.file,
        }))
        return
      }
      const libraryCard: LibraryCardMeta = {
        project: effectiveProject,
        file: sourceSnapshot.file,
        ...(selectedRevision ? { revision: selectedRevision } : {}),
        itemId: slide.id,
        title: slide.title,
        rawBody: stripHeadingLine(slide.rawSource),
        anchor: slide.anchor || null,
        lifecycle: slide.staged ? 'staged' : slide.library ? 'library' : null,
      }
      ensureVisible(createDocCard(mainEditor, pt, {
        url: itemHrefFor(slide),
        title: slide.title,
        libraryCard,
      }))
    },
    [mainEditor, deckHtmlPath, effectiveProject, sourceSnapshot.file, sourceSnapshot.revision, selectedRevision, itemHrefFor],
  )

  // Focus and scroll to a specific item requested by a `/?project=...&library=...#<id>` link.
  const bodyRef = useRef<HTMLDivElement>(null)
  const focusItemInView = useCallback((itemId: string) => {
    setScopeFilter('all')
    setFocusedItemId(itemId)
    window.setTimeout(() => {
      const el = bodyRef.current?.querySelector<HTMLElement>(`[data-library-item-id="${CSS.escape(itemId)}"]`)
      el?.scrollIntoView({ block: 'center' })
    }, 60)
  }, [])

  useEffect(() => {
    if (!sourceSnapshot.file || !effectiveProject || sourceSnapshot.loading) return
    const pending = consumePendingLibraryFocus(effectiveProject, sourceSnapshot.file)
    if (pending) focusItemInView(pending.itemId)
  }, [effectiveProject, sourceSnapshot.file, sourceSnapshot.loading, focusItemInView])

  useEffect(() => {
    const onFocus = (event: Event) => {
      const detail = (event as CustomEvent<{ project?: string; file?: string; itemId?: string }>).detail
      if (!detail?.itemId) return
      if (detail.project === effectiveProject && (!detail.file || detail.file.replace(/^\.\//, '') === sourceSnapshot.file.replace(/^\.\//, ''))) {
        focusItemInView(detail.itemId)
      }
    }
    window.addEventListener('tlda-library-focus', onFocus)
    return () => window.removeEventListener('tlda-library-focus', onFocus)
  }, [effectiveProject, sourceSnapshot.file, focusItemInView])

  // Stream layout state: topmost visible slide in left notes stream drives the single pinned right preview.
  const streamLeftRef = useRef<HTMLDivElement>(null)
  const [activeStreamKey, setActiveStreamKey] = useState<string>('')

  useEffect(() => {
    if (!visibleSlides.length) {
      setActiveStreamKey('')
      return
    }
    const exists = visibleSlides.some(
      s => `${s.slide.id}:${s.slide.sourceLine}` === activeStreamKey,
    )
    if (!exists) {
      const first = visibleSlides[0].slide
      setActiveStreamKey(`${first.id}:${first.sourceLine}`)
    }
  }, [visibleSlides, activeStreamKey])

  const deckPage = doc?.pages?.find(page =>
    page.source?.file === sourceSnapshot.file && page.src?.includes('_tldaDeck=1'),
  )
  const builtRevision = !pictureLoading && pictureDeck?.sourceRevision
  const noteShapeId = !isExternalOrHistorical && builtRevision && builtRevision === sourceSnapshot.revision
    ? deckPage?.shapeId : undefined
  const readCurrentNote = useCallback((): string | null => {
    if (!noteShapeId || !deckPage?.src) return null
    const frame = slideIframe(noteShapeId)
    // The canvas can hold a cross-origin or reloading frame. Only its own
    // loaded, same-document source markers identify a Library card.
    const win = frame?.contentDocument?.defaultView as (Window & {
      Reveal?: { getCurrentSlide(): Element | null }
    }) | null
    if (!win || win.location.pathname !== new URL(deckPage.src, window.location.href).pathname) return null
    const slide = win.Reveal?.getCurrentSlide()
    if (!slide?.id) return null
    const entry = visibleSlides.find(entry => entry.slide.id === slide.id)
    if (!entry) return null
    const line = currentSpeakerNoteLine(slide, sourceSnapshot.file)
    if (!line) return null
    return entry.copyData.notes.find(note =>
      note.kind === 'note' && note.sourceLine <= line && line <= note.endLine,
    )?.id || null
  }, [noteShapeId, deckPage?.src, visibleSlides, sourceSnapshot.file])

  const [currentNote, setCurrentNote] = useState<string | null>(null)
  useEffect(() => {
    setCurrentNote(readCurrentNote())
    if (!noteShapeId) return
    const onReport = (event: MessageEvent) => {
      if (event.data?.type === 'tlda-fragment-state' && event.data.shapeId === noteShapeId &&
          event.source && event.source === slideIframe(noteShapeId)?.contentWindow) {
        setCurrentNote(readCurrentNote())
      }
    }
    window.addEventListener('message', onReport)
    return () => window.removeEventListener('message', onReport)
  }, [readCurrentNote, noteShapeId])

  const handleStreamScroll = () => {
    const container = streamLeftRef.current
    if (!container) return
    const cRect = container.getBoundingClientRect()
    const threshold = cRect.top + 56
    const bars = Array.from(container.querySelectorAll<HTMLElement>('[data-stream-slide-key]'))
    if (!bars.length) return
    let chosen = bars[0]
    for (const bar of bars) {
      if (bar.getBoundingClientRect().top <= threshold) {
        chosen = bar
      } else {
        break
      }
    }
    const key = chosen.dataset.streamSlideKey || ''
    if (key && key !== activeStreamKey) setActiveStreamKey(key)
  }

  const syncStreamToCurrentDeckSlide = async () => {
    if (!visibleSlides.length) return
    let targetPlace: { line: number | null; file: string | null; labels: string[]; slideId?: string | null }
    if (isDeckSource) {
      const line = currentDeckSourceLineInViewport(mainEditor)
      const frame = noteShapeId ? slideIframe(noteShapeId) : null
      const win = frame?.contentDocument?.defaultView as (Window & {
        Reveal?: { getCurrentSlide(): Element | null }
      }) | null
      const slideId = win?.Reveal?.getCurrentSlide()?.id || null
      targetPlace = { line, file: sourceSnapshot.file, labels: [], slideId }
    } else {
      targetPlace = await currentPaperViewportPlace(mainEditor, hostProject, labelRegions)
    }
    const anchored = visibleSlides.find(s => anchorMatchesTarget(s.slide.anchor, targetPlace))
    const byLine = !anchored && targetPlace.line != null
      ? (visibleSlides.find(s => targetPlace.line! >= s.slide.sourceLine && targetPlace.line! <= s.slide.endLine)
        || visibleSlides.reduce((best, cur) =>
          Math.abs(cur.slide.sourceLine - targetPlace.line!) < Math.abs(best.slide.sourceLine - targetPlace.line!) ? cur : best,
        ))
      : null
    const target = anchored || byLine
    if (!target) return
    const key = `${target.slide.id}:${target.slide.sourceLine}`
    setActiveStreamKey(key)
    setFocusedItemId(target.slide.id)
    if (layout === 'stream') {
      const bar = streamLeftRef.current?.querySelector<HTMLElement>(
        `[data-stream-slide-key="${CSS.escape(key)}"]`,
      )
      const noteId = readCurrentNote()
      setCurrentNote(noteId)
      const card = noteId && bar?.parentElement?.querySelector<HTMLElement>(`[data-note-id="${CSS.escape(noteId)}"]`)
      bar?.scrollIntoView({ block: 'start' })
      if (card) card.scrollIntoView({ block: 'nearest' })
    } else {
      const tile = bodyRef.current?.querySelector<HTMLElement>(
        `[data-library-item-id="${CSS.escape(target.slide.id)}"]`,
      )
      tile?.scrollIntoView({ block: 'center' })
    }
  }

  const activeStreamSlideEntry = useMemo(
    () =>
      visibleSlides.find(s => `${s.slide.id}:${s.slide.sourceLine}` === activeStreamKey) ||
      visibleSlides[0] ||
      null,
    [visibleSlides, activeStreamKey],
  )

  return (
    <div
      className="fleet-shape fleet-deck-library"
      data-fleet-layout={isTwoMarginLayoutShape(shape) ? 'both-margins' : undefined}
      style={{ width: shape.props.w, height: shape.props.h, ...styleVars }}
      onPointerDown={stopEventPropagation}
      onPointerMove={stopEventPropagation}
      onTouchStart={stopEventPropagation}
      onTouchEnd={stopEventPropagation}
      onWheel={stopEventPropagation}
      onKeyDown={e => stopEventPropagation(e)}
    >
      <FleetPanelButtonGroup editor={editor} shape={shape} />

      <div className="fleet-source-editor-facebar fleet-deck-library-toolbar">
        <DeckLibraryPicker
          label="Library project source"
          value={selectedProject}
          onChange={value =>
            updateLibraryProps({
              sourceProject: value,
              sourceFile: '',
              sourceRevision: '',
            })
          }
          title="Choose current project or another project"
          choices={[
            { value: '', label: `Current project${hostDeckFile ? ` (${deckPagePath(hostDeckFile).replace(/\.html$/i, '')})` : ''}` },
            ...libraryProjects.filter(p => p.name !== hostProject).map(p => ({ value: p.name, label: p.name })),
          ]}
        />

        {(projectFiles.length > 1 || (projectFiles.length > 0 && !isEffectiveDeckProject)) && (
          <DeckLibraryPicker
            label="Library file"
            value={selectedFile || sourceSnapshot.file}
            onChange={value => updateLibraryProps({ sourceFile: value, sourceRevision: '' })}
            title="Choose a Markdown or Quarto library file in this project"
            choices={projectFiles.map(file => ({ value: file, label: file }))}
          />
        )}

        {(shadowBuilds.length > 0 || sourceRevs.length > 0) && (
          <DeckLibraryPicker
            label="Library revision"
            value={selectedRevision}
            onChange={value => updateLibraryProps({ sourceRevision: value })}
            title="Choose live source, a recorded build, or a past source revision"
            choices={[
              { value: '', label: 'Live head' },
              ...shadowBuilds.map(b => ({ value: `build-${b.hash}`, label: `build @${b.hash.slice(0, 7)}`, group: 'Recorded builds' })),
              ...sourceRevs.map(r => ({ value: r.hash, label: `rev @${r.hash.slice(0, 7)}`, group: 'Source revisions' })),
            ]}
          />
        )}

        {layout === 'tiles' && (
          <div className="fleet-source-editor-depths" role="group" aria-label="Library scope">
            {([
              'library',
              ...(outline.stagedSlides.length > 0 || scopeFilter === 'staged' ? ['staged'] : []),
              'all',
            ] as SlideScopeFilter[]).map(sc => (
              <button
                key={sc}
                type="button"
                className={`fleet-source-editor-depth-btn${scopeFilter === sc ? ' is-active' : ''}`}
                aria-pressed={scopeFilter === sc}
                onClick={() => setScopeFilter(sc)}
              >
                {sc === 'library'
                  ? `.library (${outline.librarySlides.length})`
                  : sc === 'staged'
                    ? `.staged (${outline.stagedSlides.length})`
                    : 'All'}
              </button>
            ))}
          </div>
        )}

        <div className="fleet-source-editor-faces" role="group" aria-label="Library layout">
          {(['tiles', 'stream'] as const).map(mode => (
            <button
              key={mode}
              type="button"
              aria-pressed={layout === mode}
              className={`fleet-source-editor-face-btn${layout === mode ? ' is-active' : ''}`}
              onClick={() => updateLibraryProps({ layout: mode })}
            >
              {mode === 'tiles' ? 'Tiles' : 'Stream'}
            </button>
          ))}
        </div>

        {effectiveProject === hostProject && !selectedRevision && (
          <button
            type="button"
            className="fleet-source-editor-notes-btn"
            title="Scroll Library to the item matching the current page, label, or slide"
            onClick={() => { void syncStreamToCurrentDeckSlide() }}
          >
            ↳ Sync
          </button>
        )}

        {layout === 'tiles' && (
          <button type="button" className={`fleet-source-editor-notes-btn${showNotes ? ' is-active' : ''}`}
            title="Show fixed-height scrolling speaker notes under each slide tile"
            aria-pressed={showNotes} onClick={() => updateLibraryProps({ showNotes: !showNotes })}>Notes</button>
        )}

        <div className="fleet-deck-library-search-wrap">
          <input
            type="search"
            className="tlda-composer-field fleet-deck-library-search"
            aria-label="Search library"
            placeholder="Search library…"
            value={searchInput}
            onChange={e => {
              const val = e.currentTarget.value
              setSearchInput(val)
              updateLibraryProps({ query: val })
            }}
          />
          {searchInput && (
            <button
              type="button"
              className="fleet-deck-library-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setSearchInput('')
                updateLibraryProps({ query: '' })
              }}
            >
              ×
            </button>
          )}
        </div>
      </div>

      <div ref={bodyRef} className="fleet-deck-library-body">
        {pictureError && <div role="status" className="fleet-deck-library-empty">{pictureError}</div>}
        {sourceSnapshot.loading ? (
          <div className="fleet-deck-library-empty">Loading library…</div>
        ) : sourceSnapshot.error ? (
          <div className="fleet-deck-library-empty">{sourceSnapshot.error}</div>
        ) : visibleSlides.length === 0 ? (
          <div className="fleet-deck-library-empty">
            {trimmedQuery
              ? `No items match “${trimmedQuery}”.`
              : effectiveScope === 'library'
                ? 'No parked .library items yet.'
                : effectiveScope === 'staged'
                  ? 'No .staged items yet.'
                  : 'No items in this view yet.'}
          </div>
        ) : layout === 'tiles' ? (
          <div className="fleet-deck-library-tiles">
            {visibleSlides.map(({ slide, copyData }) => {
              const shownNotes = trimmedQuery
                ? copyData.notes.filter(
                    n =>
                      n.text.toLowerCase().includes(trimmedQuery.toLowerCase()) ||
                      n.version?.toLowerCase().includes(trimmedQuery.toLowerCase()) ||
                      n.source?.toLowerCase().includes(trimmedQuery.toLowerCase()),
                  )
                : copyData.notes
              const notesToDisplay = shownNotes.length > 0 ? shownNotes : copyData.notes
              const isFocused = focusedItemId === slide.id
              return (
                <article
                  key={`${slide.id}:${slide.sourceLine}`}
                  data-library-item-id={slide.id}
                  aria-current={isFocused ? 'true' : undefined}
                  className={`fleet-deck-library-tile${isFocused ? ' is-focused' : ''}`}
                >
                  {(showsLibraryMarker(slide) || slide.anchor) && <header className="fleet-deck-library-tile-head">
                    {showsLibraryMarker(slide) && <span className={`fleet-deck-library-badge${slide.staged && !slide.library ? ' is-staged' : ''}`}>
                      {slide.staged && !slide.library ? '.staged' : '.library'}
                    </span>}
                    {slide.anchor && <span className="fleet-deck-library-version-tag">for={slide.anchor}</span>}
                  </header>}

                  <DeckLibrarySlidePreviewBox
                    slide={slide}
                    deckHtmlPath={deckHtmlPath}
                    pictureDeck={pictureLoading ? null : pictureDeck}
                    project={effectiveProject}
                    file={sourceSnapshot.file}
                    sourceRevision={sourceSnapshot.revision}
                    wholeSlideRaw={copyData.wholeSlideRaw}
                    blocks={copyData.blocks}
                    onCopyMaterial={handleCopyMaterial}
                    onPullToChat={handlePullToChat}
                    onPinCard={handlePinCard}
                    renderRich={renderRich}
                    renderRichBody={renderRichBody}
                  />

                  {showNotes && (isDeckSource || notesToDisplay.length > 0) && (
                    <div className="fleet-deck-library-tile-notes">
                      {notesToDisplay.length === 0 ? (
                        <span className="fleet-deck-library-tile-notes-empty">No speaker notes</span>
                      ) : (
                        notesToDisplay.map(note => (
                          <div
                            key={note.id}
                            data-note-id={note.id}
                            aria-current={noteShapeId && currentNote === note.id ? true : undefined}
                            className={`fleet-deck-library-note-card${note.kind === 'discussion' ? ' is-discussion' : ''}`}
                          >
                            {(note.version || note.source || note.kind === 'discussion') && (
                              <div className="fleet-deck-library-note-meta">
                                {note.version && (
                                  <span className="fleet-deck-library-version-tag">
                                    v:{note.version}
                                  </span>
                                )}
                                {note.source && (
                                  <span className="fleet-deck-library-version-tag">
                                    {note.source}
                                  </span>
                                )}
                                {!note.version && !note.source && (
                                  <span className="fleet-deck-library-version-tag">discussion</span>
                                )}
                              </div>
                            )}
                            <div
                              className="fleet-deck-library-note-text"
                              dangerouslySetInnerHTML={renderRich(note.text)}
                            />
                            <UniversalCopyButton
                              title={
                                note.kind === 'discussion' ? 'Copy discussion note' : 'Copy note'
                              }
                              onCopy={() => handleCopyMaterial(note.rawText, note.kind)}
                            />
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        ) : (
          <div className="fleet-deck-library-stream">
            <div
              ref={streamLeftRef}
              className="fleet-deck-library-stream-left"
              onScroll={handleStreamScroll}
            >
              {visibleEntries.map(entry => {
                if (entry.type === 'section') {
                  return (
                    <div
                      key={`sec:${entry.section.id}:${entry.section.sourceLine}`}
                      className={`fleet-deck-library-stream-secbar${entry.library ? ' is-library' : ''}`}
                      dangerouslySetInnerHTML={renderRich(entry.section.title)}
                    />
                  )
                }
                const { slide, copyData } = entry
                const key = `${slide.id}:${slide.sourceLine}`
                const isActive = activeStreamSlideEntry?.slide.sourceLine === slide.sourceLine
                const notesList = trimmedQuery
                  ? copyData.notes.filter(
                      n =>
                        n.text.toLowerCase().includes(trimmedQuery.toLowerCase()) ||
                        n.version?.toLowerCase().includes(trimmedQuery.toLowerCase()) ||
                        n.source?.toLowerCase().includes(trimmedQuery.toLowerCase()),
                    )
                  : copyData.notes
                const displayNotes = notesList.length > 0 ? notesList : copyData.notes

                return (
                  <div key={key} className="fleet-deck-library-stream-slide-group">
                    <div
                      data-stream-slide-key={key}
                      data-library-item-id={slide.id}
                      aria-current={focusedItemId === slide.id ? 'true' : undefined}
                      className={`fleet-deck-library-stream-slidebar${isActive ? ' is-active' : ''}${focusedItemId === slide.id ? ' is-focused' : ''}`}
                      onClick={() => {
                        setActiveStreamKey(key)
                        setFocusedItemId(slide.id)
                        if (effectiveProject !== hostProject || selectedRevision) return
                        if (!slide.offstage && isDeckSource) {
                          window.postMessage({ type: 'tlda-slide-activate', projectName: effectiveProject, slideId: slide.id }, window.location.origin)
                        } else if (sourceSnapshot.file && slide.sourceLine) {
                          void openSourceAt(effectiveProject, { file: sourceSnapshot.file, line: slide.sourceLine })
                        }
                      }}
                    >
                      <span
                        className="fleet-deck-library-stream-slidetitle"
                        dangerouslySetInnerHTML={renderRich(slide.title)}
                      />
                      {showsLibraryMarker(slide) && <span className={`fleet-deck-library-badge${slide.staged && !slide.library ? ' is-staged' : ''}`}>
                        {slide.staged && !slide.library ? '.staged' : '.library'}
                      </span>}
                      {slide.anchor && <span className="fleet-deck-library-version-tag">for={slide.anchor}</span>}
                      <span className="fleet-deck-library-stream-actions">
                        <TransientActionButton
                          label="Chat"
                          title="Pull link to chat composer (also copies link; never auto-sends)"
                          onAction={() => handlePullToChat(slide)}
                        />
                        <TransientActionButton
                          label="Pin"
                          title="Pin as drawable card beside page (0 manuscript edits)"
                          onAction={() => handlePinCard(slide)}
                        />
                        {copyData.wholeSlideRaw && <UniversalCopyButton
                          title="Promote copy to source (strips .library/.staged/for= and stamps provenance)"
                          onCopy={() => handleCopyMaterial(copyData.wholeSlideRaw, 'slide', slide.id)}
                        />}
                      </span>
                    </div>
                    <div className="fleet-deck-library-stream-notes">
                      {displayNotes.length === 0 ? (
                        isDeckSource ? <span className="fleet-deck-library-tile-notes-empty">No speaker notes</span> : null
                      ) : (
                        displayNotes.map(note => (
                          <div
                            key={note.id}
                            data-note-id={note.id}
                            aria-current={noteShapeId && currentNote === note.id ? true : undefined}
                            className={`fleet-deck-library-note-card${note.kind === 'discussion' ? ' is-discussion' : ''}`}
                          >
                            {(note.version || note.source || note.kind === 'discussion') && (
                              <div className="fleet-deck-library-note-meta">
                                {note.version && (
                                  <span className="fleet-deck-library-version-tag">
                                    v:{note.version}
                                  </span>
                                )}
                                {note.source && (
                                  <span className="fleet-deck-library-version-tag">
                                    {note.source}
                                  </span>
                                )}
                                {!note.version && !note.source && (
                                  <span className="fleet-deck-library-version-tag">discussion</span>
                                )}
                              </div>
                            )}
                            <div
                              className="fleet-deck-library-note-text"
                              dangerouslySetInnerHTML={renderRich(note.text)}
                            />
                            <UniversalCopyButton
                              title={
                                note.kind === 'discussion' ? 'Copy discussion note' : 'Copy note'
                              }
                              onCopy={() => handleCopyMaterial(note.rawText, note.kind)}
                            />
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            <div className="fleet-deck-library-stream-right">
              {activeStreamSlideEntry && (
                <>
                  {(showsLibraryMarker(activeStreamSlideEntry.slide) || activeStreamSlideEntry.slide.anchor) && <div className="fleet-deck-library-stream-pinned-caption">
                    {showsLibraryMarker(activeStreamSlideEntry.slide) && <span className={`fleet-deck-library-badge${activeStreamSlideEntry.slide.staged && !activeStreamSlideEntry.slide.library ? ' is-staged' : ''}`}>
                      {activeStreamSlideEntry.slide.staged && !activeStreamSlideEntry.slide.library ? '.staged' : '.library'}
                    </span>}
                    {activeStreamSlideEntry.slide.anchor && <span className="fleet-deck-library-version-tag">for={activeStreamSlideEntry.slide.anchor}</span>}
                  </div>}
                  <DeckLibrarySlidePreviewBox
                    slide={activeStreamSlideEntry.slide}
                    deckHtmlPath={deckHtmlPath}
                    pictureDeck={pictureLoading ? null : pictureDeck}
                    project={effectiveProject}
                    file={sourceSnapshot.file}
                    sourceRevision={sourceSnapshot.revision}
                    wholeSlideRaw={activeStreamSlideEntry.copyData.wholeSlideRaw}
                    blocks={activeStreamSlideEntry.copyData.blocks}
                    onCopyMaterial={handleCopyMaterial}
                    onPullToChat={handlePullToChat}
                    onPinCard={handlePinCard}
                    renderRich={renderRich}
                    renderRichBody={renderRichBody}
                  />
                </>
              )}
            </div>
          </div>
        )}
        {trimmedQuery.length >= 2 && crossSearchHits.length > 0 && (
          <div className="fleet-deck-library-search-hits" role="region" aria-label="Matches in other files">
            <div className="fleet-deck-library-search-hits-head">Other files (doc history)</div>
            {crossSearchHits.map((hit, idx) => (
              <button
                key={`${hit.project}:${hit.file}:${hit.line}:${idx}`}
                type="button"
                className="fleet-deck-library-search-hit"
                onClick={() => {
                  if (/\.(?:md|markdown|qmd)$/i.test(hit.file)) {
                    updateLibraryProps({
                      sourceProject: hit.project === hostProject ? '' : hit.project,
                      sourceFile: hit.file,
                      sourceRevision: '',
                    })
                  } else if (hit.project === hostProject) {
                    void openSourceAt(hit.project, { file: hit.file, line: hit.line })
                  }
                }}
              >
                <span className="fleet-deck-library-search-hit-meta">
                  {hit.project !== effectiveProject ? `${hit.project}:` : ''}{hit.file}:{hit.line}
                </span>
                <span className="fleet-deck-library-search-hit-snippet">{hit.snippet}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
