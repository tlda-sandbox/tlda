import type { ReactNode } from 'react'
import type { Editor, TLShapeId } from 'tldraw'
import type { DeckSlideRect } from '../loaders/deckLayout'

/**
 * What a page view asks of the front end around it.
 *
 * A page view (HtmlPageShape today) draws a served page and reads it: load and
 * height, wheel and pinch, links, eyes, the Paper ⇄ Lean column. Where a
 * followed link goes, what a preview opens in, who may write the page's
 * measured size, and what the page is annotated or edited with are the front
 * end's answers, and they differ: the app answers with its canvas, docview and
 * annotation viewer; the classroom and the published reader answer with their
 * own. A front end is one `ReaderHost`. Each mounted copy of a page gets one
 * `PageHost` from it, which holds whatever that front end keeps per copy.
 *
 * Every member is lifted from one call site in the app's page view; none
 * describes behaviour the app does not already have.
 */
export interface ReaderHost {
  /**
   * The services for one mounted copy of a page. Making one has no effect on
   * anything; `connect` is where it starts listening.
   */
  mountPage(page: ReaderPage): PageHost
  /** False where pages are not drawn at all (the app: a linearize capture walks its own clone). */
  drawsPages(): boolean
  /** A page drawn as a map placeholder was pressed. */
  openFromMap(page: ReaderMapPage): void
  /** What stands beside the page in canvas space: the app's deck walkthrough and mid-zoom cells. */
  pageCompanions(shape: ReaderPageShape, level: 'full' | 'mid'): ReactNode
}

/** A page's shape record, as far as a page view reads it. */
export type ReaderPageShape = {
  id: TLShapeId
  x: number
  y: number
  props: { w: number; h: number; url?: string; source?: string }
  meta?: Record<string, unknown>
}

export interface ReaderMapPage {
  shape: ReaderPageShape
  projectName: string
  format: string
  pageIndex: number
  presentationLocation?: string
  /** How many earlier pages share this page's document. */
  indexInDocument: number
}

/** One mounted copy of a page, as its host sees it. */
export interface ReaderPage {
  editor: Editor
  shapeId: TLShapeId
  /** The clip viewport this copy is drawn in (doc view, annotation viewer, card); null on the canvas. */
  viewportId: string | null
  /** This copy's frame; null until one commits. */
  frame(): HTMLIFrameElement | null
  /** The project this page belongs to, when the front end knows one. */
  projectName: string | null
  /** Say something went wrong, on the page. */
  toast(message: string): void
}

/** A link followed inside a page: the bridge's `tlda-navigate`, as sent. */
export type ReaderLinkMessage = Record<string, unknown> & {
  shapeId?: string
  targetFile?: string | null
  targetPath?: string | null
  targetTitle?: string
  anchor?: string | null
}

/** A rectangle in top-window screen pixels. */
export type ReaderScreenRect = { left: number; top: number; right: number; bottom: number; width: number; height: number }

/** A passage of a page in canvas coordinates, with the reference that names it. */
export interface ReaderDocLink {
  bounds: { x: number; y: number; w: number; h: number }
  page: { y: number; h: number }
  label: string
  refLabel: string
  refKey: string
  lineKey: string
  chipRect: ReaderScreenRect | undefined
}

export interface ReaderLeanName {
  target: string
  label: string
  /** The name's element, in the page's frame or in an opened viewer. */
  link: HTMLElement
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
  /** Preview where a page link leads, at the link. `wanted` turns false when the reader has moved on. */
  previewLink(link: { targetPath: string | null; anchor: string | null }, chipRect: ReaderScreenRect, wanted: () => boolean): Promise<void>
  /** Preview the passage a document reference names. */
  previewDocLink(link: ReaderDocLink): void
  /** The reference was clicked: open its passage to read, and preview it. */
  openDocLink(link: ReaderDocLink): void
  dismissPreview(): void
  /** Whether the pointer is over an open preview: at a point, or wherever it is. */
  previewHovered(at?: { x: number; y: number }): boolean

  // ── Paper ⇄ Lean ────────────────────────────────────────────────────────
  /** A Lean name was clicked, or its eye opened (`clicked` false when the reader only rested on the eye). */
  openLeanName(name: ReaderLeanName, clicked: boolean): Promise<void>
  /** A Lean name is under the pointer; returns how to withdraw the hint. */
  hintLeanName(target: string, label: string): (() => void) | undefined
  /** An author's "printed at p. N": bring the declaration level with that place. */
  alignLeanWithPrinted(link: HTMLElement): void
  /** Whether a Lean name's frame is inside an open preview. */
  insidePreview(frame: HTMLIFrameElement): boolean

  // ── What the page is ────────────────────────────────────────────────────
  /** The URL to draw for the page's stored one: a held or pending build, re-rooted and authorized. */
  frameUrl(storedUrl: string): string
  /** The stored URL as currently shown, before re-rooting: what a Retry re-requests. */
  shownUrl(storedUrl: string): string
  /** True when this front end has opened on another page of the document and draws only that one. */
  hidesPage(shape: ReaderPageShape): boolean
  /** True while the canvas is being replayed for an export. */
  exporting: boolean

  // ── The page's measured size ────────────────────────────────────────────
  /**
   * The page measured itself at `size`. The host decides who may write that:
   * the shared record, this reader's own view, or nobody yet. `recheck` writes
   * the shared record only if it still differs when the write is allowed;
   * `settled` runs once the size is in the store, by whichever route.
   */
  setMeasuredSize(size: { w: number; h: number }, options: { kind: 'deck' | 'page'; recheck: boolean; settled?: () => void }): void
  /** The page's size changed: what the camera may reach. */
  constrainCamera(size: { w: number; h: number }, slide: boolean): void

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
  /** Above the page's content: status and document controls. */
  pageHeader(shape: ReaderPageShape, frameUrl: string): ReactNode
  /** Over a deck's slide frames. */
  deckOverlay(shape: ReaderPageShape, rects: DeckSlideRect[]): ReactNode

  /**
   * Start whatever this copy listens to (permission changes, reader input,
   * navigation history) and return how to stop. Called from an effect, so it
   * can run, stop and run again on one PageHost.
   */
  connect(): () => void
}
