// Isomorphic crop geometry, provenance validation, and lossless SVG cropping
// shared between the Classroom draft server routes and the browser crop modal.
import {
  clipSvgMarkup,
  validateSafeSvgMarkup as validateSharedSafeSvgMarkup,
} from '../../../../shared/svg-markup.mjs'

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/
const ALLOWED_META_KEYS = new Set([
  'parentId',
  'page',
  'rect',
  'rotate',
  'version',
  'captureKind',
  'editable',
  'sourceLabel',
])
const ALLOWED_CAPTURE_KINDS = new Set(['crop', 'region', 'plot', 'pdf-region', 'photo-region', 'native'])
const ALLOWED_RECT_KEYS = new Set(['x', 'y', 'w', 'h'])
const ALLOWED_ROTATIONS = new Set([0, 90, 180, 270])
const EPSILON = 1e-4

export const DEFAULT_CROP_MAX_EDGE = 2400
export const MIN_CROP_FRACTION = 0.02

function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

export function normalizeRotation(rotate) {
  if (rotate === undefined || rotate === null || rotate === 0) return 0
  if (typeof rotate !== 'number' || !Number.isFinite(rotate)) return null
  const normalized = ((Math.round(rotate) % 360) + 360) % 360
  return ALLOWED_ROTATIONS.has(normalized) ? normalized : null
}

/**
 * Clamp a normalized crop rectangle `{ x, y, w, h }` into `[0, 1] x [0, 1]`
 * with at least `minSize` width and height.
 */
export function clampCropRect(rect, minSize = MIN_CROP_FRACTION) {
  const min = Math.max(0.001, Math.min(0.5, Number(minSize) || MIN_CROP_FRACTION))
  const rawX = Number(rect?.x)
  const rawY = Number(rect?.y)
  const rawW = Number(rect?.w)
  const rawH = Number(rect?.h)
  let x = Number.isFinite(rawX) ? Math.min(Math.max(rawX, 0), 1 - min) : 0
  let y = Number.isFinite(rawY) ? Math.min(Math.max(rawY, 0), 1 - min) : 0
  let w = Number.isFinite(rawW) ? Math.max(rawW, min) : 1
  let h = Number.isFinite(rawH) ? Math.max(rawH, min) : 1
  if (x + w > 1) {
    if (w >= 1) {
      x = 0
      w = 1
    } else {
      x = Math.max(0, 1 - w)
      w = Math.min(w, 1 - x)
    }
  }
  if (y + h > 1) {
    if (h >= 1) {
      y = 0
      h = 1
    } else {
      y = Math.max(0, 1 - h)
      h = Math.min(h, 1 - y)
    }
  }
  return { x: round6(x), y: round6(y), w: round6(w), h: round6(h) }
}

/** Rotate a normalized crop rectangle 90 degrees clockwise along with its image. */
export function rotateCropRectCW(rect) {
  const r = clampCropRect(rect)
  return clampCropRect({
    x: 1 - r.y - r.h,
    y: r.x,
    w: r.h,
    h: r.w,
  })
}

/** Rotate a normalized crop rectangle 90 degrees counter-clockwise along with its image. */
export function rotateCropRectCCW(rect) {
  const r = clampCropRect(rect)
  return clampCropRect({
    x: r.y,
    y: 1 - r.x - r.w,
    w: r.h,
    h: r.w,
  })
}

/**
 * Validate and normalize `meta` stored for library crop provenance.
 * Returns `{ ok: true, value }` or `{ ok: false, error }`.
 */
export function validateCropMeta(meta) {
  if (meta === undefined || meta === null) return { ok: true, value: null }
  if (typeof meta !== 'object' || Array.isArray(meta)) {
    return { ok: false, error: 'Library item metadata must be an object.' }
  }
  const keys = Object.keys(meta)
  if (keys.length === 0) return { ok: true, value: null }
  // A drawing from the canvas: which strokes it is of, so that saving them again
  // changes the same picture.
  if (meta.ink !== undefined) {
    const { number, shapes } = meta.ink || {}
    if (keys.length > 1 || !Number.isInteger(number) || number < 1 || number > 9999
      || !Array.isArray(shapes) || !shapes.length || shapes.length > 5000 || !shapes.every(id => typeof id === 'string' && /^shape:[\w-]{1,80}$/.test(id))) {
      return { ok: false, error: 'A drawing needs its number and its strokes.' }
    }
    return { ok: true, value: { ink: { number, shapes } } }
  }
  for (const key of keys) {
    if (!ALLOWED_META_KEYS.has(key)) {
      return { ok: false, error: `Unsupported metadata field "${key}".` }
    }
  }
  if (typeof meta.parentId !== 'string' || !SAFE_ID_RE.test(meta.parentId)) {
    return { ok: false, error: 'Crop metadata requires a valid parentId.' }
  }
  let page
  if (meta.page !== undefined && meta.page !== null) {
    if (typeof meta.page !== 'number' || !Number.isInteger(meta.page) || meta.page < 1 || meta.page > 10_000) {
      return { ok: false, error: 'Crop metadata page must be a positive integer.' }
    }
    page = meta.page
  }
  if (!meta.rect || typeof meta.rect !== 'object' || Array.isArray(meta.rect)) {
    return { ok: false, error: 'Crop metadata requires a rect object { x, y, w, h }.' }
  }
  for (const key of Object.keys(meta.rect)) {
    if (!ALLOWED_RECT_KEYS.has(key)) {
      return { ok: false, error: `Unsupported crop rect field "${key}".` }
    }
  }
  const { x, y, w, h } = meta.rect
  if (![x, y, w, h].every(value => typeof value === 'number' && Number.isFinite(value))) {
    return { ok: false, error: 'Crop rect coordinates must be finite numbers.' }
  }
  if (x < -EPSILON || y < -EPSILON || w <= 0 || h <= 0 || x + w > 1 + EPSILON || y + h > 1 + EPSILON) {
    return { ok: false, error: 'Crop rect coordinates must stay within [0, 1].' }
  }
  const clampedRect = clampCropRect({
    x: Math.max(0, x),
    y: Math.max(0, y),
    w: Math.min(1, w),
    h: Math.min(1, h),
  }, 0.001)
  let rotate = 0
  if (meta.rotate !== undefined && meta.rotate !== null) {
    if (typeof meta.rotate !== 'number' || !ALLOWED_ROTATIONS.has(meta.rotate)) {
      return { ok: false, error: 'Crop rotate must be 0, 90, 180, or 270 degrees.' }
    }
    rotate = meta.rotate
  }
  const normalized = {
    parentId: meta.parentId,
    ...(page !== undefined ? { page } : {}),
    rect: clampedRect,
    ...(rotate ? { rotate } : {}),
  }
  if (meta.version !== undefined && meta.version !== null) {
    if (typeof meta.version !== 'number' || !Number.isInteger(meta.version) || meta.version < 1 || meta.version > 9999) {
      return { ok: false, error: 'Crop metadata version must be a positive integer.' }
    }
    normalized.version = meta.version
  }
  if (meta.captureKind !== undefined && meta.captureKind !== null) {
    if (typeof meta.captureKind !== 'string' || !ALLOWED_CAPTURE_KINDS.has(meta.captureKind)) {
      return { ok: false, error: 'Unsupported captureKind in library metadata.' }
    }
    normalized.captureKind = meta.captureKind
  }
  if (meta.editable !== undefined && meta.editable !== null) {
    if (typeof meta.editable !== 'boolean') {
      return { ok: false, error: 'Crop metadata editable flag must be a boolean.' }
    }
    normalized.editable = meta.editable
  }
  if (meta.sourceLabel !== undefined && meta.sourceLabel !== null) {
    if (typeof meta.sourceLabel !== 'string' || meta.sourceLabel.trim().length > 160) {
      return { ok: false, error: 'Crop metadata sourceLabel must be a short string.' }
    }
    const clean = meta.sourceLabel.trim()
    if (clean) normalized.sourceLabel = clean
  }
  return { ok: true, value: normalized }
}

/**
 * Compute pixel crop box in the rotated source space and the output canvas
 * dimensions capped at `maxEdge` on the long side.
 */
export function computeCropOutputGeometry({ sourceWidth, sourceHeight, rect, rotate = 0, maxEdge = DEFAULT_CROP_MAX_EDGE }) {
  const sw0 = Math.max(1, Math.round(Number(sourceWidth) || 0))
  const sh0 = Math.max(1, Math.round(Number(sourceHeight) || 0))
  const rot = normalizeRotation(rotate) ?? 0
  const swapped = rot === 90 || rot === 270
  const rotatedWidth = swapped ? sh0 : sw0
  const rotatedHeight = swapped ? sw0 : sh0
  const r = clampCropRect(rect, 0.001)

  const sx = Math.max(0, Math.min(rotatedWidth - 1, Math.floor(r.x * rotatedWidth)))
  const sy = Math.max(0, Math.min(rotatedHeight - 1, Math.floor(r.y * rotatedHeight)))
  const sw = Math.max(1, Math.min(rotatedWidth - sx, Math.round(r.w * rotatedWidth)))
  const sh = Math.max(1, Math.min(rotatedHeight - sy, Math.round(r.h * rotatedHeight)))

  const cap = Math.max(64, Math.round(Number(maxEdge) || DEFAULT_CROP_MAX_EDGE))
  const longest = Math.max(sw, sh)
  const scale = longest > cap ? cap / longest : 1
  const outWidth = Math.max(1, Math.round(sw * scale))
  const outHeight = Math.max(1, Math.round(sh * scale))

  return { rotatedWidth, rotatedHeight, sx, sy, sw, sh, outWidth, outHeight, rotate: rot }
}

/**
 * Choose output MIME type per product rules:
 * - Vector SVG stays lossless `image/svg+xml`
 * - Rendered PDF pages, plots, and PNGs save as lossless `image/png`
 * - Camera photos (JPEG/WebP/HEIC/etc.) save as `image/jpeg` (quality 0.90)
 */
export function chooseCropOutputMime({ sourceKind, sourceMime }) {
  const mime = String(sourceMime || '').toLowerCase()
  if (mime === 'image/svg+xml') return 'image/svg+xml'
  if (sourceKind === 'pdf' || sourceKind === 'plot' || mime === 'image/png') return 'image/png'
  return 'image/jpeg'
}

/**
 * Format the human-readable provenance label shown on cropped library items.
 */
export function formatCropProvenance(meta, parentName) {
  if (!meta?.parentId) return ''
  const label = parentName || 'original'
  const base = meta.page ? `Crop of ${label} p.${meta.page}` : `Crop of ${label}`
  return Number.isInteger(meta.version) && meta.version > 1 ? `${base} (v${meta.version})` : base
}

/**
 * Verify an uploaded or generated SVG payload is structurally an `<svg>`
 * document with no active script or event-handler markup.
 */
export function validateSafeSvgMarkup(svgText) {
  return validateSharedSafeSvgMarkup(svgText)
}

/**
 * Strictly clipped lossless vector crop (and optional 90-degree rotation) of an
 * SVG document. Delegates to `shared/svg-markup.mjs` so off-selection and
 * hidden elements are pruned and wrapped in a `<clipPath>` (zero leakage).
 *
 * @param {string} svgText
 * @param {{ rect: { x: number, y: number, w: number, h: number }, rotate?: number }} crop
 * @returns {string}
 */
export function cropSvgMarkup(svgText, { rect, rotate = 0 }) {
  const checked = validateSafeSvgMarkup(svgText)
  if (!checked.ok) throw new Error(checked.error)
  const r = clampCropRect(rect, 0.001)
  const rot = normalizeRotation(rotate) ?? 0
  const result = clipSvgMarkup(checked.value, { x: r.x, y: r.y, width: r.w, height: r.h }, rot, { preserveUnits: true })
  if (!result.ok) throw new Error(result.error)
  return result.svg
}
