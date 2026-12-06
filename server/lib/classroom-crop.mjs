// Isomorphic crop geometry, provenance validation, and lossless SVG cropping
// shared between the Classroom draft server routes and the browser crop modal.

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,80}$/
const ALLOWED_META_KEYS = new Set(['parentId', 'page', 'rect', 'rotate'])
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
 * Validate and normalize `meta` stored in `classroom_draft_library.meta_json`.
 * Returns `{ ok: true, value }` or `{ ok: false, error }`.
 */
export function validateCropMeta(meta) {
  if (meta === undefined || meta === null) return { ok: true, value: null }
  if (typeof meta !== 'object' || Array.isArray(meta)) {
    return { ok: false, error: 'Library item metadata must be an object.' }
  }
  const keys = Object.keys(meta)
  if (keys.length === 0) return { ok: true, value: null }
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
  return meta.page ? `Crop of ${label} p.${meta.page}` : `Crop of ${label}`
}

/**
 * Verify an uploaded or generated SVG payload is structurally an `<svg>`
 * document with no active script or event-handler markup.
 */
export function validateSafeSvgMarkup(svgText) {
  if (typeof svgText !== 'string' || !svgText.trim()) {
    return { ok: false, error: 'Empty SVG payload.' }
  }
  const trimmed = svgText.trim()
  if (!/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!DOCTYPE[\s\S]*?>\s*)?<svg\b/i.test(trimmed) || !/<\/svg>\s*$/i.test(trimmed)) {
    return { ok: false, error: 'Expected a complete SVG document.' }
  }
  if (/<script\b/i.test(trimmed) || /<foreignObject\b/i.test(trimmed) || /\bon[a-z]+\s*=/i.test(trimmed) || /javascript\s*:/i.test(trimmed)) {
    return { ok: false, error: 'SVG plots may not contain scripts or event handlers.' }
  }
  return { ok: true, value: trimmed }
}

function parseSvgLength(raw) {
  if (!raw) return null
  const match = String(raw).trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+))/)
  if (!match) return null
  const value = Number(match[1])
  return Number.isFinite(value) && value > 0 ? value : null
}

function parseSvgDimensions(openTag) {
  const vbMatch = openTag.match(/\bviewBox\s*=\s*(["'])([^"']+)\1/i)
  if (vbMatch) {
    const parts = vbMatch[2].trim().split(/[\s,]+/).map(Number)
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      return { vx: parts[0], vy: parts[1], vw: parts[2], vh: parts[3] }
    }
  }
  const wMatch = openTag.match(/\bwidth\s*=\s*(["'])([^"']+)\1/i)
  const hMatch = openTag.match(/\bheight\s*=\s*(["'])([^"']+)\1/i)
  const vw = parseSvgLength(wMatch?.[2])
  const vh = parseSvgLength(hMatch?.[2])
  if (vw && vh) return { vx: 0, vy: 0, vw, vh }
  return null
}

function setSvgAttr(openTag, name, value) {
  const re = new RegExp(`\\s${name}\\s*=\\s*(?:"[^"]*"|'[^']*')`, 'i')
  if (re.test(openTag)) return openTag.replace(re, ` ${name}="${value}"`)
  return openTag.replace(/>$/, ` ${name}="${value}">`)
}

function fmtSvgNum(value) {
  return Number(value.toFixed(3)).toString()
}

/**
 * Lossless vector crop (and optional 90-degree rotation) of an SVG document
 * using `viewBox` coordinates.
 */
export function cropSvgMarkup(svgText, { rect, rotate = 0 }) {
  const checked = validateSafeSvgMarkup(svgText)
  if (!checked.ok) throw new Error(checked.error)
  const text = checked.value
  const openMatch = text.match(/<svg\b[^>]*>/i)
  const closeIndex = text.lastIndexOf('</svg>')
  if (!openMatch || closeIndex < 0) throw new Error('Expected a valid <svg> root element.')
  const openTag = openMatch[0]
  const openStart = openMatch.index
  const openEnd = openStart + openTag.length
  const dims = parseSvgDimensions(openTag)
  if (!dims) throw new Error('SVG is missing viewBox or numeric width/height attributes.')

  const r = clampCropRect(rect, 0.001)
  const rot = normalizeRotation(rotate) ?? 0
  const prefix = text.slice(0, openStart)
  const inner = text.slice(openEnd, closeIndex)
  const suffix = text.slice(closeIndex)

  if (rot === 0) {
    const newVx = dims.vx + r.x * dims.vw
    const newVy = dims.vy + r.y * dims.vh
    const newVw = r.w * dims.vw
    const newVh = r.h * dims.vh
    let nextOpen = setSvgAttr(openTag, 'viewBox', `${fmtSvgNum(newVx)} ${fmtSvgNum(newVy)} ${fmtSvgNum(newVw)} ${fmtSvgNum(newVh)}`)
    nextOpen = setSvgAttr(nextOpen, 'width', `${fmtSvgNum(newVw)}pt`)
    nextOpen = setSvgAttr(nextOpen, 'height', `${fmtSvgNum(newVh)}pt`)
    return `${prefix}${nextOpen}${inner}${suffix}`
  }

  const swapped = rot === 90 || rot === 270
  const rotW = swapped ? dims.vh : dims.vw
  const rotH = swapped ? dims.vw : dims.vh
  const newVx = r.x * rotW
  const newVy = r.y * rotH
  const newVw = r.w * rotW
  const newVh = r.h * rotH

  let transform
  if (rot === 90) {
    transform = `translate(${fmtSvgNum(dims.vh)} 0) rotate(90) translate(${fmtSvgNum(-dims.vx)} ${fmtSvgNum(-dims.vy)})`
  } else if (rot === 180) {
    transform = `translate(${fmtSvgNum(dims.vw)} ${fmtSvgNum(dims.vh)}) rotate(180) translate(${fmtSvgNum(-dims.vx)} ${fmtSvgNum(-dims.vy)})`
  } else {
    transform = `translate(0 ${fmtSvgNum(dims.vw)}) rotate(270) translate(${fmtSvgNum(-dims.vx)} ${fmtSvgNum(-dims.vy)})`
  }

  let nextOpen = setSvgAttr(openTag, 'viewBox', `${fmtSvgNum(newVx)} ${fmtSvgNum(newVy)} ${fmtSvgNum(newVw)} ${fmtSvgNum(newVh)}`)
  nextOpen = setSvgAttr(nextOpen, 'width', `${fmtSvgNum(newVw)}pt`)
  nextOpen = setSvgAttr(nextOpen, 'height', `${fmtSvgNum(newVh)}pt`)
  return `${prefix}${nextOpen}<g transform="${transform}">${inner}</g>${suffix}`
}
