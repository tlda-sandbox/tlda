import type { Editor, TLShapeId } from 'tldraw'
import { coalesceInflight } from '../../shared/inflight-coalesce.mjs'
import { log } from '../logger'
import { createMarkdownDocviewFromContent, showMarkdownDocument, createTemporaryMarkdownColumn } from './FleetPillShape'
import { getAgents, fleetEphemeral, getDeviceId, getHumanId, whenDeviceReady } from '../fleet/fleet-data.mjs'
import { clientPointToPage } from '../wm/viewport-coordinates'
import { getHudEditor } from '../wm/editor-host-bridge'
import { FLEET_HUD_VIEWPORT_ID } from '../wm/fleet-hud-layer'
import { openProjectName } from '../openProjectName'
import { appendToken } from '../authToken'
import { CHAT_DOC_LINK_SELECTOR, CHAT_FILE_SELECTOR, chatPlaceLink } from '../tlda-ui/chatLinks'
import { sourceChipFallbackTitle } from '../../shared/markdown-title.mjs'
import { parseDocPlace } from '../../shared/doc-place.mjs'
import { paperItemName } from '../../shared/paper-item-link.mjs'
import { projectLinkHref, readProjectLink, readProjectVersion } from '../../shared/project-link.mjs'
import { openEditsColumn, openHistoryVersion } from '../openHistoryVersion'
import { createDocCard, createReadingCard, docPlaceCard, paperCardPoint } from './InlineDocShape'
import { documentSourceFile } from './document-download.mjs'
import { createMiniChat } from './MiniChatShape'
import { createHudPanel, createOwnedFleetPanelShape } from './fleet-utils'
import { currentVisibleViewportSize, fitPanelOnScreen } from './fleet-layout-sizing'
import { isMyFleetShape } from './fleet-ownership'
import { chatDraftTargets } from '../stores/composerDraftStore'
import { panelForPress, panelPreview } from './fleet-placement'
import { FLEET_TOOL_DIMS } from './fleet-panel-registry'
import { parseCanonicalEventReference } from '../../shared/canonical-references.mjs'
import { fleetSearchResultAgentChatFilter } from '../../shared/filter-semantics.mjs'
import { fleetFilterForPillDrop } from './fleet-pill-drop-filter'
import type { AnnotationViewerFrame, AnnotationViewerSlideFrame } from '../wm/annotation-viewer-surface'
import { dispatchManagedAnnotationViewerRequest } from '../wm/annotation-viewer-surface'
import { documentPreviewTarget, loadDocumentLinkPreview, projectLinkTarget, slidePreviewTarget } from '../fleet/reference-preview.mjs'
import { resolveSlideFrame } from '../slideFramePlace'
import { allLabels, firstTypesetLine, resolveSourcePlace, type Label } from '../sourceMap'
import { jumpToPaperLeanEntry } from '../paperLeanJump'
import { getPaperLeanSections, isPaperLeanVisible, subscribePaperLeanVisibility } from '../paperLeanVisibility'
import { keyOf, paperPoints, subscribe as subscribePaperPoints } from '../leanCircuitPoints'
import { htmlIframeElements } from '../htmlIframeRegistry'
import { navigateToAnchor, navigateToPage, navigateToSourcePage } from '../panels/helpers'
import { recordPlaceDeparture } from '../placeStack'
import { beginJump } from '../canvasJump'
import { SPATIAL_MAP_ZOOM, SPATIAL_MID_ZOOM } from '../spatialDocumentWorld'
import type { ProjectContextValue } from '../PanelContext'
import { updateReferenceDocviews } from '../docviewReference'
import { pdfToEditorCanvas, SYNCTEX_VIEWBOX_OFFSET } from '../synctexAnchor'
import { PDF_HEIGHT } from '../layoutConstants'
import { followCommit, writeTransientPart } from './shared-transient-part'
import { MARKDOWN_CHIP_SELECTOR, chipFileTitle, markdownChipSource, markdownChipViewerContent, loadMarkdownChipPreview, sourcePlaceChipSource } from './markdown-chip-hover.mjs'

export type OpenedDocument = { shapeId?: TLShapeId; externalUrl?: string; focusError?: string }

/** The chat a press happened in: its shape and where it is on the screen. */
export type PressedIn = { shapeId: string; rect: { left: number; right: number } }

/**
 * Where a press in a chat opens another: in the chat an earlier press opened,
 * unless something is half-written there, or else beside the one pressed in,
 * on the right if there is room and otherwise on the left. Null when there is
 * room on neither side, as on a phone.
 */
function chatBesidePress(editor: Editor, y: number, from: PressedIn) {
  const opened = editor.getCurrentPageShapes().filter(shape => shape.meta.openedByPress && String(shape.id) !== from.shapeId && isMyFleetShape(shape))
  const again = opened.find(shape => !chatDraftTargets(String(shape.id), 0).length)
  const { w, h } = FLEET_TOOL_DIMS['fleet-chat']
  const screen = currentVisibleViewportSize() ?? editor.getViewportScreenBounds()
  const right = from.rect.right + 16, left = from.rect.left - 16 - w
  const x = right + w <= screen.w ? right : left >= 0 ? left : null
  if (x === null) return { again, rect: null }
  // Those left open are half-written; step down from them so none is covered.
  const step = 40 * opened.length
  const spot = fitPanelOnScreen({ x, y: y - h / 2, w, h }, screen)
  return { again, rect: fitPanelOnScreen({ ...spot, x: spot.x + step, y: spot.y + step }, screen) }
}

/** Keep the opening point in client coordinates until we know the destination layer. */
export async function openChatRecordReference(editor: Editor, screen: { x: number; y: number }, reference: string, gesture: 'press' | 'drop' = 'press', from?: PressedIn) {
  const eventRef = parseCanonicalEventReference(reference)
  let event
  let agent
  if (eventRef) {
    const route = eventRef.type ? `${encodeURIComponent(eventRef.type)}/${eventRef.id}` : `by-id/${eventRef.id}`
    const response = await fetch(`/api/events/${route}`)
    if (!response.ok) throw new Error(`${reference}: HTTP ${response.status}`)
    event = (await response.json()).event
    if (!event || Number(event.id) !== eventRef.id || (eventRef.type && event.type !== eventRef.type)) {
      throw new Error(`${reference}: message unavailable`)
    }
  } else {
    const [taskResult, history] = await Promise.all([
      fleetEphemeral('task-by-id', { task_id: reference }),
      fleetEphemeral('task-events', { task_id: reference }),
    ])
    if (!taskResult?.task) throw new Error(`${reference}: task unavailable`)
    agent = taskResult.task.agent
    event = (history?.events || []).filter((row: { type: string }) => row.type === 'delegate')
      .sort((a: { id: number }, b: { id: number }) => a.id - b.id)[0]
    if (!event) throw new Error(`${reference}: original delegation unavailable`)
  }
  const sender = event.from || event.from_id
  const filter = fleetSearchResultAgentChatFilter({ ...event, from: sender, to: event.to || event.to_id, agentId: agent }, { agents: getAgents() }) as [string, string][][]
  const conversation = filter.length ? filter : fleetFilterForPillDrop('agent', sender)
  if (!conversation.length) throw new Error(`${reference}: conversation unavailable`)
  const homeMessage = String(event.id)
  if (getHudEditor() === editor) {
    const beside = from && chatBesidePress(editor, screen.y, from)
    if (beside?.again) {
      const { again } = beside
      // A new chat in its place, so that it opens at this message.
      editor.deleteShapes([again.id])
      return createOwnedFleetPanelShape(editor, {
        type: 'fleet-chat', x: again.x, y: again.y, meta: { ...again.meta, homeMessage },
        props: { filter: conversation, w: (again.props as { w: number }).w, h: (again.props as { h: number }).h },
      })
    }
    if (beside?.rect) return createHudPanel(editor, 'fleet-chat', beside.rect, { filter: conversation }, { homeMessage, openedByPress: true })
    const size = FLEET_TOOL_DIMS['fleet-chat']
    const rect = gesture === 'press'
      ? panelForPress(editor, screen, size)
      : panelPreview(editor, screen, size, 'fleet-chat')
    return createHudPanel(editor, 'fleet-chat', rect, { filter: conversation }, { homeMessage })
  }
  return createMiniChat(editor, clientPointToPage(editor, screen), conversation, homeMessage, { composer: true })
}

/**
 * A shared file that is not Markdown (a PDF, a page, an image, a source file)
 * opens in a browser tab on its uploaded bytes instead of spawning an
 * InlineDocShape card on the canvas. Markdown keeps its live-document open
 * (openMarkdownChipFromTarget).
 */
export function chatFileCard(target: HTMLElement) {
  const element = target.closest<HTMLElement>('.ref-chip-doc[data-url], .md-file-card[data-url]')
  if (!element || element.classList.contains('src-chip')) return null
  const url = element.dataset.url || ''
  let address: URL
  try { address = new URL(url, window.location.href) } catch { return null }
  if (address.origin !== window.location.origin) return null
  const name = address.pathname === '/api/file' ? address.searchParams.get('path') || '' : address.pathname
  if (/\.(?:md|markdown)$/i.test(name)) return null
  const title = element.querySelector('.md-file-chip')?.textContent?.trim() || element.textContent?.trim() || name.split('/').pop() || 'file'
  return { element, card: { url: `${address.pathname}${address.search}`, title } }
}

export function openChatFileCard(_editor: Editor, target: HTMLElement, _beside?: HTMLElement | null): boolean {
  const file = chatFileCard(target)
  if (!file) return false
  window.open(appendToken(new URL(file.card.url, window.location.href).toString()), '_blank', 'noopener,noreferrer')
  return true
}

/**
 * A file shared with a cited line that has no place in a document of its own
 * here (Lean, code, text): its uploaded copy as a page scrolled to that line,
 * with the line marked. Markdown, Quarto, TeX and PDF chips are not claimed;
 * their openers read the line from the chip.
 */
export function openSourceLineChip(target: HTMLElement): boolean {
  const element = target.closest<HTMLElement>('a.ref-chip-doc[data-url][data-line]')
  if (!element || /\.(?:md|markdown|qmd|tex|pdf)$/i.test(element.dataset.path || '')) return false
  const href = element.getAttribute('href') || ''
  let address: URL
  try { address = new URL(href, window.location.href) } catch { return false }
  if (address.origin !== window.location.origin || address.searchParams.get('render') !== 'source') return false
  window.open(appendToken(address.toString()), '_blank', 'noopener,noreferrer')
  return true
}

/**
 * A plain click on a link to a page of the project being read,
 * `/?project=<this project>&page=N` (with an optional `#anchor`), moves this
 * reader there, as the table of contents does, and records the place it left
 * so Back returns to it; `&item=<label>` moves it to that paper item
 * (openPaperItem). `&history=<version>` opens that version beside the paper,
 * here and not in another tab. A link to another project is not claimed.
 */
export function openProjectPageLink(editor: Editor, target: HTMLElement, doc: Pick<ProjectContextValue, 'pages' | 'projectName'> | null | undefined, showError?: (message: string) => void): boolean {
  const element = target.closest<HTMLAnchorElement>('a[href]')
  if (!element || !doc?.projectName) return false
  const href = element.getAttribute('href') || ''
  const link = projectLinkTarget(href, window.location.href)
  if (!link || link.project !== doc.projectName || (!link.page && !link.item && !link.history && !link.edits)) return false
  const mainEditor = (window as Window & { __tldraw_editor__?: Editor }).__tldraw_editor__ || editor
  if (link.item) openPaperItem(mainEditor, doc, link.item, link.target, message => showError?.(message))
  else if (link.page && link.page > doc.pages.length) {
    showError?.(`${href}: ${doc.projectName} has ${doc.pages.length} page${doc.pages.length === 1 ? '' : 's'} in this reader, so page ${link.page} cannot be shown.`)
  } else if (link.page) {
    const anchor = decodeURIComponent(new URL(href, window.location.href).hash.slice(1))
    recordPlaceDeparture(mainEditor)
    if (anchor) navigateToAnchor(mainEditor, doc, link.page, anchor)
    else navigateToPage(mainEditor, doc, link.page)
  }
  // After the move: the old version or Edits column is lined up with the paper where it is read.
  if (link.history) openHistoryVersion(doc.projectName, link)
  if (link.edits) openEditsColumn(doc.projectName, link.edits)
  return true
}

/** A click on `paper@1a2b3c4` or `@1a2b3c4`: that version, beside the paper open here or in another paper's own tab. */
export function openVersionReference(reference: string, openProject: string | null | undefined): boolean {
  const version = readProjectVersion(reference)
  const project = version && (version.project || openProject)
  if (!version || !project) return false
  if (project === openProject) openHistoryVersion(project, version)
  else window.open(appendToken(new URL(projectLinkHref({ project, history: version.history }), window.location.href).toString()), '_blank', 'noopener,noreferrer')
  return true
}

// The open source map already counts pages across targets in document order.
// Without a target, use the first matching label, as a \ref in the paper does.
function paperItemLabel(item: string, texTarget: string | null) {
  return allLabels().find(label => label.label === item && (!texTarget || label.targetName === texTarget))
}

function paperItemPosition(editor: Editor, label: Label) {
  const place = pdfToEditorCanvas(editor, label.page, 0, label.yTop ?? 0)
  const pageShape = editor.getCurrentPageShapes().find(shape => (shape as { type: string }).type === 'svg-page'
    && (shape.props as { pageIndex?: number }).pageIndex === label.page - 1)
  if (!place || !pageShape) return null
  const section = getPaperLeanSections(editor).flatMap(page => page.paperLeanEntries || [])
    .find(entry => entry.label === label.label && (!label.targetName || entry.target === label.targetName))
  const printedAt = () => {
    const point = section && paperPoints.get(keyOf(section.target, label.label))
    return point && point.shapeId === pageShape.id ? point : null
  }
  // Once measured, the marker is where the item is printed. The source map
  // can put its top lower on the page (measured 81 px at zoom 1).
  const known = printedAt()
  const y = known ? place.pageBounds.y + known.y : place.canvasY
  return { place, pageShape, section, printedAt, known, y }
}

/** The eye opens the viewer on this point in the live paper. Only a link click navigates. */
export function paperItemViewerContent(editor: Editor, item: string, texTarget: string | null) {
  const label = paperItemLabel(item, texTarget)
  if (!label) return null
  const position = paperItemPosition(editor, label)
  if (!position) return null
  const { place, pageShape, y } = position
  return {
    surfaceKey: `paper-item:${pageShape.id}:${label.label}`,
    label: paperItemName(label),
    shapeIds: [pageShape.id],
    bounds: { x: place.pageBounds.x, y, w: place.pageBounds.width, h: 1 },
  }
}

/** A normal item click puts the passage a third of the way down the view
 * and brings its Lean declaration level with it when the column is visible. */
function openPaperItem(editor: Editor, doc: Pick<ProjectContextValue, 'projectName'>, item: string, texTarget: string | null, showError: (message: string) => void, { recordDeparture = true, fitFromMap = false } = {}) {
  const label = paperItemLabel(item, texTarget)
  if (!label) {
    const loaded = allLabels().length
    showError(`${doc.projectName} has no item "${item}"${texTarget ? ` in ${texTarget}` : ''}: ${loaded
      ? `none of the ${loaded} labels in this reader's source map is "${item}".`
      : 'this reader has no source map loaded (the project is not a built TeX paper).'}`)
    return
  }
  const position = paperItemPosition(editor, label)
  if (!position) {
    showError(`${doc.projectName}: ${item} is printed on page ${label.page}, which is not on this canvas.`)
    return
  }
  if (recordDeparture) recordPlaceDeparture(editor)
  const { place, pageShape, section, printedAt, known, y } = position
  const x = place.pageBounds.x + place.pageBounds.width / 2
  if (fitFromMap && editor.getCamera().z <= SPATIAL_MAP_ZOOM) {
    // At phone widths the initial fit with desktop margins can leave only
    // map placeholders. Fit the addressed page and keep the item at one third.
    const { w, h } = editor.getViewportScreenBounds()
    const fit = Math.min(1, w / place.pageBounds.width)
    const z = fit > SPATIAL_MAP_ZOOM ? fit : SPATIAL_MID_ZOOM
    editor.setCamera({ x: w / (2 * z) - x, y: h / (3 * z) - y, z })
  } else {
    const camera = recordDeparture ? beginJump(editor) : editor
    camera.centerOnPoint({ x, y: y + editor.getViewportPageBounds().h / 6 })
  }
  if (!section || !isPaperLeanVisible(doc.projectName)) return
  // Hiding ends this alignment, even if the reader shows Lean again before
  // a delayed page measurement or the next layout pass.
  let cancelled = false
  const stopWatching = subscribePaperLeanVisibility(() => {
    if (!isPaperLeanVisible(doc.projectName)) cancelled = true
  })
  const levelWith = (point: { x: number; y: number } | null) =>
    point ? { paperOffsetX: point.x, paperOffsetY: point.y } : { paperOffsetY: place.canvasY - place.pageBounds.y }
  const jump = (point: { x: number; y: number } | null) => {
    if (cancelled || editor.isDisposed) return stopWatching()
    void jumpToPaperLeanEntry(editor, {
      target: section.target, label: label.label, paperShapeId: pageShape.id, ...levelWith(point), onError: showError,
    }).then(() => relevel()).finally(stopWatching)
  }
  // The column restacks while the layout settles after the move, which can
  // take it off the item's level. While the view is where the move left it,
  // the column alone is brought level again (keepCamera: the paper and the
  // view never move); the reader moving the view ends this.
  const relevel = async () => {
    if (cancelled || editor.isDisposed) return
    const camera = editor.getCamera()
    const started = Date.now()
    while (Date.now() - started < RELEVEL_MS) {
      await new Promise(resolve => setTimeout(resolve, 300))
      if (cancelled || editor.isDisposed) return
      const now = editor.getCamera()
      if (now.x !== camera.x || now.y !== camera.y || now.z !== camera.z) return
      await jumpToPaperLeanEntry(editor, { target: section.target, label: label.label, paperShapeId: pageShape.id, ...levelWith(printedAt()), keepCamera: true, pulse: false })
    }
  }
  if (known) return jump(known)
  // The page's printed points are measured once it renders on screen.
  const started = Date.now()
  const stop = subscribePaperPoints(() => {
    const point = printedAt()
    if (!point) return
    stop()
    clearTimeout(timer)
    jump(point)
  })
  const timer = setTimeout(() => { stop(); jump(printedAt()) }, PRINTED_POINT_WAIT_MS - (Date.now() - started))
}

// How long a paper item link waits for its page's printed points before
// bringing the Lean level with the source map's place instead.
const PRINTED_POINT_WAIT_MS = 2000
// How long after the move the column is levelled again as the layout settles.
const RELEVEL_MS = 6000

let initialItemHandled = ''

/**
 * A reader opened at `/?project=<p>&item=<label>[&target=<texBase>]` (a link
 * followed from outside chat, or a new tab): once the source map, the item's
 * page and the session's camera restore are in, and the Paper ⇄ Lean column
 * when the paper has one, the reader goes to the item as a chat click takes
 * it there (openPaperItem). Done once; `item` and `target` then leave the
 * address, so a reload does not jump again.
 */
export function openInitialPaperItem(editor: Editor, projectName: string) {
  const params = new URLSearchParams(window.location.search), link = readProjectLink(params)
  const item = link?.item
  if (!item || link.project !== projectName || initialItemHandled === window.location.href) return
  initialItemHandled = window.location.href
  const texTarget = link.target
  const started = Date.now()
  const attempt = () => {
    if (editor.isDisposed) return
    const elapsed = Date.now() - started
    const labels = allLabels()
    const label = paperItemLabel(item, texTarget)
    const pageReady = !label || editor.getCurrentPageShapes().some(shape => (shape as { type: string }).type === 'svg-page'
      && (shape.props as { pageIndex?: number }).pageIndex === label.page - 1)
    const restored = Boolean((window as Window & { __tldaCameraRestoredAt?: number }).__tldaCameraRestoredAt) || elapsed > 1500
    // The column is listed once its sections are placed; a paper without one
    // waits a few seconds for it and then goes without.
    const visible = isPaperLeanVisible(projectName)
    const sections = visible ? getPaperLeanSections(editor) : []
    const section = label && sections.find(page => page.paperLeanEntries?.some(entry => entry.label === label.label
      && (!label.targetName || entry.target === label.targetName)))
    // The section's frame reports loaded before its entries are in on a
    // first load; the jump then finds no entry. Wait for the entry itself.
    const entryLoaded = !section || Boolean(htmlIframeElements.get(section.shapeId)?.contentDocument
      ?.querySelector(`[data-lean-label="${CSS.escape(label.label)}"]`)) || elapsed > 8000
    const columnReady = !visible || !label || (sections.length > 0 && entryLoaded) || elapsed > 5000 && !section
    if (elapsed < 20_000 && (!labels.length || !pageReady || !restored || !columnReady)) {
      window.setTimeout(attempt, 150)
      return
    }
    const address = new URL(window.location.href)
    address.searchParams.delete('item')
    address.searchParams.delete('target')
    try { window.history.replaceState(window.history.state, '', address.toString()) } catch { /* restricted history */ }
    openPaperItem(editor, { projectName }, item, texTarget, message => {
      log.error('paper-item', message)
      void import('../document-pages/navigateToast').then(({ showNavigateToast }) => showNavigateToast(editor, 'shape:none' as TLShapeId, message))
    }, { recordDeparture: false, fitFromMap: !params.has('cz') })
  }
  attempt()
}

type DocumentSourceRead = Awaited<ReturnType<typeof documentSourceFile>> | { error: unknown }
// Only the current hover owns this read. Leaving the link discards it; clicking
// consumes it. This starts the existing source lookup before the click, while
// the existing hover preview fetches the rendered document itself.
const hoveredDocumentSources = new WeakMap<HTMLElement, Promise<DocumentSourceRead>>()

export function prefetchChatDocument(target: HTMLElement) {
  const link = chatPlaceLink(target)
  if (!link || hoveredDocumentSources.has(link.element)) return
  if (resolveSourcePlace(link.placeHref)) return
  hoveredDocumentSources.set(link.element, documentSourceFile({ url: link.placeHref }, window.location.href)
    .catch(error => ({ error })))
}

export function forgetPrefetchedChatDocument(target: HTMLElement) {
  const link = chatPlaceLink(target)
  if (link) hoveredDocumentSources.delete(link.element)
}

// A document someone shares with you is pre-opened when the message arrives:
// the same source lookup a click runs, without the panel. At most
// SHARED_PREOPEN_LIMIT are held (oldest dropped first), and each is evicted
// SHARED_PREOPEN_TTL_MS after arrival, so a late click reads current metadata.
export const SHARED_PREOPEN_LIMIT = 8
export const SHARED_PREOPEN_TTL_MS = 5 * 60_000
const sharedDocumentSources = new Map<string, { read: Promise<DocumentSourceRead>; expires: number }>()
const sharedMessageIds = new Set<string>()

function evictSharedDocuments(now: number) {
  for (const [href, entry] of sharedDocumentSources) if (entry.expires <= now) sharedDocumentSources.delete(href)
  while (sharedDocumentSources.size > SHARED_PREOPEN_LIMIT) sharedDocumentSources.delete(sharedDocumentSources.keys().next().value!)
}

/**
 * The stored upload name of a chip's `/api/file` attachment URL, when it is a
 * document an upload files as a live project document: Markdown or Lean.
 */
export function uploadedMarkdownName(sourceUrl: string | undefined): string | null {
  if (!sourceUrl) return null
  let address: URL
  try { address = new URL(sourceUrl, window.location.href) } catch { return null }
  if (address.origin !== window.location.origin || address.pathname !== '/api/file') return null
  const name = (address.searchParams.get('path') || '').split('/').pop() || ''
  return !name.startsWith('.') && /\.(md|markdown|lean)$/i.test(name) ? name : null
}

/** The page a filed document is served at: the server's markdownColumnFileForSource. */
function servedPageName(path: string) {
  return path.replace(/\.lean$/i, '.lean.html').replace(/\.(md|markdown)$/i, '.html')
}

/** Live messages from someone else: their links pre-open once rendered. */
export function noteSharedChatMessages(events: readonly { id?: unknown; _dbId?: unknown; from?: unknown; from_id?: unknown }[], me: readonly unknown[]) {
  for (const event of events) {
    const id = event._dbId ?? event.id
    if (id == null || me.some(self => self && (self === event.from || self === event.from_id))) continue
    sharedMessageIds.add(String(id))
    if (sharedMessageIds.size > SHARED_PREOPEN_LIMIT) sharedMessageIds.delete(sharedMessageIds.values().next().value!)
  }
}

/** Pre-open the document links of any noted message rendered under root. */
export function preopenSharedChatDocuments(root: ParentNode, now = Date.now()) {
  if (!sharedMessageIds.size) return
  root.querySelectorAll<HTMLElement>('[data-msg-id]').forEach(line => {
    const id = line.dataset.msgId || ''
    if (!sharedMessageIds.delete(id)) return
    line.querySelectorAll<HTMLElement>(CHAT_DOC_LINK_SELECTOR).forEach(element => {
      const link = chatPlaceLink(element)
      if (!link || resolveSourcePlace(link.placeHref)) return
      sharedDocumentSources.delete(link.placeHref)
      // A prefetch only: a passive view of a message reads and writes nothing
      // to any project. A click resolves the document (a source Part for
      // another project's file) and may then use what this read.
      const read = documentSourceFile({ url: link.placeHref }, window.location.href).catch(error => ({ error }))
      sharedDocumentSources.set(link.placeHref, { expires: now + SHARED_PREOPEN_TTL_MS, read })
    })
  })
  evictSharedDocuments(now)
}

function takeSharedDocument(placeHref: string, now = Date.now()) {
  evictSharedDocuments(now)
  const entry = sharedDocumentSources.get(placeHref)
  sharedDocumentSources.delete(placeHref)
  return entry?.read
}

/** Rendered links arrive in screen coordinates; their destination owns the frame. */
export async function openChatDocument(editor: Editor, clientPoint: { x: number; y: number }, href: string, title: string, prefetched?: Promise<DocumentSourceRead>, placement: 'click' | 'drop' = 'drop', beforeCreate?: () => void, showError?: (message: string) => void): Promise<OpenedDocument> {
  const card = docPlaceCard(href, title)
  if (!card) throw new Error(`No rendered document place in ${href}.`)
  const source = await (prefetched || documentSourceFile({ url: href }, window.location.href))
  if ('error' in source) throw source.error
  const { owner, file } = source
  const openProject = openProjectName()
  // The document stays open even when the cited passage is missing. Preview Go
  // handles the same result in the preview itself.
  async function open(name: string, meta: Record<string, unknown>, url: string, place: AnnotationViewerSlideFrame['place'] | null, identity?: 'rendered-url') {
    const opened = placement === 'click'
      ? await showMarkdownDocument(editor, clientPoint, name, meta, url, place, identity)
      : await createMarkdownDocviewFromContent(editor, clientPointToPage(editor, clientPoint, getHudEditor() ? FLEET_HUD_VIEWPORT_ID : undefined), name, '', meta, url, place, identity)
    if (!opened) throw new Error('The document resolved, but no document panel could be created for the current user and device.')
    if (opened.focusError) showError?.(opened.focusError)
    return opened
  }
  if (/\.(md|markdown|lean)$/i.test(file) && openProject && owner !== openProject && !source.version) {
    // Another project's document opens as a source Part of the open project:
    // a read-only live window onto `owner`'s accepted source, with no copy
    // here. The Part is a manifest record, so it answers at once; a repeat
    // open returns the same Part and the same canvas node.
    const address = new URL(href, window.location.href)
    const parsed = parseDocPlace(`${address.pathname}${address.hash}`)
    if (!parsed) throw new Error(`No rendered document place in ${href}.`)
    const resolved = await resolveLiveMarkdown(openProject, file, title, undefined, owner)
    if (!resolved.ok) throw new Error(resolved.error)
    beforeCreate?.()
    return open(resolved.title || title, {
      materializedDoc: openProject,
      materializedFile: resolved.outputFile,
      sourceFileName: file.split('/').pop() || file,
      spatialWorldIdentity: sourcePartIdentity(owner, file),
    }, `/docs/${openProject}/${resolved.outputFile}?t=${Date.now()}`, parsed.place)
  }
  if (!/\.(md|markdown)$/i.test(file)) {
    // A card loads this same address. When the server answers it with an
    // error, the card can only say "Not built", which is false for a built
    // project whose place names no page (a LaTeX preamble line, a PDF's
    // `.html`). Report what the link's hover reports instead.
    const availability = await loadDocumentLinkPreview(href, window.location.href)
    if (availability.state === 'unavailable' && 'label' in availability) throw new Error(availability.label)
  }
  beforeCreate?.()
  if (/\.(md|markdown)$/i.test(file)) {
    const address = new URL(href, window.location.href)
    const parsed = parseDocPlace(`${address.pathname}${address.hash}`)
    if (!parsed) throw new Error(`No rendered Markdown place in ${href}.`)
    return open(title, {
      materializedDoc: owner,
      materializedFile: parsed.file,
      sharedDocPath: file,
    }, `${parsed.url}${address.search}`, parsed.place, 'rendered-url')
  }
  const externalUrl = appendToken(new URL(href, window.location.href).toString())
  window.open(externalUrl, '_blank', 'noopener,noreferrer')
  return { externalUrl }
}

/** Go uses the same document/card and live Markdown actions as primary clicks. */
export async function openAnnotationFrame(editor: Editor, point: { x: number; y: number }, frame: Exclude<AnnotationViewerFrame, { mode: 'source' }>, title: string, beforeCreate?: () => void): Promise<OpenedDocument> {
  let opened: OpenedDocument
  if (frame.mode === 'paper') {
    if (frame.offset == null || !Number.isFinite(frame.offset)) throw new Error('The paper has no visible passage to embed.')
    beforeCreate?.()
    return { shapeId: createDocCard(editor, paperCardPoint(editor), {
      url: frame.href, title, paperOffset: frame.offset,
    }) }
  }
  if (frame.reading) {
    beforeCreate?.()
    return { shapeId: createReadingCard(editor, frame.reading.link, frame.reading.paperOffsetY) }
  }
  if (frame.markdownSource) {
    const source = frame.markdownSource
    opened = await openLiveMarkdownDocument({
      mainEditor: editor, clientPoint: point, title,
      sourcePath: source.path, sourceUrl: source.url, sourceShapeId: source.sourceShapeId,
      sourceProject: source.sourceProject, sourceEvent: source.eventId ?? null,
      projectName: source.projectName, logPrefix: 'annotation-viewer',
    }, beforeCreate)
  } else {
    const target = slidePreviewTarget(frame.href, window.location.href) || documentPreviewTarget(frame.href, window.location.href)
    if (!target) throw new Error('The preview has no resolvable document address in this app.')
    const resolved = await resolveSlideFrame(target.path, target.place)
    if (resolved.deck ? !resolved.at : !resolved.section) throw new Error(resolved.problem || `The addressed place is missing from ${target.path}.`)
    const place = target.place
    const fragment = place.kind === 'line'
      ? `#L${place.line}${place.file ? `@${place.file}` : ''}`
      : place.slideId ? `#${place.slideId}${place.frame ? `:frame-${place.frame}` : ''}` : ''
    opened = await openChatDocument(editor, point, `${target.path}${fragment}`, title, undefined, 'click', beforeCreate)
  }
  if (opened.focusError) throw new Error(opened.focusError)
  return opened
}

/**
 * A paper's link to a rendered tlda document opens like the same link shared in
 * chat, in the workspace; any other address keeps opening in a browser tab.
 */
export function openPaperDocumentLink(editor: Editor, clientPoint: { x: number; y: number }, href: string, showError?: (message: string) => void) {
  let address: URL | null = null
  try { address = new URL(href, window.location.href) } catch { /* not an address */ }
  if (!address || address.origin !== window.location.origin || !docPlaceCard(`${address.pathname}${address.hash}`, href)) {
    window.open(href, '_blank', 'noopener,noreferrer')
    return
  }
  editor.markHistoryStoppingPoint()
  void openChatDocument(editor, clientPoint, `${address.pathname}${address.search}${address.hash}`, address.pathname.split('/').pop() || href, undefined, 'click', undefined, showError)
    .catch(error => {
      const message = `Could not open ${href}: ${error instanceof Error ? error.message : String(error)}`
      log.error('paper-link', message)
      showError?.(message)
    })
}

/**
 * A line of this canvas's own TeX source: its place in the paper, through
 * SyncTeX. False when the address is not one.
 */
function focusSourcePlace(mainEditor: Editor, placeHref: string, title: string): boolean {
  const sourcePlace = resolveSourcePlace(placeHref)
  if (!sourcePlace) return false
  const center = sourcePlace.y + SYNCTEX_VIEWBOX_OFFSET
  const reference = { label: '', page: sourcePlace.page,
    yTop: Math.max(0, center - 40), yBottom: Math.min(PDF_HEIGHT, center + 160), title }
  if (updateReferenceDocviews(mainEditor, reference) === 0) {
    const point = pdfToEditorCanvas(mainEditor, sourcePlace.page, 0, sourcePlace.y)
    if (point) beginJump(mainEditor).centerOnPoint({ x: point.canvasX, y: point.canvasY }, { animation: { duration: 300 } })
  }
  return true
}

export function openChatPlaceLink(editor: Editor, target: HTMLElement, beside?: HTMLElement | null, showError?: (message: string) => void): boolean {
  const place = chatPlaceLink(target)
  if (!place) return false
  const mainEditor = (window as Window & { __tldraw_editor__?: Editor }).__tldraw_editor__ || editor
  if (focusSourcePlace(mainEditor, place.placeHref, place.title)) return true
  mainEditor.markHistoryStoppingPoint()
  const rect = (beside || place.element).getBoundingClientRect()
  const point = { x: rect.right + 16, y: place.element.getBoundingClientRect().top }
  const key = chipOpenKey(place.placeHref, '')
  if (!beginChipOpen(place.element, key)) return true
  const prefetched = hoveredDocumentSources.get(place.element) || takeSharedDocument(place.placeHref)
  hoveredDocumentSources.delete(place.element)
  void openChatDocument(mainEditor, point, place.placeHref, place.title, prefetched, 'click', undefined, showError)
    .catch(error => {
      const message = `Could not open ${place.title}: ${error instanceof Error ? error.message : String(error)}`
      log.error('chat-document', message, { href: place.placeHref })
      showError?.(message)
    })
    .finally(() => endChipOpen(place.element, key))
  return true
}

type SourcePlace = { reached: true; projectPath: string; page: string | null; pageSource?: string | null; reason?: string } | { reached: false; inCheckout?: boolean; reason?: string }

async function readSourcePlace(project: string, path: string, eventId: string | null): Promise<SourcePlace> {
  const params = new URLSearchParams({ path })
  if (eventId) params.set('event', eventId)
  const response = await fetch(`/api/projects/${encodeURIComponent(project)}/source-place?${params}`)
  const body = await response.json().catch(() => null)
  if (!response.ok) throw new Error(body?.error || `HTTP ${response.status}`)
  return body
}

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The file's own text as a page: its upload, or the sender's copy read through the message. */
async function sourceTextPage(path: string, url: string | undefined, eventId: string | null, line: number | undefined, note: string) {
  let heading = path
  let text: string
  if (url) {
    const response = await fetch(url)
    if (!response.ok) throw new Error(`${path}: the upload answered HTTP ${response.status}`)
    text = await response.text()
  } else {
    if (!eventId) throw new Error(`${path} has no upload and is not in a recorded message`)
    const params = new URLSearchParams({ event: eventId, path })
    if (line) params.set('line', String(line))
    const response = await fetch(`/api/file-preview?${params}`)
    const body = await response.json().catch(() => null)
    if (!response.ok) throw new Error(body?.error || `${path}: HTTP ${response.status}`)
    text = String(body.content || '')
    heading = `${path} · lines ${body.startLine}–${body.endLineShown} of ${body.totalLines}`
  }
  return `<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:12px 16px;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;color:#222;background:#fff}`
    + `header{font:12px system-ui,sans-serif;color:#666;margin-bottom:8px}pre{margin:0;white-space:pre-wrap;word-break:break-word}</style>`
    + `<header>${escapeHtml(heading)}<br>${escapeHtml(note)}</header><pre>${escapeHtml(text)}</pre>`
}

/**
 * A `.qmd` or `.tex` named in chat. When the open project already carries it,
 * the click opens the project at that file, the way a place link to it would.
 * Otherwise the annotation viewer shows its text. Nothing is filed: a chapter
 * or an `\input` fragment declared as its own root would build alone and fail.
 */
export function openSourcePlaceChip(editor: Editor, target: HTMLElement, beside?: HTMLElement | null, showError?: (message: string) => void): boolean {
  const element = target.closest<HTMLElement>(MARKDOWN_CHIP_SELECTOR)
  const source = element && sourcePlaceChipSource(element)
  if (!element || !source) return false
  const pdf = /\.pdf$/i.test(source.path)
  // With no project to add it to, a PDF keeps opening its uploaded bytes.
  if (pdf && !openProjectName()) return false
  const mainEditor = (window as Window & { __tldraw_editor__?: Editor }).__tldraw_editor__ || editor
  const key = chipOpenKey(source.url || '', source.path)
  if (!beginChipOpen(element, key)) return true
  const title = chipFileTitle(source.path) || source.path
  const eventId = chipMessageId(element)
  const project = openProjectName()
  void (async () => {
    const place = project ? await readSourcePlace(project, source.path, eventId) : { reached: false as const, reason: 'no project is open' }
    if (pdf && !place.reached) {
      // A PDF already in this project's checkout is not filed again; one from
      // elsewhere is added to the open project the way a shared .md is.
      if (place.inCheckout) throw new Error(place.reason || `${source.path} is already a file of ${project}`)
      const rect = (beside || element).getBoundingClientRect()
      await openLiveMarkdownViewer({
        mainEditor, clientPoint: { x: rect.right + 16, y: element.getBoundingClientRect().top }, title,
        sourcePath: source.path, sourceUrl: source.url, sourceEvent: eventId, logPrefix: 'chat-source-file', showError, projectName: project,
      })
      return
    }
    let note = project ? `Not in ${project}: ${place.reason || 'its checkout does not carry it'}. Shown as text; nothing was added.` : 'No project is open. Shown as text; nothing was added.'
    if (place.reached && /\.tex$/i.test(place.projectPath)) {
      // A TeX file is a place in the paper: the named line, or the file's first
      // typeset line. A file that typesets nothing (macros) has no place there.
      const line = source.line || firstTypesetLine(place.projectPath)
      if (line && focusSourcePlace(mainEditor, `/docs/${project}/${place.page}#L${line}@${place.projectPath}`, title)) return
      note = `${place.projectPath} is part of ${project}, but ${source.line ? `line ${source.line}` : 'nothing in it'} has a place in the rendered paper. Shown as text; nothing was added.`
    } else if (place.reached && !place.page) {
      note = `${place.projectPath} is part of ${project}: ${place.reason}. Shown as text; nothing was added.`
    } else if (place.reached) {
      // This project's own page: go to it in the workspace, where it is live.
      if (place.pageSource && navigateToSourcePage(mainEditor, place.pageSource)) return
      const rect = (beside || element).getBoundingClientRect()
      mainEditor.markHistoryStoppingPoint()
      await openChatDocument(mainEditor, { x: rect.right + 16, y: element.getBoundingClientRect().top }, `/docs/${project}/${place.page}`, title, undefined, 'click')
      return
    }
    let html: string
    let renderedNote = false
    if (/\.qmd$/i.test(source.path)) {
      try {
        html = await loadMarkdownChipPreview({
          path: source.path, url: source.url, eventId,
          base: window.location.href, signal: new AbortController().signal,
        })
        renderedNote = true
      } catch {
        html = await sourceTextPage(source.path, source.url, eventId, source.line, note)
      }
    } else {
      html = await sourceTextPage(source.path, source.url, eventId, source.line, note)
    }
    await whenDeviceReady()
    const rect = element.getBoundingClientRect()
    dispatchManagedAnnotationViewerRequest({
      surfaceKey: `${renderedNote ? 'qmd-preview' : 'source-text'}:${eventId || ''}:${source.url || source.path}`,
      bounds: { x: 0, y: 0, w: 1, h: 1 }, label: title, chipRect: rect, pinned: true, centerOnAnchor: true,
      owner: { userId: getHumanId(), deviceId: getDeviceId() }, viewport: { w: window.innerWidth, h: window.innerHeight },
      frame: { mode: 'section', path: '', href: '', at: null, srcDoc: html, ...(renderedNote ? { renderedNote: true } : {}),
        place: source.line ? { kind: 'line', line: source.line } : { kind: 'slide', slideId: '' } },
    })
  })()
    .catch(error => {
      const message = `Could not open ${title}: ${error instanceof Error ? error.message : String(error)}`
      log.error('chat-source-file', message, { path: source.path, project })
      showError?.(message)
    })
    .finally(() => endChipOpen(element, key))
  return true
}

type MarkdownColumnOptions = {
  editor: Editor
  sourceShapeId: string
  title: string
  sourceEl: HTMLElement
  placementEl?: HTMLElement | null
  sourcePath?: string
  sourceUrl?: string
  logPrefix: string
  showError?: (message: string) => void
  /** The caller's open project (ProjectContext). Wins over the URL, which
   *  does not always name the open document. */
  projectName?: string | null
}

type ChipSource = {
  path?: string
  section?: string
  url?: string
}

type OpenMarkdownChipOptions = {
  target: HTMLElement
  stopPropagation: () => void
  openMarkdownColumn: (title: string, sourceEl: HTMLElement, source?: ChipSource) => void | Promise<void>
  showError?: (message: string) => void
}

// Opening a chip is a live-resolve POST before anything appears on screen.
// Nothing marked the chip as working and nothing kept a second click from
// starting a second chain, so a click that looked ignored and was clicked
// again opened a second column and a second viewer request — one intent, N
// objects. One open per chip at a time, and the chip says so for as long as
// it runs.
const openingChips = new Set<string>()

export function chatFileOpenError(title: string, error: unknown) {
  return `Could not open ${title}: ${error instanceof Error ? error.message : String(error)}`
}

function chipMessageId(chip: HTMLElement) {
  return chip.dataset.fileEvent || chip.closest('[data-msg-id]')?.getAttribute('data-msg-id') || null
}

function chipOpenKey(url: string, path: string, section?: string, eventId?: string | null) {
  return JSON.stringify([url, path, section || '', eventId || ''])
}

function beginChipOpen(chip: HTMLElement, key: string): boolean {
  if (openingChips.has(key)) return false
  openingChips.add(key)
  chip.classList.add('chip-opening')
  chip.setAttribute('aria-busy', 'true')
  return true
}

function endChipOpen(chip: HTMLElement, key: string) {
  openingChips.delete(key)
  chip.classList.remove('chip-opening')
  chip.removeAttribute('aria-busy')
}

type LiveMarkdownViewerOptions = {
  mainEditor: Editor
  /** Screen point beside the clicked chip. */
  clientPoint: { x: number; y: number }
  title: string
  sourcePath?: string
  sourceUrl?: string
  sourceProject?: string
  sourceShapeId?: string
  /** The chat message carrying the chip, when the chip is in a message. */
  sourceEvent?: string | number | null
  logPrefix: string
  showError?: (message: string) => void
  projectName?: string | null
}

function sourcePartIdentity(project: string, file: string) {
  return JSON.stringify(['source', project, file])
}

type FilingResult = { ok: true; outputFile: string; projectPath?: string; title?: string; spatialWorldIdentity?: string } | { ok: false; error: string }
const pendingFilings = new Map<string, Promise<FilingResult>>()

/** Resolve the live page used by a click, drop or card. */
export function resolveLiveMarkdown(
  projectName: string | null,
  sourcePath: string | undefined,
  _title?: string,
  sourceUrl?: string | undefined,
  sourceProject?: string,
  sourceEvent?: string | number | null,
): Promise<FilingResult> {
  if (!projectName || (!sourcePath && !uploadedMarkdownName(sourceUrl))) {
    return Promise.resolve({ ok: false, error: projectName ? 'no source path' : 'no open document' })
  }
  const body = JSON.stringify({ sourcePath, sourceUrl, ...(sourceProject ? { sourceProject } : {}), ...(sourceEvent ? { event: sourceEvent } : {}) })
  return coalesceInflight(pendingFilings, JSON.stringify([projectName, body]), () => fetch(`/api/projects/${projectName}/parts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  }).then(async (res) => {
    const result = await res.json().catch(() => null)
    if (!res.ok || !result?.ok || !result?.outputFile) {
      const detail = res.ok ? 'the server returned no document address' : `the parts request returned HTTP ${res.status}`
      return { ok: false as const, error: result?.error || `${projectName}: ${detail}` }
    }
    const resolvedTitle = typeof result.title === 'string' && result.title ? result.title : undefined
    return {
      ok: true as const,
      outputFile: result.outputFile as string,
      ...(result.kind === 'source-part' ? { spatialWorldIdentity: sourcePartIdentity(result.sourceProject, result.sourcePath) } : {}),
      ...(result.adoption ? { spatialWorldIdentity: result.outputFile as string } : {}),
      ...(typeof result.projectPath === 'string' ? { projectPath: result.projectPath } : {}),
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
    }
  }).catch((err) => ({
    ok: false as const,
    error: err instanceof Error ? err.message : String(err),
  })))
}

/**
 * Resolve a chip's file as a live document of the open project and open it in
 * the annotation viewer. Its Go action navigates to the document itself.
 */
export async function openLiveMarkdownViewer(options: LiveMarkdownViewerOptions): Promise<void> {
  const { title, sourcePath, sourceUrl, sourceEvent, sourceShapeId, logPrefix, showError } = options
  const { x, y } = options.clientPoint
  const placement = {
    chipRect: { left: x, right: x, top: y, bottom: y, width: 0, height: 0 },
    pinned: true, viewport: { w: window.innerWidth, h: window.innerHeight }, centerOnAnchor: true,
  }
  try {
    const projectName = openProjectName(options.projectName)
    if (!projectName) {
      const path = sourcePath || uploadedMarkdownName(sourceUrl)
      if (!path || (!uploadedMarkdownName(sourceUrl) && !sourceEvent)) throw new Error('No open project or recorded preview.')
      // The index has no filing destination. Show the existing authorized
      // file preview there without creating a project or a canvas document.
      const html = await loadMarkdownChipPreview({ path, url: sourceUrl, eventId: sourceEvent,
        base: window.location.href, signal: new AbortController().signal }, fetch)
      await whenDeviceReady()
      dispatchManagedAnnotationViewerRequest({
        ...placement, surfaceKey: `markdown-preview:${sourceEvent || ''}:${sourceUrl || path}`,
        bounds: { x: 0, y: 0, w: 1, h: 1 }, label: title,
        owner: { userId: getHumanId(), deviceId: getDeviceId() }, source: sourceShapeId,
        frame: { mode: 'section', path: '', href: sourceUrl || '', at: null, srcDoc: html,
          place: { kind: 'slide', slideId: '' }, markdownSource: { path, url: sourceUrl, sourceShapeId, eventId: sourceEvent } },
      })
      return
    }
    const materialized = await openLiveMarkdownDocument({ ...options, projectName })
    dispatchManagedAnnotationViewerRequest({
      ...placement, surfaceKey: materialized.surface.surfaceId,
      bounds: materialized.bounds, shapeIds: [materialized.shapeId], label: materialized.surface.payload.title,
      useFullBounds: true, owner: materialized.surface.owner, source: materialized.surface.surfaceId,
    })
  } catch (err) {
    log.error(logPrefix, 'markdown document panel could not open', {
      title, sourcePath, error: err instanceof Error ? err.message : String(err),
    })
    showError?.(chatFileOpenError(title, err))
  }
}

/** Resolve one canvas document; opening a preview must not create another kind of panel. */
async function openLiveMarkdownDocument(options: LiveMarkdownViewerOptions, beforeCreate?: () => void) {
  const { mainEditor, clientPoint, title, sourcePath, sourceUrl, sourceShapeId, sourceEvent } = options
  // The open document, not the address bar: pathname routes and in-app
  // navigation open projects ?project= never names.
  const projectName = openProjectName(options.projectName)
  const upload = uploadedMarkdownName(sourceUrl)
  if (!projectName) throw new Error('No open project for this Markdown file.')
  const committing = resolveLiveMarkdown(projectName, sourcePath, title, sourceUrl, options.sourceProject, sourceEvent)
  const eventId = Number(sourceEvent)
  const messageMarkdown = Number.isSafeInteger(eventId) && eventId > 0
    && sourcePath && /\.(md|markdown)$/i.test(sourcePath)
  const recordedMarkdown = !sourceUrl && messageMarkdown
  const absoluteMessage = recordedMarkdown && sourcePath.startsWith('/')
  const relative = recordedMarkdown && !absoluteMessage ? sourcePath.replace(/^(?:\.\/)+/, '') : ''
  const isRelativeFile = relative.split('/').every(part => part && !part.startsWith('.') && !part.includes('\\'))
  const previewName = upload || (isRelativeFile ? relative : null)
  const meta = {
    ...(sourceShapeId ? { sourceChatShapeId: sourceShapeId } : {}),
    ...(options.sourceProject && options.sourceProject !== projectName && sourcePath
      ? { spatialWorldIdentity: sourcePartIdentity(options.sourceProject, sourcePath) }
      : sourcePath ? { materializedSourcePath: sourcePath } : {}),
    // Only the checkout owner can name an absolute path's destination. Until
    // it does, the same recorded share should reopen the same reader.
    ...(absoluteMessage ? {
      spatialWorldIdentity: JSON.stringify(['message', projectName, eventId, sourcePath]),
      materializedProjectPath: null,
    } : {}),
    materializedDoc: projectName,
  }
  if (previewName || absoluteMessage) {
    const source = upload ? { sourceUrl, ...(messageMarkdown ? { sourcePath } : {}) } : { sourcePath }
    // A failed preview preparation must not discard a successful filing or
    // send a second submission. The original request still owns the result.
    const transient = await writeTransientPart(projectName, {
      ...source, title, clicked: true, ...(sourceEvent ? { event: sourceEvent } : {}),
    }).catch(error => {
      log.warn(options.logPrefix, 'could not prepare Markdown preview', { title, error: String(error) })
      return null
    })
    if (transient) {
      beforeCreate?.()
      const checkout = transient.checkout
      const identity = checkout && (checkout.project === projectName
        ? servedPageName(checkout.file)
        : sourcePartIdentity(checkout.project, checkout.file))
      const column = await createTemporaryMarkdownColumn(mainEditor, clientPointToPage(mainEditor, clientPoint), title, '', {
        ...meta, markdownPartState: 'filing',
        ...(identity ? { spatialWorldIdentity: identity } : {}),
        materializedFile: checkout ? null : previewName ? servedPageName(previewName) : null,
        sourceFileName: sourcePath?.split('/').pop() || previewName,
      }, `/docs/${projectName}/${transient.outputFile}?t=${Date.now()}`)
      followCommit(mainEditor, String(column.shapeId), projectName, transient.partId, committing, error => {
        log.error(options.logPrefix, 'Markdown filing was not confirmed', { title, sourcePath, error })
        const message = `Filing ${title} in ${projectName} was not confirmed. ${error}`
        options.showError?.(message)
      }, column.url)
      return column
    }
  }
  const resolved = await committing
  if (!resolved.ok) throw new Error(resolved.error)
  beforeCreate?.()
  return createTemporaryMarkdownColumn(mainEditor, clientPointToPage(mainEditor, clientPoint), resolved.title || title, '', {
    ...meta, markdownPartState: null,
    ...(resolved.spatialWorldIdentity ? { spatialWorldIdentity: resolved.spatialWorldIdentity } : {}),
    materializedFile: resolved.outputFile,
    materializedProjectPath: resolved.projectPath || null,
  }, `/docs/${projectName}/${resolved.outputFile}?t=${Date.now()}`)
}


/** Open a clicked chip as a live document of the currently open project. */
export async function openChatMarkdownColumn(options: MarkdownColumnOptions): Promise<void> {
  const { editor, sourceShapeId, title, sourceEl, placementEl, sourcePath, sourceUrl, logPrefix, showError } = options
  const sourceRect = sourceEl.getBoundingClientRect()
  const placement = (placementEl ?? sourceEl).getBoundingClientRect()
  const left = Math.max(12, placement.right + 16)
  const top = Math.max(12, sourceRect.top)
  const mainEditor = (window as Window & { __tldraw_editor__?: Editor }).__tldraw_editor__ || editor
  const markdown = markdownChipSource(sourceEl)
  if (markdown?.sourceProject) {
    const content = await markdownChipViewerContent(mainEditor, sourceEl, markdown, {
      projectName: openProjectName(options.projectName) || '', sourceShapeId, eventId: null,
      base: window.location.href, signal: new AbortController().signal,
    })
    if (content) {
      await whenDeviceReady()
      dispatchManagedAnnotationViewerRequest({
        ...content, label: title, chipRect: sourceRect, source: sourceShapeId, pinned: true, centerOnAnchor: true,
        owner: { userId: getHumanId(), deviceId: getDeviceId() }, viewport: { w: window.innerWidth, h: window.innerHeight },
      })
    }
    return
  }
  // The chip's message, when it is in one: chips in search results or Go have
  // no enclosing message and keep resolving without it.
  const sourceEvent = chipMessageId(sourceEl)
  return openLiveMarkdownViewer({
    mainEditor,
    clientPoint: { x: left, y: top },
    title,
    sourcePath,
    sourceUrl,
    sourceShapeId,
    sourceEvent,
    logPrefix,
    showError,
    projectName: options.projectName,
  })
}

export function openMarkdownChipFromTarget(options: OpenMarkdownChipOptions): boolean {
  const { target, stopPropagation, openMarkdownColumn, showError } = options
  const mdChip = target.closest(CHAT_FILE_SELECTOR) as HTMLElement | null
  if (!mdChip) return false

  const chipUrl = (mdChip as HTMLElement).dataset.url || ''
  const chipSection = (mdChip as HTMLElement).dataset.section || undefined

  if (mdChip.classList.contains('src-chip')) {
    const chipPath = mdChip.dataset.path || ''
    stopPropagation()
    const openKey = chipOpenKey(chipUrl, chipPath, chipSection, chipMessageId(mdChip))
    // The click is consumed either way — a second click while the first is
    // still running is the same intent, not a second document.
    if (!beginChipOpen(mdChip, openKey)) return true
    const title = sourceChipFallbackTitle(chipPath, mdChip.textContent)
    // Provenance chips are a shared-file chip plus a section focus. The path
    // opens as the live versioned document; a chip with no path opens nothing
    // and the failure goes to the error surface.
    void Promise.resolve()
      .then(() => {
        if (!chipPath) throw new Error('the message gives no source file path')
        return openMarkdownColumn(title, mdChip, { path: chipPath, section: chipSection, url: chipUrl })
      })
      .catch(err => {
        log.error('chat-chip', 'source chip failed to open; opening no document', {
          title, path: chipPath, url: chipUrl, section: chipSection,
          error: err instanceof Error ? err.message : String(err),
        })
        showError?.(chatFileOpenError(title, err))
      })
      .finally(() => endChipOpen(mdChip, openKey))
    return true
  }

  const chipPath = mdChip.dataset.path || markdownChipSource(mdChip)?.path || ''
  const upload = uploadedMarkdownName(chipUrl)
  if (!upload && (!chipPath || !/\.(?:md|markdown)(?:$|[?#])/i.test(chipUrl || chipPath))) return false
  // With no open project there is nowhere to file a Lean upload; it opens as
  // its read-only Lean page card (chatFileCard) instead.
  if (upload && /\.lean$/i.test(upload) && !openProjectName()) return false

  stopPropagation()
  const openKey = chipOpenKey(chipUrl, chipPath, undefined, chipMessageId(mdChip))
  if (!beginChipOpen(mdChip, openKey)) return true
  const title = chipFileTitle(chipPath || upload) || 'file'
  // Same rule as above: a failed resolve produces no document at all. A chip
  // whose path is not a live document of the open project cannot resolve from
  // the server, and fabricating a "Failed to load" document out of that made a
  // delivery failure look like a broken file.
  void Promise.resolve()
    .then(() => openMarkdownColumn(title, mdChip, { path: chipPath, url: chipUrl }))
    .catch(err => {
      log.error('chat-chip', 'file chip failed to open; opening no document', {
        title, path: chipPath, url: chipUrl,
        error: err instanceof Error ? err.message : String(err),
      })
      showError?.(chatFileOpenError(title, err))
    })
    .finally(() => endChipOpen(mdChip, openKey))
  return true
}
