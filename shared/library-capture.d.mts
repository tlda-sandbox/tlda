export interface LibraryCaptureBounds {
  x: number
  y: number
  w: number
  h: number
}

export interface LibraryCaptureOrigin {
  itemId?: string | null
  version?: number
  libraryFile?: string
  title?: string
  project?: string
}

export interface LibraryCaptureEnvelope {
  schemaVersion: number
  editable: boolean
  captureKind: string
  bounds: LibraryCaptureBounds
  shapes: Array<Record<string, unknown>>
  assets: Array<Record<string, unknown>>
  provenance?: Record<string, unknown>
}

export interface LibraryCaptureItem {
  itemId: string
  title: string
  version: number
  parentId: string | null
  captureKind: string
  editable: boolean
  hasNativeOverlay?: boolean
  assetPath: string
  envelopePath: string | null
  libraryFile: string
  sourceProject?: string | null
  sourceRevision?: string | null
  sourceFile?: string | null
  page?: number | null
  bounds?: LibraryCaptureBounds | null
  nativeShapeCount?: number
  fidelityNote?: string | null
  capturedAt?: string
  /** Background handwriting reading kept beside the item; absent until read. */
  transcription?: string
  transcriptionVerified?: boolean
  libraryLink: string
  assetUrl: string
  relativeAssetPath: string
  markdownReference: string
  linkReference: string
  chatReference: string
}

export function computeRelativeAssetPath(fromFile: string, assetPath: string): string
export function buildLibraryCaptureLink(args: { project: string; file: string; itemId: string }): string
export function parseLibraryCaptureSections(markdownText: string): Array<Record<string, unknown>>
export function sanitizeSvgMarkup(svgText: string, options?: { maxBytes?: number }): { ok: true; value: string } | { ok: false; error: string }
export function validateSafeSvgMarkup(svgText: string, options?: { maxBytes?: number }): { ok: true; value: string } | { ok: false; error: string }
export function prepareEnvelopeShapesForReopen(
  envelope: LibraryCaptureEnvelope | null | undefined,
  options?: {
    origin?: LibraryCaptureOrigin
    insertAt?: { x: number; y: number }
    pageId?: string
    createShapeId?: (index: number) => string
    createAssetId?: (index: number) => string
  },
): { ok: true; shapes: Array<Record<string, unknown>>; assets: Array<Record<string, unknown>>; shapeIds: string[] } | { ok: false; error: string }
export function captureTldrawToSvg(args: { records: readonly never[]; shapeIds?: readonly never[] | null }): { ok: true; svg: string } | { ok: false; error: string }
