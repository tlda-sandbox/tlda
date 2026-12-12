import type { ReactNode, RefObject } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import type { DeckSlideRect } from '../loaders/deckLayout'
import type { ProjectContextValue } from '../PanelContext'

/**
 * What a page view asks of the front end around it.
 *
 * A page view (HtmlPageView, SvgPageView) draws a served page and reads it: load and
 * height, wheel and pinch, links, eyes, the Paper ⇄ Lean column. Where a
 * followed link goes, what a preview opens in, who may write the page's
 * measured size, and what the page is annotated or edited with are the front
 * end's answers, and they differ: the app answers with its canvas, docview and
 * annotation viewer; the classroom and the published reader answer with their
 * own. A front end is one host, handed to each view by that front end's own
 * shape util: a `PageReaderHost` for HTML pages, an `SvgReaderHost` for
 * typeset ones, or a `ReaderHost` that is both. Each mounted copy of a page
 * gets one `PageHost` (or `SvgPageHost`) from it.
 *
 * Every member is lifted from one call site in the app's page view; none
 * describes behaviour the app does not already have.
 */
/** What the HTML page view needs of a front end. */
export interface PageReaderHost {
  /**
   * A React hook, called unconditionally by each mounted copy of a page: the
   * services for that copy. The front end keeps whatever it needs per copy
   * (subscriptions, timers, its own contexts) behind it.
   */
  usePage(page: ReaderPage): PageHost
  /** A React hook: true while the canvas is being replayed for an export. */
  useExporting(): boolean
  /** False where pages are not drawn at all (the app: a linearize capture walks its own clone). */
  drawsPages(): boolean
  /** A page drawn as a map placeholder was pressed. */
  openFromMap(shape: ReaderPageShape, document: ProjectContextValue): void
  /** What stands beside a page in canvas space: the app's deck walkthrough and mid-zoom cells. */
  pageCompanions(shape: ReaderPageShape, level: 'full' | 'mid'): ReactNode
}

/** What the typeset (SVG) page view needs of a front end. */
export interface SvgReaderHost {
  /**
   * A React hook, called unconditionally by each mounted copy of a typeset
   * (SVG) page. `near` is whether the page is close enough to the reader to
   * be drawn; a front end that fetches the page does so while it is.
   * `content` is the element the page's SVG is drawn into.
   */
  useSvgPage(page: ReaderSvgPage, near: boolean, content: RefObject<HTMLDivElement | null>): SvgPageHost
}

/** A front end that draws both kinds of page. */
export type ReaderHost = PageReaderHost & SvgReaderHost

/** A page's shape record, as far as a page view reads it. */
export type ReaderPageShape = {
  id: TLShapeId
  x: number
  y: number
  props: { w: number; h: number; url?: string; source?: string }
  meta?: Record<string, unknown>
}

/** One mounted copy of a page, as its host sees it. */
export interface ReaderPage {
  editor: Editor
  shapeId: TLShapeId
  /** This copy's frame; null until one commits. */
  frame(): HTMLIFrameElement | null
}

/** A link followed inside a page: the bridge's `tlda-navigate`, as sent. */
export type ReaderLinkMessage = Record<string, unknown>

/** A rectangle in top-window screen pixels. */
export type ReaderScreenRect = { left: number; top: number; right: number; bottom: number; width: number; height: number }

/** A passage of a page a document reference names, in canvas coordinates. */
export interface ReaderDocLink {
  bounds: { x: number; y: number; w: number; h: number }
  /** The page the passage is on: its top and height on the canvas. */
  page: { y: number; h: number }
  /** What to call the passage. */
  label: string
  /** The reference's own label, when it has one. */
  refLabel: string
  refKey: string
  lineKey: string
  /** Where the reference sits on screen; undefined when the frame cannot say. */
  chipRect: ReaderScreenRect | undefined
}

export interface ReaderLeanName {
  target: string
  label: string
  /** The name's element, in the page's frame or in an opened preview of it. */
  link: HTMLElement
  /** The frame of the copy the name was read in. */
  frame: HTMLIFrameElement
}

export interface PageHost {
  // ── Where a reader's click goes ─────────────────────────────────────────
  /** A link was followed. `again` re-enters with a revised message once its document is open or its owner known. */
  followLink(message: ReaderLinkMessage, again: (message: ReaderLinkMessage) => void): void
  /** The page's previous / next footer link. */
  followRelative(direction: 'next' | 'prev'): void
  /** The page asked for one of its elements to be shown: its offset in a document `docWidth` wide. */
  showElement(at: { offsetTop: number; docWidth: number }): void

  // ── Previews ────────────────────────────────────────────────────────────
  /**
   * Preview where a page link leads, at the link. `pageUrl` is the URL this
   * copy is showing; `wanted` turns false when the reader has moved on.
   */
  previewLink(link: { targetPath: string | null; anchor: string | null; pageUrl: string | null }, chipRect: ReaderScreenRect, wanted: () => boolean): Promise<void>
  /** Preview the passage a document reference names. */
  previewDocLink(link: ReaderDocLink): void
  /** The reference was clicked: open its passage to read, and preview it. */
  openDocLink(link: ReaderDocLink): void
  dismissPreview(): void
  /** Whether the pointer is over an open preview: at a point, or wherever it is. */
  previewHovered(at?: { x: number; y: number }): boolean

  // ── Paper ⇄ Lean ────────────────────────────────────────────────────────
  /** A Lean name was clicked: open its declaration to read. */
  openLeanName(name: ReaderLeanName): Promise<void>
  /** A Lean name's eye was opened: preview its declaration, kept open if the eye was `clicked`. */
  previewLeanName(name: ReaderLeanName, clicked: boolean): Promise<void>
  /** A Lean name is under the pointer; returns how to withdraw the hint. */
  hintLeanName(target: string, label: string): (() => void) | undefined
  /** An author's "printed at p. N": bring the declaration level with that place. */
  alignLeanWithPrinted(link: HTMLElement): void
  /** A Lean name could not be followed: say so where this front end says such things. */
  reportLeanError(message: string): void

  // ── What the page is ────────────────────────────────────────────────────
  /** The URL this front end is showing for the page's stored one: a held or pending build. */
  shownUrl(storedUrl: string | undefined): string | undefined
  /** The frame's URL with this reader's credential. */
  authorizeUrl(url: string): string
  /** True when this front end opened on another page of the document and draws only that one. */
  hidesPage(shape: ReaderPageShape): boolean
  /** True while the canvas is being replayed for an export. */
  exporting: boolean

  // ── The page's measured size ────────────────────────────────────────────
  /**
   * The page measured itself at `size`: a deck's strip, one slide, or a page
   * of prose. The host decides who may write that (the shared record, this
   * reader's own view, or nobody until permission is known) and what the
   * camera may then reach.
   */
  setMeasuredSize(size: { w: number; h: number }, kind: 'deck' | 'slide' | 'page'): void

  // ── Writing ─────────────────────────────────────────────────────────────
  /** The page's figures, as its bridge reported them. */
  figuresReported(report: { figuresKey?: unknown; figures?: unknown }): void
  mermaidReported(diagrams: unknown[]): void
  textSelected(selection: unknown): void
  /** A frame of this copy loaded: attach whatever the front end keeps in step with it. */
  attachFrame(frame: HTMLIFrameElement): () => void
  /** The frame's document is readable: attach what a click on its text does. */
  attachDocument(doc: Document, shape: ReaderPageShape): () => void

  // ── Chrome on the page ──────────────────────────────────────────────────
  /** Above the page's content: status and document controls. `frameUrl` is the URL being drawn. */
  pageHeader(shape: ReaderPageShape, frameUrl: string): ReactNode
  /** Over a deck's slide frames. */
  deckOverlay(shape: ReaderPageShape, rects: DeckSlideRect[]): ReactNode
}

/** One mounted copy of a typeset (SVG) page, as its host sees it. */
export interface ReaderSvgPage {
  editor: Editor
  shapeId: TLShapeId
  /** The page's place in its document, from 0. */
  pageIndex: number
  w: number
  h: number
  /** Set on a page drawn from an earlier build, for comparison. */
  compareRef?: string
  compareHash7?: string
}

/** A horizontal band of a typeset page, in the page's own coordinates. */
export type ReaderTintRegion = { y: number; height: number; tint?: string }

export interface SvgPageHost {
  readCrefNames(project: string, target: string): Promise<Record<string, string>>
  openCitation(target: string, label: string, point: { x: number; y: number }, button: HTMLElement): void
  /** The page's SVG, once the front end has it. */
  text: string | undefined
  /** Bands of the page to tint (the app: what the last rebuild changed). */
  tints: ReaderTintRegion[]
  /** A click inside the page: follow the link it landed on, if it landed on one. */
  followClick(event: MouseEvent): void
  /** Layers over the page's content (the app: source line numbers). */
  overlay: ReactNode
}
