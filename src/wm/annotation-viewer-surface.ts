import type { PaperLink } from '../leanReading'
import type { SourceJump } from '../sourceEditorJump'
import {
	clampChipAnchoredPlacement,
	dismissManagedSurface,
	requireManagedSurfaceOwner,
	requestManagedSurface,
	surfaceSlug,
	type ManagedSurfaceClientRect,
	type ManagedSurfaceOwner,
	type ManagedSurfaceRect,
	type ManagedSurfaceRequest,
} from './managed-surfaces.ts'
import type { TldaManagedSurfaceKind } from './tlda-managed-surface-kinds.ts'

export const ANNOTATION_VIEWER_SURFACE_PREFIX = 'annotation-viewer'
export const ANNOTATION_VIEWER_LAYER_PREFIX = 'annotation-viewer-panel'
export type AnnotationViewerSurfaceKind = Extract<TldaManagedSurfaceKind, typeof ANNOTATION_VIEWER_SURFACE_PREFIX>

/**
 * A place shown from its own page in a frame rather than from the canvas: a
 * slide of a deck that is not on this canvas, another project's, or a past
 * build's (`mode: 'slide'`), or a section of a page that is not a deck
 * (`mode: 'section'`). `path` is the same-origin page route, `place` the slide,
 * heading or line its link names, `href` the original link, resolved into the
 * current workspace by Go. `at` is a slide's address in the page as served, or
 * null with `problem` saying why the place was not found there.
 */
export interface AnnotationViewerSlideFrame {
	srcDoc?: string
	reading?: { link: PaperLink; paperOffsetY: number }
	/** A shared Markdown preview opens through the chip's live-file path. */
	markdownSource?: {
		path: string
		url?: string
		projectName?: string
		sourceProject?: string
		sourceShapeId?: string
		eventId?: string | number | null
	}
	/** Read-only rendered note HTML (e.g. a standalone .qmd note) with no /parts filing target. */
	renderedNote?: boolean
	mode: 'slide' | 'section'
	path: string
	href: string
	at: { indexh: number; indexv: number } | null
	library?: boolean
	problem?: string
	place: { kind: 'slide'; slideId: string; frame?: number } | { kind: 'line'; line: number; endLine?: number; file?: string }
}

/** A source file in the editor. Go puts that editor on the canvas. */
export interface AnnotationViewerSourceFrame {
	mode: 'source'
	/** The same outline as a page of its own, for a page with no canvas to put an editor on. */
	href: string
	project: string
	target: SourceJump
}

/** Go carries the distance from the cited passage in page widths. */
export type AnnotationViewerFrame = AnnotationViewerSlideFrame | AnnotationViewerSourceFrame | {
	mode: 'paper'
	href: string
	offset?: number | null
}

export interface AnnotationViewerSurfaceInput {
	surfaceKey: string
	bounds: ManagedSurfaceRect
	shapeIds?: string[]
	label?: string
	leanNotation?: string
	/** The bounds are a Lean declaration's: the viewer reads that declaration and no further. */
	leanDeclaration?: boolean
	/** Opened from a name inside the viewer already showing: a hop its Back steps back over. */
	hop?: boolean
	color?: string
	chipRect: ManagedSurfaceClientRect
	useFullBounds?: boolean
	pinned?: boolean
	bulletIdx?: number
	deckPlace?: AnnotationViewerDeckPlace
	owner?: Partial<ManagedSurfaceOwner>
	source?: string | null
	viewport?: { w: number; h: number }
	size?: { w: number; h: number }
	centerOnAnchor?: boolean
	frame?: AnnotationViewerFrame
}

/** A deck slide the viewer shows, and the fragment step its Go takes the deck to. */
export interface AnnotationViewerDeckPlace {
	shapeId: string
	indexh: number
	indexv: number
	step: number | null
}

export interface AnnotationViewerSurfacePayload {
	bounds: ManagedSurfaceRect
	shapeIds: string[]
	label?: string
	leanNotation?: string
	leanDeclaration?: boolean
	hop?: boolean
	color?: string
	chipRect: ManagedSurfaceClientRect
	useFullBounds: boolean
	pinned: boolean
	bulletIdx?: number
	deckPlace?: AnnotationViewerDeckPlace
	frame?: AnnotationViewerFrame
}

export function createAnnotationViewerSurfaceRequest({
	surfaceKey,
	bounds,
	shapeIds = [],
	label,
	leanNotation,
	leanDeclaration = false,
	hop = false,
	color,
	chipRect,
	useFullBounds = false,
	pinned = false,
	bulletIdx,
	deckPlace,
	owner,
	source = null,
	viewport = { w: 1200, h: 800 },
	size = { w: 650, h: 450 },
	centerOnAnchor = false,
	frame,
}: AnnotationViewerSurfaceInput): ManagedSurfaceRequest<AnnotationViewerSurfacePayload, AnnotationViewerSurfaceKind, ManagedSurfaceOwner, 'session'> {
	const slug = surfaceSlug(surfaceKey)
	const resolvedOwner = requireManagedSurfaceOwner(owner, 'managed annotation viewer surface')
	const margin = 8
	const resolvedSize = {
		w: Math.min(size.w, Math.max(1, viewport.w - margin * 2)),
		h: Math.min(size.h, Math.max(1, viewport.h - margin * 2)),
	}
	const placement = clampChipAnchoredPlacement({
		chipRect,
		surfaceWidth: resolvedSize.w,
		surfaceHeight: resolvedSize.h,
		viewportWidth: viewport.w,
		viewportHeight: viewport.h,
		margin,
	})
	const centeredLeft = Math.max(placement.margin, Math.min(
		Math.round(centerOnAnchor
			? (viewport.w - resolvedSize.w) / 2
			: placement.left),
		viewport.w - resolvedSize.w - placement.margin,
	))
	const centeredTop = Math.max(placement.margin, Math.min(
		Math.round(centerOnAnchor
			? (viewport.h - resolvedSize.h) / 2
			: placement.top),
		viewport.h - resolvedSize.h - placement.margin,
	))
	return {
		kind: 'annotation-viewer',
		surfaceId: `${ANNOTATION_VIEWER_SURFACE_PREFIX}:${slug}`,
		layerId: `${ANNOTATION_VIEWER_LAYER_PREFIX}:${slug}`,
		owner: resolvedOwner,
		extent: { x: centeredLeft, y: centeredTop, w: resolvedSize.w, h: resolvedSize.h },
		placement: {
			mode: centerOnAnchor ? 'viewport-centered' : 'chip-anchored',
			anchor: chipRect,
			left: centeredLeft,
			top: centeredTop,
			margin: placement.margin,
		},
		cameraPolicy: { x: 'pin', y: 'pin', zoom: 'lock' },
		hitPolicy: pinned ? 'chrome-catches-content-pans' : 'preview-readonly',
		cleanup: {
			onClose: 'hide-surface',
			onReplace: 'replace-existing-surface',
			onOwnerChange: 'remove-surface',
		},
		replacementGroup: ANNOTATION_VIEWER_SURFACE_PREFIX,
		persistence: { pinned, scope: 'session' },
		source,
		payload: {
			bounds: { ...bounds },
			shapeIds,
			label,
			...(leanNotation ? { leanNotation } : {}),
			...(leanDeclaration ? { leanDeclaration } : {}),
			...(hop ? { hop } : {}),
			color,
			chipRect,
			useFullBounds,
			pinned,
			bulletIdx,
			...(deckPlace ? { deckPlace: { ...deckPlace } } : {}),
			...(frame ? { frame } : {}),
		},
	}
}

export function dispatchAnnotationViewerSurfaceRequest(input: AnnotationViewerSurfaceInput) {
	const request = createAnnotationViewerSurfaceRequest({
		...input,
		viewport: input.viewport ?? (
			typeof window !== 'undefined'
				? { w: window.innerWidth, h: window.innerHeight }
				: { w: 1200, h: 800 }
		),
	})
	return requestManagedSurface(window, request)
}

export function dispatchAnnotationViewerDismiss() {
	dismissManagedSurface(window, 'annotation-viewer')
}

/** Sent on window by the annotation viewer when the viewer it shows closes or gives way to another; detail `{ surfaceId }`. */
export const ANNOTATION_VIEWER_CLOSED_EVENT = 'annotation-viewer-closed'

export function dispatchManagedAnnotationViewerRequest(
	input: AnnotationViewerSurfaceInput,
	target: EventTarget = window,
) {
	const request = createAnnotationViewerSurfaceRequest(input)
	return requestManagedSurface(target, request)
}

export function dispatchManagedAnnotationViewerHide(target: Window = window) {
	dismissManagedSurface(target, 'annotation-viewer')
}
