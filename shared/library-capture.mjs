/**
 * Shared isomorphic reverse-Library capture core (`shared/library-capture.mjs`).
 *
 * Used identically by:
 *   1. Classroom notebook (crop modal, photos/plots tray, server & standalone routes)
 *   2. Authoring canvas (selected native objects/frames and doc/PDF+ink regions)
 *   3. Server / MCP headless capture (`library_capture` / `/api/projects/:name/library/capture`)
 *
 * Pure ES module with zero Node-only filesystem or DOM dependencies so browser
 * bundles and Node server/test processes run the exact same clipping, active-SVG
 * sanitization, native-envelope, and immutable versioning logic.
 */

import { b64Vecs } from '@tldraw/tlschema'

export const MAX_CAPTURE_SVG_BYTES = 4 * 1024 * 1024
export const CAPTURE_ENVELOPE_SCHEMA_VERSION = 1
export const LIBRARY_ASSETS_DIR = 'library-assets'
export const DEFAULT_LIBRARY_FILE = 'library.md'

const FORBIDDEN_SVG_TAGS = new Set([
  'script',
  'foreignobject',
  'iframe',
  'object',
  'embed',
  'applet',
  'audio',
  'video',
  'base',
  'meta',
  'link',
  'handler',
  'listener',
  'set',
  'animate',
  'animatetransform',
  'animatemotion',
  'animatecolor',
  'mpath',
  'feimage',
])

const DRAWABLE_SVG_TAGS = new Set([
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'image', 'use',
])

const CONTAINER_SVG_TAGS = new Set(['g', 'svg', 'a', 'switch'])

const METADATA_SVG_TAGS = new Set([
  'defs', 'style', 'title', 'desc', 'metadata', 'lineargradient',
  'radialgradient', 'pattern', 'clippath', 'mask', 'marker', 'filter', 'symbol',
])

const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i

// A typeset page carries its own fonts, and its letters are placed for them.
const EMBEDDED_FONT_URL_RE = /^data:(?:application\/(?:x-)?font-woff2?|font\/(?:woff2?|ttf|otf));base64,[A-Za-z0-9+/=\s]+$/i

const SOLID_COLORS = Object.freeze({
  black: '#1f2328',
  grey: '#8c959f',
  'light-violet': '#a371f7',
  violet: '#8250df',
  blue: '#0969da',
  'light-blue': '#0e7490',
  yellow: '#bf8700',
  orange: '#d97706',
  green: '#1a7f37',
  'light-green': '#2da44e',
  'light-red': '#ff8182',
  red: '#cf222e',
  white: '#ffffff',
})

const HIGHLIGHT_COLORS = Object.freeze({
  black: '#fddd00',
  grey: '#cbe7f1',
  'light-violet': '#ff88ff',
  violet: '#c77cff',
  blue: '#10acff',
  'light-blue': '#00f4ff',
  yellow: '#fddd00',
  orange: '#ffa500',
  green: '#00ffc8',
  'light-green': '#65f641',
  'light-red': '#ff7fa3',
  red: '#ff636e',
  white: '#ffffff',
})

const SEMI_FILLS = Object.freeze({
  black: 'rgba(31,35,40,0.08)',
  grey: 'rgba(140,149,159,0.12)',
  'light-violet': 'rgba(163,113,247,0.12)',
  violet: 'rgba(130,80,223,0.10)',
  blue: 'rgba(9,105,218,0.10)',
  'light-blue': 'rgba(14,116,144,0.14)',
  yellow: 'rgba(191,135,0,0.12)',
  orange: 'rgba(217,119,6,0.10)',
  green: 'rgba(26,127,55,0.09)',
  'light-green': 'rgba(45,164,78,0.11)',
  'light-red': 'rgba(255,129,130,0.14)',
  red: 'rgba(207,34,46,0.10)',
  white: 'rgba(255,255,255,0.92)',
})

const PEN_WIDTH = Object.freeze({ s: 2, m: 3.2, l: 4.8, xl: 7.5 })
const HIGHLIGHT_WIDTH = Object.freeze({ s: 12, m: 18, l: 24, xl: 32 })
const STROKE_WIDTH = Object.freeze({ s: 1.8, m: 2.6, l: 3.6, xl: 5.0 })
const FONT_SIZE = Object.freeze({ s: 14, m: 18, l: 24, xl: 32 })

const NATIVE_SHAPE_TYPES = new Set([
  'draw', 'highlight', 'geo', 'line', 'arrow', 'text', 'note', 'math-note', 'frame', 'image',
])

const EXCLUDED_SHAPE_TYPES = new Set([
  'svg-page', 'html-page', 'doc-version', 'doc-clip', 'inline-doc',
])

function escXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function num(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '0'
  const rounded = Math.round(n * 100) / 100
  return Object.is(rounded, -0) ? '0' : String(rounded)
}

function utf8ByteLength(str) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).length
  return unescape(encodeURIComponent(str)).length
}

/** Deterministic FNV-1a 32-bit hex hash (isomorphic, zero crypto import). */
export function shortContentHash(text) {
  const input = String(text ?? '')
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i)
    h1 ^= ch
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= ch + (i & 255)
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  const a = (h1 >>> 0).toString(16).padStart(8, '0')
  const b = (h2 >>> 0).toString(16).padStart(8, '0')
  return (a + b).slice(0, 8)
}

function decodeXmlEntities(raw) {
  return String(raw ?? '')
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#([0-9]+);?/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
}

function normalizeTagLocalName(rawTag) {
  const s = String(rawTag || '').trim().toLowerCase()
  const colon = s.lastIndexOf(':')
  return colon >= 0 ? s.slice(colon + 1) : s
}

function normalizeAttrName(rawName) {
  return String(rawName || '').trim().toLowerCase()
}

function hasDangerousScheme(rawValue) {
  const decoded = decodeXmlEntities(rawValue).replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase()
  if (/(?:javascript|vbscript|livescript|mocha):/i.test(decoded)) return true
  if (/data:(?:text\/html|application\/xhtml|image\/svg\+xml|text\/javascript|application\/javascript)/i.test(decoded)) return true
  return false
}

function isSafeHrefValue(rawValue, { allowRasterDataUrl = true } = {}) {
  const trimmed = decodeXmlEntities(rawValue).trim()
  if (!trimmed) return true
  if (hasDangerousScheme(trimmed)) return false
  if (trimmed.startsWith('#')) return /^#[A-Za-z0-9_.:-]+$/.test(trimmed)
  if (allowRasterDataUrl && SAFE_RASTER_DATA_URL_RE.test(trimmed)) return true
  return false
}

function hasUnsafeStyleText(cssText) {
  const decoded = decodeXmlEntities(cssText)
  const compact = decoded.replace(/\/\*[\s\S]*?\*\//g, '').replace(/[\u0000-\u001f]+/g, '')
  if (/@import\b/i.test(compact)) return 'CSS @import is not allowed in SVG.'
  if (/expression\s*\(/i.test(compact)) return 'CSS expression() is not allowed in SVG.'
  if (/(?:behavior|-moz-binding)\s*:/i.test(compact)) return 'Active CSS bindings are not allowed in SVG.'
  if (hasDangerousScheme(compact)) return 'Active script URLs are not allowed in SVG styles.'
  for (const match of compact.matchAll(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    const target = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (!target.startsWith('#') && !EMBEDDED_FONT_URL_RE.test(target)) {
      return `External or non-fragment CSS url(${target.slice(0, 40)}) is not allowed in SVG.`
    }
  }
  return null
}

function checkSvgAttributeSafety(tagLocal, attrName, attrValue) {
  const lower = normalizeAttrName(attrName)
  const local = normalizeTagLocalName(lower)
  if (/^on[a-z]/i.test(local) || local === 'formaction' || local === 'srcdoc') {
    return `Event handler or active attribute "${attrName}" is not allowed in SVG.`
  }
  if (hasDangerousScheme(attrValue)) {
    return `Attribute "${attrName}" contains a forbidden script/active URL.`
  }
  if (local === 'href' || local === 'src' || lower === 'xlink:href') {
    const allowRaster = tagLocal === 'image'
    if (!isSafeHrefValue(attrValue, { allowRasterDataUrl: allowRaster })) {
      return `Attribute "${attrName}" on <${tagLocal}> must reference a local #id${allowRaster ? ' or safe raster data URI' : ''}.`
    }
  }
  if (local === 'style') {
    const styleErr = hasUnsafeStyleText(attrValue)
    if (styleErr) return styleErr
  } else {
    // Any presentation attribute containing url(...) must point only to local #id
    const decoded = decodeXmlEntities(attrValue)
    for (const match of decoded.matchAll(/url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
      const target = (match[1] ?? match[2] ?? match[3] ?? '').trim()
      if (!target.startsWith('#')) {
        return `Attribute "${attrName}" contains an external url() reference.`
      }
    }
  }
  return null
}

/**
 * Lightweight, deterministic XML/SVG parser (zero DOM dependency).
 * Produces an AST of `{ type: 'element', tag, localTag, attrs, children }` and
 * `{ type: 'text', text }` nodes.
 */
function parseSvgAttributes(attrStr) {
  const attrs = []
  const re = /([A-Za-z_][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
  let m
  while ((m = re.exec(attrStr)) !== null) {
    attrs.push({
      name: m[1],
      value: m[2] ?? m[3] ?? m[4] ?? '',
    })
  }
  return attrs
}

function parseSvgAst(svgText) {
  const raw = String(svgText || '').trim()
  const root = { type: 'root', children: [] }
  const stack = [root]
  let i = 0
  const len = raw.length

  while (i < len) {
    const lt = raw.indexOf('<', i)
    if (lt < 0) {
      const text = raw.slice(i)
      if (text) stack[stack.length - 1].children.push({ type: 'text', text })
      break
    }
    if (lt > i) {
      stack[stack.length - 1].children.push({ type: 'text', text: raw.slice(i, lt) })
    }
    if (raw.startsWith('<!--', lt)) {
      const end = raw.indexOf('-->', lt + 4)
      if (end < 0) return { ok: false, error: 'Unterminated XML comment in SVG.' }
      i = end + 3
      continue
    }
    if (raw.startsWith('<![CDATA[', lt)) {
      const end = raw.indexOf(']]>', lt + 9)
      if (end < 0) return { ok: false, error: 'Unterminated CDATA block in SVG.' }
      const parent = stack[stack.length - 1]
      if (parent?.localTag !== 'style') {
        return { ok: false, error: 'CDATA blocks are only allowed inside <style> elements in SVG.' }
      }
      const cdataText = raw.slice(lt + 9, end)
      parent.children.push({ type: 'text', text: cdataText })
      i = end + 3
      continue
    }
    if (raw.startsWith('<?', lt)) {
      const end = raw.indexOf('?>', lt + 2)
      if (end < 0) return { ok: false, error: 'Unterminated processing instruction in SVG.' }
      const pi = raw.slice(lt, end + 2)
      if (!/^<\?xml\s+version\s*=/i.test(pi) || /xml-stylesheet/i.test(pi)) {
        return { ok: false, error: 'Unsafe XML processing instruction in SVG.' }
      }
      i = end + 2
      continue
    }
    if (raw.startsWith('<!', lt)) {
      return { ok: false, error: 'DOCTYPE and XML entity declarations are not allowed in SVG.' }
    }

    // Find tag end outside quotes
    let gt = -1
    let quote = null
    for (let j = lt + 1; j < len; j++) {
      const ch = raw[j]
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        gt = j
        break
      }
    }
    if (gt < 0) return { ok: false, error: 'Malformed tag in SVG.' }

    const token = raw.slice(lt + 1, gt).trim()
    if (!token) return { ok: false, error: 'Empty tag in SVG.' }

    if (token.startsWith('/')) {
      const closeName = normalizeTagLocalName(token.slice(1).trim())
      if (stack.length <= 1 || stack[stack.length - 1].localTag !== closeName) {
        return { ok: false, error: `Mismatched closing tag </${closeName}> in SVG.` }
      }
      stack.pop()
      i = gt + 1
      continue
    }

    const selfClosing = token.endsWith('/')
    const body = selfClosing ? token.slice(0, -1).trim() : token
    const spaceIdx = body.search(/[\s/]/)
    const tag = spaceIdx < 0 ? body : body.slice(0, spaceIdx)
    const attrStr = spaceIdx < 0 ? '' : body.slice(spaceIdx)
    if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(tag)) {
      return { ok: false, error: `Invalid SVG tag name <${tag}>.` }
    }

    const node = {
      type: 'element',
      tag,
      localTag: normalizeTagLocalName(tag),
      attrs: parseSvgAttributes(attrStr),
      children: [],
    }
    stack[stack.length - 1].children.push(node)
    if (!selfClosing) stack.push(node)
    i = gt + 1
  }

  if (stack.length !== 1) {
    return { ok: false, error: `Unclosed <${stack[stack.length - 1].tag}> element in SVG.` }
  }
  const svgNode = root.children.find(c => c.type === 'element' && c.localTag === 'svg')
  if (!svgNode) return { ok: false, error: 'The SVG must contain a root <svg> element.' }
  return { ok: true, root: svgNode }
}

function serializeSvgNode(node) {
  if (node.type === 'text') return node.text
  const attrPart = node.attrs.length
    ? ' ' + node.attrs.map(a => `${a.name}="${escXml(decodeXmlEntities(a.value))}"`).join(' ')
    : ''
  if (!node.children.length) return `<${node.tag}${attrPart}/>`
  return `<${node.tag}${attrPart}>${node.children.map(serializeSvgNode).join('')}</${node.tag}>`
}

function getAttr(node, name) {
  const target = normalizeAttrName(name)
  for (const attr of node.attrs || []) {
    if (normalizeAttrName(attr.name) === target) return attr.value
  }
  return null
}

function setAttr(node, name, value) {
  const target = normalizeAttrName(name)
  const existing = (node.attrs || []).find(a => normalizeAttrName(a.name) === target)
  if (existing) existing.value = String(value)
  else node.attrs.push({ name, value: String(value) })
}

/**
 * Fail-closed validation of SVG markup. Rejects scripts, foreignObject,
 * event handlers, active URL schemes, external refs, DOCTYPE/ENTITY, CDATA,
 * and unsafe CSS.
 */
export function validateSafeSvgMarkup(svgText, { maxBytes = MAX_CAPTURE_SVG_BYTES } = {}) {
  const raw = String(svgText ?? '').trim()
  if (!raw) return { ok: false, error: 'The SVG payload is empty.' }
  if (utf8ByteLength(raw) > maxBytes) {
    return { ok: false, error: `The SVG exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.` }
  }
  const parsed = parseSvgAst(raw)
  if (!parsed.ok) return { ok: false, error: parsed.error }

  let failure = null
  function visit(node) {
    if (failure) return
    if (node.type !== 'element') return
    if (FORBIDDEN_SVG_TAGS.has(node.localTag)) {
      failure = `SVG may not contain scripts or forbidden <${node.localTag}> content.`
      return
    }
    for (const attr of node.attrs) {
      const err = checkSvgAttributeSafety(node.localTag, attr.name, attr.value)
      if (err) {
        failure = err
        return
      }
    }
    if (node.localTag === 'style') {
      const css = node.children.map(c => (c.type === 'text' ? c.text : '')).join('')
      const styleErr = hasUnsafeStyleText(css)
      if (styleErr) {
        failure = styleErr
        return
      }
    }
    for (const child of node.children) visit(child)
  }
  visit(parsed.root)
  if (failure) return { ok: false, error: failure }
  return { ok: true, value: raw }
}

/**
 * Strip forbidden active SVG elements/attributes and return validated, safe SVG
 * markup. Still fails closed if the markup is structurally malformed or cannot
 * be safely represented.
 */
export function sanitizeSvgMarkup(svgText, { maxBytes = MAX_CAPTURE_SVG_BYTES } = {}) {
  const raw = String(svgText ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/<\?xml\s+version\s*=\s*["'][^"']*["'][^>]*\?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim()
  if (!raw) return { ok: false, error: 'The SVG payload is empty.' }
  if (utf8ByteLength(raw) > maxBytes) {
    return { ok: false, error: `The SVG exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.` }
  }
  const parsed = parseSvgAst(raw)
  if (!parsed.ok) return { ok: false, error: parsed.error }

  function cleanNode(node) {
    if (node.type === 'text') return node
    if (FORBIDDEN_SVG_TAGS.has(node.localTag)) return null
    const safeAttrs = []
    for (const attr of node.attrs) {
      if (!checkSvgAttributeSafety(node.localTag, attr.name, attr.value)) {
        safeAttrs.push({ name: attr.name, value: attr.value })
      }
    }
    if (node.localTag === 'style') {
      const css = node.children.map(c => (c.type === 'text' ? c.text : '')).join('')
      if (hasUnsafeStyleText(css)) return null
    }
    const safeChildren = []
    for (const child of node.children) {
      const cleaned = cleanNode(child)
      if (cleaned) safeChildren.push(cleaned)
    }
    return {
      type: 'element',
      tag: node.tag,
      localTag: node.localTag,
      attrs: safeAttrs,
      children: safeChildren,
    }
  }

  const cleanedRoot = cleanNode(parsed.root)
  if (!cleanedRoot) return { ok: false, error: 'The SVG contained no safe root element.' }
  if (!getAttr(cleanedRoot, 'xmlns')) {
    cleanedRoot.attrs.unshift({ name: 'xmlns', value: 'http://www.w3.org/2000/svg' })
  }
  const serialized = serializeSvgNode(cleanedRoot)
  return validateSafeSvgMarkup(serialized, { maxBytes })
}

// --- 2D affine matrix & SVG geometry bounding boxes for strict clipping ---

const IDENTITY_MATRIX = [1, 0, 0, 1, 0, 0]

function mulMatrix(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}

function applyMatrix(m, x, y) {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5],
  }
}

function parseSvgTransform(transformStr) {
  if (!transformStr) return IDENTITY_MATRIX
  let mat = IDENTITY_MATRIX
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/gi
  let m
  while ((m = re.exec(transformStr)) !== null) {
    const fn = m[1].toLowerCase()
    const args = (m[2].match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || []).map(Number)
    let step = IDENTITY_MATRIX
    if (fn === 'matrix' && args.length >= 6) {
      step = args.slice(0, 6)
    } else if (fn === 'translate' && args.length >= 1) {
      step = [1, 0, 0, 1, args[0], args[1] || 0]
    } else if (fn === 'scale' && args.length >= 1) {
      const sx = args[0]
      const sy = args.length >= 2 ? args[1] : sx
      step = [sx, 0, 0, sy, 0, 0]
    } else if (fn === 'rotate' && args.length >= 1) {
      const rad = (args[0] * Math.PI) / 180
      const cos = Math.cos(rad)
      const sin = Math.sin(rad)
      if (args.length >= 3) {
        const cx = args[1]
        const cy = args[2]
        step = mulMatrix(mulMatrix([1, 0, 0, 1, cx, cy], [cos, sin, -sin, cos, 0, 0]), [1, 0, 0, 1, -cx, -cy])
      } else {
        step = [cos, sin, -sin, cos, 0, 0]
      }
    } else if (fn === 'skewx' && args.length >= 1) {
      step = [1, 0, Math.tan((args[0] * Math.PI) / 180), 1, 0, 0]
    } else if (fn === 'skewy' && args.length >= 1) {
      step = [1, Math.tan((args[0] * Math.PI) / 180), 0, 1, 0, 0]
    }
    mat = mulMatrix(mat, step)
  }
  return mat
}

function emptyBox() {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
}

function isValidBox(box) {
  return !!box && Number.isFinite(box.minX) && Number.isFinite(box.minY)
    && Number.isFinite(box.maxX) && Number.isFinite(box.maxY)
    && box.maxX >= box.minX && box.maxY >= box.minY
}

function extendBox(box, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  if (x < box.minX) box.minX = x
  if (y < box.minY) box.minY = y
  if (x > box.maxX) box.maxX = x
  if (y > box.maxY) box.maxY = y
}

function unionBoxes(a, b) {
  if (!isValidBox(a)) return b
  if (!isValidBox(b)) return a
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  }
}

function transformBox(box, matrix) {
  if (!isValidBox(box)) return null
  const out = emptyBox()
  for (const [x, y] of [
    [box.minX, box.minY],
    [box.maxX, box.minY],
    [box.minX, box.maxY],
    [box.maxX, box.maxY],
  ]) {
    const pt = applyMatrix(matrix, x, y)
    extendBox(out, pt.x, pt.y)
  }
  return out
}

function expandBox(box, pad) {
  if (!isValidBox(box)) return null
  return {
    minX: box.minX - pad,
    minY: box.minY - pad,
    maxX: box.maxX + pad,
    maxY: box.maxY + pad,
  }
}

function boxesIntersect(a, b) {
  if (!isValidBox(a) || !isValidBox(b)) return false
  return a.maxX >= b.minX && a.minX <= b.maxX && a.maxY >= b.minY && a.minY <= b.maxY
}

function parseSvgLength(raw, fallback = 0) {
  if (raw == null) return fallback
  const m = String(raw).trim().match(/^([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)/i)
  return m ? Number(m[1]) : fallback
}

function parseStyleProp(node, propName) {
  const direct = getAttr(node, propName)
  if (direct != null) return direct.trim()
  const style = getAttr(node, 'style')
  if (!style) return null
  const re = new RegExp(`(?:^|;)\\s*${propName}\\s*:\\s*([^;]+)`, 'i')
  const m = style.match(re)
  return m ? m[1].trim() : null
}

function isHiddenSvgElement(node) {
  const display = parseStyleProp(node, 'display')
  if (display && display.toLowerCase() === 'none') return true
  const visibility = parseStyleProp(node, 'visibility')
  if (visibility && (visibility.toLowerCase() === 'hidden' || visibility.toLowerCase() === 'collapse')) return true
  const opacity = parseStyleProp(node, 'opacity')
  if (opacity != null && Number.isFinite(Number(opacity)) && Number(opacity) <= 0) return true
  return false
}

/** Conservative bounding box of an SVG path `d` attribute. */
function pathDataBoundingBox(d) {
  const tokens = String(d || '').match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g)
  if (!tokens || !tokens.length) return null
  const box = emptyBox()
  let idx = 0
  let cmd = ''
  let cx = 0
  let cy = 0
  let sx = 0
  let sy = 0

  const nextNum = () => {
    if (idx >= tokens.length || /^[a-zA-Z]$/.test(tokens[idx])) return null
    return Number(tokens[idx++])
  }

  while (idx < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[idx])) {
      cmd = tokens[idx++]
    } else if (!cmd) {
      break
    }
    const upper = cmd.toUpperCase()
    const rel = cmd !== upper
    if (upper === 'Z') {
      cx = sx
      cy = sy
      cmd = ''
      continue
    }
    if (upper === 'M' || upper === 'L' || upper === 'T') {
      const x = nextNum()
      const y = nextNum()
      if (x === null || y === null) break
      cx = rel ? cx + x : x
      cy = rel ? cy + y : y
      if (upper === 'M') {
        sx = cx
        sy = cy
        cmd = rel ? 'l' : 'L'
      }
      extendBox(box, cx, cy)
    } else if (upper === 'H') {
      const x = nextNum()
      if (x === null) break
      cx = rel ? cx + x : x
      extendBox(box, cx, cy)
    } else if (upper === 'V') {
      const y = nextNum()
      if (y === null) break
      cy = rel ? cy + y : y
      extendBox(box, cx, cy)
    } else if (upper === 'C') {
      const x1 = nextNum(), y1 = nextNum(), x2 = nextNum(), y2 = nextNum(), x = nextNum(), y = nextNum()
      if (y === null) break
      extendBox(box, rel ? cx + x1 : x1, rel ? cy + y1 : y1)
      extendBox(box, rel ? cx + x2 : x2, rel ? cy + y2 : y2)
      cx = rel ? cx + x : x
      cy = rel ? cy + y : y
      extendBox(box, cx, cy)
    } else if (upper === 'S' || upper === 'Q') {
      const x1 = nextNum(), y1 = nextNum(), x = nextNum(), y = nextNum()
      if (y === null) break
      extendBox(box, rel ? cx + x1 : x1, rel ? cy + y1 : y1)
      cx = rel ? cx + x : x
      cy = rel ? cy + y : y
      extendBox(box, cx, cy)
    } else if (upper === 'A') {
      const rx = nextNum(), ry = nextNum(), rot = nextNum(), largeArc = nextNum(), sweep = nextNum(), x = nextNum(), y = nextNum()
      if (y === null) break
      const nx = rel ? cx + x : x
      const ny = rel ? cy + y : y
      const rMax = Math.max(Math.abs(rx || 0), Math.abs(ry || 0))
      extendBox(box, cx - rMax, cy - rMax)
      extendBox(box, cx + rMax, cy + rMax)
      extendBox(box, nx - rMax, ny - rMax)
      extendBox(box, nx + rMax, ny + rMax)
      cx = nx
      cy = ny
      void rot; void largeArc; void sweep
    } else {
      break
    }
  }
  return isValidBox(box) ? box : null
}

function collectTextContent(node) {
  if (node.type === 'text') return node.text
  return (node.children || []).map(collectTextContent).join('')
}

function localSvgElementBox(node, defsById, depth = 0) {
  if (depth > 8) return null
  const tag = node.localTag
  if (tag === 'rect' || tag === 'image') {
    const x = parseSvgLength(getAttr(node, 'x'), 0)
    const y = parseSvgLength(getAttr(node, 'y'), 0)
    const w = parseSvgLength(getAttr(node, 'width'), 0)
    const h = parseSvgLength(getAttr(node, 'height'), 0)
    return { minX: Math.min(x, x + w), minY: Math.min(y, y + h), maxX: Math.max(x, x + w), maxY: Math.max(y, y + h) }
  }
  if (tag === 'circle') {
    const cx = parseSvgLength(getAttr(node, 'cx'), 0)
    const cy = parseSvgLength(getAttr(node, 'cy'), 0)
    const r = Math.abs(parseSvgLength(getAttr(node, 'r'), 0))
    return { minX: cx - r, minY: cy - r, maxX: cx + r, maxY: cy + r }
  }
  if (tag === 'ellipse') {
    const cx = parseSvgLength(getAttr(node, 'cx'), 0)
    const cy = parseSvgLength(getAttr(node, 'cy'), 0)
    const rx = Math.abs(parseSvgLength(getAttr(node, 'rx'), 0))
    const ry = Math.abs(parseSvgLength(getAttr(node, 'ry'), 0))
    return { minX: cx - rx, minY: cy - ry, maxX: cx + rx, maxY: cy + ry }
  }
  if (tag === 'line') {
    const x1 = parseSvgLength(getAttr(node, 'x1'), 0)
    const y1 = parseSvgLength(getAttr(node, 'y1'), 0)
    const x2 = parseSvgLength(getAttr(node, 'x2'), 0)
    const y2 = parseSvgLength(getAttr(node, 'y2'), 0)
    return { minX: Math.min(x1, x2), minY: Math.min(y1, y2), maxX: Math.max(x1, x2), maxY: Math.max(y1, y2) }
  }
  if (tag === 'polyline' || tag === 'polygon') {
    const nums = (String(getAttr(node, 'points') || '').match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) || []).map(Number)
    if (nums.length < 2) return null
    const box = emptyBox()
    for (let i = 0; i + 1 < nums.length; i += 2) extendBox(box, nums[i], nums[i + 1])
    return isValidBox(box) ? box : null
  }
  if (tag === 'path') {
    return pathDataBoundingBox(getAttr(node, 'd') || '')
  }
  if (tag === 'text') {
    const baseX = parseSvgLength(getAttr(node, 'x'), 0)
    const baseY = parseSvgLength(getAttr(node, 'y'), 0)
    const fontSize = Math.max(6, parseSvgLength(parseStyleProp(node, 'font-size'), 14))
    const anchor = (parseStyleProp(node, 'text-anchor') || 'start').toLowerCase()
    const tspans = node.children.filter(c => c.type === 'element' && c.localTag === 'tspan')
    let box = null
    const addSpan = (tx, ty, text, fs) => {
      const len = Math.max(1, String(text || '').trim().length)
      const estW = len * fs * 0.68
      const x0 = anchor === 'middle' ? tx - estW / 2 : anchor === 'end' ? tx - estW : tx
      const spanBox = { minX: x0, minY: ty - fs * 1.15, maxX: x0 + estW, maxY: ty + fs * 0.45 }
      box = unionBoxes(box, spanBox)
    }
    if (tspans.length) {
      let curY = baseY
      for (const ts of tspans) {
        const tx = getAttr(ts, 'x') != null ? parseSvgLength(getAttr(ts, 'x'), baseX) : baseX
        const dyRaw = getAttr(ts, 'dy')
        const ty = getAttr(ts, 'y') != null
          ? parseSvgLength(getAttr(ts, 'y'), curY)
          : dyRaw != null
            ? curY + (String(dyRaw).endsWith('em') ? parseSvgLength(dyRaw, 1) * fontSize : parseSvgLength(dyRaw, 0))
            : curY
        curY = ty
        addSpan(tx, ty, collectTextContent(ts), parseSvgLength(parseStyleProp(ts, 'font-size'), fontSize))
      }
    } else {
      addSpan(baseX, baseY, collectTextContent(node), fontSize)
    }
    return box
  }
  if (tag === 'use') {
    const href = getAttr(node, 'href') || getAttr(node, 'xlink:href') || ''
    const refId = href.startsWith('#') ? href.slice(1) : ''
    const target = refId ? defsById.get(refId) : null
    const ux = parseSvgLength(getAttr(node, 'x'), 0)
    const uy = parseSvgLength(getAttr(node, 'y'), 0)
    if (target) {
      const targetBox = localSvgElementBox(target, defsById, depth + 1)
      if (targetBox) return transformBox(targetBox, [1, 0, 0, 1, ux, uy])
    }
    const uw = parseSvgLength(getAttr(node, 'width'), 0)
    const uh = parseSvgLength(getAttr(node, 'height'), 0)
    if (uw > 0 || uh > 0) return { minX: ux, minY: uy, maxX: ux + uw, maxY: uy + uh }
    return null
  }
  return null
}

function indexSvgDefs(node, defsById) {
  if (node.type !== 'element') return
  const id = getAttr(node, 'id')
  if (id) defsById.set(id, node)
  for (const child of node.children) indexSvgDefs(child, defsById)
}

function namespaceSvgIds(node, prefix) {
  if (!prefix || node.type !== 'element') return
  for (const attr of node.attrs) {
    const lower = normalizeAttrName(attr.name)
    if (lower === 'id' && attr.value) {
      attr.value = `${prefix}${attr.value}`
    } else if ((lower === 'href' || lower === 'xlink:href') && attr.value.startsWith('#')) {
      attr.value = `#${prefix}${attr.value.slice(1)}`
    } else if (attr.value.includes('url(#')) {
      attr.value = attr.value.replace(/url\(#([^)]+)\)/g, (_, id) => `url(#${prefix}${id})`)
    }
  }
  for (const child of node.children) namespaceSvgIds(child, prefix)
}

/** Parse root `<svg>` viewBox or width/height dimensions. */
export function parseSvgDimensions(svgText) {
  const parsed = parseSvgAst(svgText)
  if (!parsed.ok) return null
  const svg = parsed.root
  const vbRaw = getAttr(svg, 'viewBox')
  if (vbRaw) {
    const parts = vbRaw.trim().split(/[\s,]+/).map(Number)
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 0 && parts[3] > 0) {
      return { minX: parts[0], minY: parts[1], width: parts[2], height: parts[3] }
    }
  }
  const width = parseSvgLength(getAttr(svg, 'width'), 0)
  const height = parseSvgLength(getAttr(svg, 'height'), 0)
  if (width > 0 && height > 0) return { minX: 0, minY: 0, width, height }
  return null
}

/**
 * Strictly clip and sanitize an existing SVG to a normalized crop rectangle
 * `{ x, y, width, height }` (each in `[0, 1]`) with optional 90° rotation.
 *
 * Unlike a viewBox-only rewrite, this prunes every hidden element (`display:none`,
 * `visibility:hidden`, `opacity:0`) and every off-selection drawable element
 * whose transformed bounding box does not intersect the crop rectangle, AND
 * wraps all surviving content in a strict `<clipPath>` so zero hidden or
 * off-selection material leaks into the saved SVG.
 */
export function clipSvgMarkup(svgText, cropRect, rotateDeg = 0, { idPrefix = '', preserveUnits = false } = {}) {
  const safe = sanitizeSvgMarkup(svgText)
  if (!safe.ok) return { ok: false, error: safe.error }
  const parsed = parseSvgAst(safe.value)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  const svg = parsed.root
  const dims = parseSvgDimensions(safe.value)
  if (!dims) return { ok: false, error: 'Could not determine SVG dimensions for clipping.' }

  const rawWidthAttr = getAttr(svg, 'width') || ''
  const rawHeightAttr = getAttr(svg, 'height') || ''
  const unitMatch = rawWidthAttr.trim().match(/^[-+]?(?:\d+\.?\d*|\.\d+)([a-z%]+)$/i)
    || rawHeightAttr.trim().match(/^[-+]?(?:\d+\.?\d*|\.\d+)([a-z%]+)$/i)
  const unit = preserveUnits && unitMatch ? unitMatch[1] : ''
  const origDimW = parseSvgLength(rawWidthAttr, dims.width) || dims.width
  const origDimH = parseSvgLength(rawHeightAttr, dims.height) || dims.height
  const scaleW = origDimW / dims.width
  const scaleH = origDimH / dims.height

  const cx = Math.max(0, Math.min(1, Number(cropRect?.x) || 0))
  const cy = Math.max(0, Math.min(1, Number(cropRect?.y) || 0))
  const cw = Math.max(0.001, Math.min(1 - cx, Number(cropRect?.width ?? cropRect?.w) || 1))
  const ch = Math.max(0.001, Math.min(1 - cy, Number(cropRect?.height ?? cropRect?.h) || 1))

  const rot = ((Math.round((Number(rotateDeg) || 0) / 90) * 90) % 360 + 360) % 360

  // When cropRect is given in the post-rotation frame (preserveUnits / classroom-crop),
  // compute the pre-rotation crop box in original SVG space for pruning.
  let preRect = { x: cx, y: cy, w: cw, h: ch }
  if (preserveUnits && rot !== 0) {
    if (rot === 90) preRect = { x: cy, y: 1 - cx - cw, w: ch, h: cw }
    else if (rot === 180) preRect = { x: 1 - cx - cw, y: 1 - cy - ch, w: cw, h: ch }
    else if (rot === 270) preRect = { x: 1 - cy - ch, y: cx, w: ch, h: cw }
  }

  const cropX = dims.minX + preRect.x * dims.width
  const cropY = dims.minY + preRect.y * dims.height
  const cropW = preRect.w * dims.width
  const cropH = preRect.h * dims.height
  const cropBox = { minX: cropX, minY: cropY, maxX: cropX + cropW, maxY: cropY + cropH }

  const defsById = new Map()
  indexSvgDefs(svg, defsById)

  let prunedCount = 0
  let keptCount = 0

  function pruneNode(node, parentMatrix) {
    if (node.type === 'text') return node
    if (isHiddenSvgElement(node)) {
      prunedCount += 1
      return null
    }
    if (METADATA_SVG_TAGS.has(node.localTag)) {
      return node
    }
    const localMatrix = parseSvgTransform(getAttr(node, 'transform'))
    const worldMatrix = mulMatrix(parentMatrix, localMatrix)

    if (DRAWABLE_SVG_TAGS.has(node.localTag)) {
      const localBox = localSvgElementBox(node, defsById)
      if (localBox) {
        const strokeW = Math.max(0, parseSvgLength(parseStyleProp(node, 'stroke-width'), 1))
        const worldBox = expandBox(transformBox(localBox, worldMatrix), strokeW / 2 + 1)
        if (!boxesIntersect(worldBox, cropBox)) {
          prunedCount += 1
          return null
        }
      }
      keptCount += 1
      return node
    }

    if (CONTAINER_SVG_TAGS.has(node.localTag)) {
      const nextChildren = []
      let hasDrawable = false
      for (const child of node.children) {
        const kept = pruneNode(child, worldMatrix)
        if (!kept) continue
        nextChildren.push(kept)
        if (kept.type === 'element' && !METADATA_SVG_TAGS.has(kept.localTag)) {
          hasDrawable = true
        }
      }
      if (!hasDrawable && node.localTag !== 'svg') {
        prunedCount += 1
        return null
      }
      return { ...node, children: nextChildren }
    }

    return node
  }

  const prunedChildren = []
  for (const child of svg.children) {
    const kept = pruneNode(child, IDENTITY_MATRIX)
    if (kept) prunedChildren.push(kept)
  }

  if (idPrefix) {
    for (const child of prunedChildren) namespaceSvgIds(child, idPrefix)
  }

  const innerContent = prunedChildren.map(serializeSvgNode).join('')
  const needsXlink = innerContent.includes('xlink:')
  const xlinkNs = needsXlink ? ' xmlns:xlink="http://www.w3.org/1999/xlink"' : ''
  const clipId = `tlda-clip-${idPrefix || ''}${shortContentHash(`${cropX}:${cropY}:${cropW}:${cropH}:${innerContent.length}`)}`

  if (preserveUnits) {
    const rotW = (rot === 90 || rot === 270) ? dims.height : dims.width
    const rotH = (rot === 90 || rot === 270) ? dims.width : dims.height
    const vbX = (rot === 0 ? dims.minX : 0) + cx * rotW
    const vbY = (rot === 0 ? dims.minY : 0) + cy * rotH
    const vbW = cw * rotW
    const vbH = ch * rotH
    const outAttrW = num(vbW * ((rot === 90 || rot === 270) ? scaleH : scaleW)) + unit
    const outAttrH = num(vbH * ((rot === 90 || rot === 270) ? scaleW : scaleH)) + unit

    let body
    if (rot === 0) {
      body = `<g clip-path="url(#${clipId})">${innerContent}</g>`
    } else {
      const originShift = `translate(${num(-dims.minX)} ${num(-dims.minY)})`
      const rotTransform = rot === 90
        ? `translate(${num(dims.height)} 0) rotate(90) ${originShift}`
        : rot === 180
          ? `translate(${num(dims.width)} ${num(dims.height)}) rotate(180) ${originShift}`
          : `translate(0 ${num(dims.width)}) rotate(270) ${originShift}`
      body = `<g clip-path="url(#${clipId})"><g transform="${rotTransform}">${innerContent}</g></g>`
    }

    const clippedSvg = [
      `<svg xmlns="http://www.w3.org/2000/svg"${xlinkNs} width="${outAttrW}" height="${outAttrH}" viewBox="${num(vbX)} ${num(vbY)} ${num(vbW)} ${num(vbH)}">`,
      `<defs><clipPath id="${clipId}"><rect x="${num(vbX)}" y="${num(vbY)}" width="${num(vbW)}" height="${num(vbH)}"/></clipPath></defs>`,
      body,
      '</svg>',
    ].join('')

    const checked = validateSafeSvgMarkup(clippedSvg)
    if (!checked.ok) return { ok: false, error: checked.error }
    return {
      ok: true,
      svg: checked.value,
      width: vbW,
      height: vbH,
      cropBox,
      prunedCount,
      keptCount,
    }
  }

  const outW = (rot === 90 || rot === 270) ? cropH : cropW
  const outH = (rot === 90 || rot === 270) ? cropW : cropH

  let rotateTransform = ''
  if (rot === 90) rotateTransform = `translate(${num(outW)} 0) rotate(90) `
  else if (rot === 180) rotateTransform = `translate(${num(outW)} ${num(outH)}) rotate(180) `
  else if (rot === 270) rotateTransform = `translate(0 ${num(outH)}) rotate(270) `

  const translateTransform = `${rotateTransform}translate(${num(-cropX)} ${num(-cropY)})`
  const clippedSvg = [
    `<svg xmlns="http://www.w3.org/2000/svg"${xlinkNs} viewBox="0 0 ${num(outW)} ${num(outH)}" width="${num(outW)}" height="${num(outH)}">`,
    `<defs><clipPath id="${clipId}"><rect x="0" y="0" width="${num(outW)}" height="${num(outH)}"/></clipPath></defs>`,
    `<g clip-path="url(#${clipId})"><g transform="${translateTransform}">${innerContent}</g></g>`,
    '</svg>',
  ].join('')

  const checked = validateSafeSvgMarkup(clippedSvg)
  if (!checked.ok) return { ok: false, error: checked.error }
  return {
    ok: true,
    svg: checked.value,
    width: outW,
    height: outH,
    cropBox,
    prunedCount,
    keptCount,
  }
}

// --- Tldraw 5.2 shape decoding, world transforms, and portable SVG rendering ---

export function extractRichTextLines(richText, fallbackText = '') {
  if (richText && Array.isArray(richText.content)) {
    const lines = []
    for (const block of richText.content) {
      if (Array.isArray(block?.content)) {
        lines.push(block.content.map(c => (typeof c?.text === 'string' ? c.text : '')).join(''))
      } else if (typeof block?.text === 'string') {
        lines.push(block.text)
      } else {
        lines.push('')
      }
    }
    if (lines.length) return lines
  }
  if (typeof fallbackText === 'string' && fallbackText.length > 0) {
    return fallbackText.split('\n')
  }
  return []
}

function decodeDrawSegmentPoints(seg) {
  if (Array.isArray(seg?.points)) {
    return seg.points
      .filter(pt => pt && Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y)))
      .map(pt => ({ x: Number(pt.x), y: Number(pt.y), z: Number(pt.z ?? 0.5) }))
  }
  if (typeof seg?.path === 'string' && seg.path.length >= (seg.dim === 2 ? 12 : 16)) {
    try {
      return b64Vecs.decodePoints(seg.path, seg.dim) || []
    } catch {
      return []
    }
  }
  return []
}

function sortedLinePoints(pointsMap) {
  if (Array.isArray(pointsMap)) return pointsMap
  if (!pointsMap || typeof pointsMap !== 'object') return []
  return Object.values(pointsMap)
    .filter(pt => pt && Number.isFinite(Number(pt.x)) && Number.isFinite(Number(pt.y)))
    .sort((a, b) => String(a.index || '').localeCompare(String(b.index || '')))
}

function resolveShapeWorldMatrix(shape, shapeById) {
  const chain = []
  let cur = shape
  const seen = new Set()
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id)
    chain.push(cur)
    const parent = cur.parentId ? shapeById.get(cur.parentId) : null
    if (!parent) break
    cur = parent
  }
  let mat = IDENTITY_MATRIX
  for (let i = chain.length - 1; i >= 0; i--) {
    const s = chain[i]
    const tx = Number(s.x) || 0
    const ty = Number(s.y) || 0
    const rot = Number(s.rotation) || 0
    const cos = Math.cos(rot)
    const sin = Math.sin(rot)
    mat = mulMatrix(mat, [cos, sin, -sin, cos, tx, ty])
  }
  return mat
}

function localTldrawShapeBox(shape) {
  const p = shape.props || {}
  if (shape.type === 'draw' || shape.type === 'highlight') {
    const scale = Number(p.scale) || 1
    const sx = (Number(p.scaleX) || 1) * scale
    const sy = (Number(p.scaleY) || 1) * scale
    const pad = ((shape.type === 'highlight' ? HIGHLIGHT_WIDTH[p.size] : PEN_WIDTH[p.size]) || 4) * scale / 2 + 1
    const box = emptyBox()
    for (const seg of p.segments || []) {
      for (const pt of decodeDrawSegmentPoints(seg)) {
        extendBox(box, pt.x * sx, pt.y * sy)
      }
    }
    return isValidBox(box) ? expandBox(box, pad) : null
  }
  if (shape.type === 'line') {
    const pts = sortedLinePoints(p.points)
    if (!pts.length) return null
    const pad = (STROKE_WIDTH[p.size] || 2.6) / 2 + 1
    const box = emptyBox()
    for (const pt of pts) extendBox(box, Number(pt.x), Number(pt.y))
    return expandBox(box, pad)
  }
  if (shape.type === 'arrow') {
    const start = p.start || { x: 0, y: 0 }
    const end = p.end || { x: 0, y: 0 }
    const pad = (STROKE_WIDTH[p.size] || 2.6) + 8
    const box = emptyBox()
    extendBox(box, Number(start.x) || 0, Number(start.y) || 0)
    extendBox(box, Number(end.x) || 0, Number(end.y) || 0)
    const bend = Number(p.bend) || 0
    if (bend) {
      const mx = (start.x + end.x) / 2
      const my = (start.y + end.y) / 2
      const dx = end.x - start.x
      const dy = end.y - start.y
      const dist = Math.hypot(dx, dy) || 1
      extendBox(box, mx - (dy / dist) * bend, my + (dx / dist) * bend)
    }
    return expandBox(box, pad)
  }
  if (shape.type === 'geo' || shape.type === 'frame' || shape.type === 'image' || shape.type === 'svg-page' || shape.type === 'html-page') {
    const w = Math.max(1, Number(p.w) || 0)
    const h = Math.max(1, Number(p.h) || 0)
    return { minX: 0, minY: 0, maxX: w, maxY: h }
  }
  if (shape.type === 'note') {
    const w = Math.max(100, Number(p.w) || 200)
    const h = Math.max(100, Number(p.h) || 200)
    return { minX: 0, minY: 0, maxX: w, maxY: h }
  }
  if (shape.type === 'text' || shape.type === 'math-note') {
    const lines = extractRichTextLines(p.richText, p.text)
    const fs = FONT_SIZE[p.size] || 18
    const maxChars = lines.reduce((m, l) => Math.max(m, l.length), 1)
    const w = Math.max(Number(p.w) || 0, maxChars * fs * 0.62)
    const h = Math.max(fs * 1.4, lines.length * fs * 1.35)
    return { minX: 0, minY: 0, maxX: w, maxY: h }
  }
  return null
}

function strokeDashAttr(dash) {
  if (dash === 'dashed') return ' stroke-dasharray="8,6"'
  if (dash === 'dotted') return ' stroke-dasharray="2,5"'
  return ''
}

function matrixToSvgTransform(m) {
  return `matrix(${num(m[0])} ${num(m[1])} ${num(m[2])} ${num(m[3])} ${num(m[4])} ${num(m[5])})`
}

function arrowControlPoint(start, end, bend) {
  const mx = (start.x + end.x) / 2
  const my = (start.y + end.y) / 2
  const dx = end.x - start.x
  const dy = end.y - start.y
  const dist = Math.hypot(dx, dy) || 1
  return { x: mx - (dy / dist) * bend * 2, y: my + (dx / dist) * bend * 2 }
}

function renderTldrawShapeSvg(shape, worldMatrix, captureOrigin, assetsById, markerIds) {
  const p = shape.props || {}
  const opacity = shape.opacity == null ? 1 : Math.max(0, Math.min(1, Number(shape.opacity)))
  if (opacity <= 0) return ''
  const relMatrix = mulMatrix([1, 0, 0, 1, -captureOrigin.x, -captureOrigin.y], worldMatrix)
  const tAttr = matrixToSvgTransform(relMatrix)
  const colorKey = p.color || 'black'
  const stroke = SOLID_COLORS[colorKey] || SOLID_COLORS.black
  const sw = STROKE_WIDTH[p.size] || 2.6
  const dash = strokeDashAttr(p.dash)

  if (shape.type === 'draw' || shape.type === 'highlight') {
    const isHighlight = shape.type === 'highlight'
    const width = (isHighlight ? HIGHLIGHT_WIDTH : PEN_WIDTH)[p.size] || (isHighlight ? 18 : 3.2)
    const scale = Number(p.scale) || 1
    const sx = (Number(p.scaleX) || 1) * scale
    const sy = (Number(p.scaleY) || 1) * scale
    const strokeColor = isHighlight ? (HIGHLIGHT_COLORS[colorKey] || HIGHLIGHT_COLORS.yellow) : stroke
    const closedFill = !isHighlight && p.isClosed
      ? (p.fill === 'solid' ? strokeColor : p.fill === 'semi' ? (SEMI_FILLS[colorKey] || 'rgba(31,35,40,0.08)') : 'none')
      : 'none'
    const paths = []
    for (const seg of p.segments || []) {
      const pts = decodeDrawSegmentPoints(seg)
      if (!pts.length) continue
      const d = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${num(pt.x * sx)} ${num(pt.y * sy)}`).join(' ')
        + (pts.length === 1 ? ' l0.01 0' : '')
        + (!isHighlight && p.isClosed ? ' Z' : '')
      paths.push(`<path d="${d}"/>`)
    }
    if (!paths.length) return ''
    const effOpacity = isHighlight ? Math.min(opacity, 0.45) : opacity
    return `<g transform="${tAttr}" fill="${closedFill}" stroke="${strokeColor}" stroke-width="${num(width * scale)}" stroke-linecap="round" stroke-linejoin="round"${dash} opacity="${num(effOpacity)}">${paths.join('')}</g>`
  }

  if (shape.type === 'line') {
    const pts = sortedLinePoints(p.points)
    if (pts.length < 2) return ''
    const d = pts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${num(pt.x)} ${num(pt.y)}`).join(' ')
    return `<g transform="${tAttr}" fill="none" stroke="${stroke}" stroke-width="${num(sw)}" stroke-linecap="round" stroke-linejoin="round"${dash} opacity="${num(opacity)}"><path d="${d}"/></g>`
  }

  if (shape.type === 'arrow') {
    const start = p.start || { x: 0, y: 0 }
    const end = p.end || { x: 0, y: 0 }
    const bend = Number(p.bend) || 0
    let d
    let labelX = (start.x + end.x) / 2
    let labelY = (start.y + end.y) / 2
    if (Math.abs(bend) > 0.5) {
      const cp = arrowControlPoint(start, end, bend)
      d = `M${num(start.x)} ${num(start.y)} Q${num(cp.x)} ${num(cp.y)} ${num(end.x)} ${num(end.y)}`
      labelX = 0.25 * start.x + 0.5 * cp.x + 0.25 * end.x
      labelY = 0.25 * start.y + 0.5 * cp.y + 0.25 * end.y
    } else {
      d = `M${num(start.x)} ${num(start.y)} L${num(end.x)} ${num(end.y)}`
    }
    const endHead = p.arrowheadEnd && p.arrowheadEnd !== 'none'
    const startHead = p.arrowheadStart && p.arrowheadStart !== 'none'
    const markerKey = colorKey.replace(/[^a-z0-9-]/gi, '') || 'black'
    if (endHead || startHead) markerIds.set(markerKey, stroke)
    const mEnd = endHead ? ` marker-end="url(#tlda-arr-${markerKey})"` : ''
    const mStart = startHead ? ` marker-start="url(#tlda-arr-${markerKey})"` : ''
    const lines = extractRichTextLines(p.richText, p.text).filter(l => l.trim().length > 0)
    const labelSvg = lines.length
      ? `<text x="${num(labelX)}" y="${num(labelY - 6)}" text-anchor="middle" font-size="${num(FONT_SIZE[p.size] || 14)}" fill="${stroke}">${lines.map((l, i) => `<tspan x="${num(labelX)}" dy="${i === 0 ? '0' : '1.25em'}">${escXml(l)}</tspan>`).join('')}</text>`
      : ''
    return `<g transform="${tAttr}" opacity="${num(opacity)}"><path d="${d}" fill="none" stroke="${stroke}" stroke-width="${num(sw)}" stroke-linecap="round"${dash}${mStart}${mEnd}/>${labelSvg}</g>`
  }

  if (shape.type === 'geo') {
    const w = Math.max(1, Number(p.w) || 0)
    const h = Math.max(1, Number(p.h) || 0)
    const fill = p.fill === 'solid'
      ? stroke
      : (p.fill === 'semi' || p.fill === 'fill' || p.fill === 'pattern')
        ? (SEMI_FILLS[colorKey] || 'rgba(31,35,40,0.08)')
        : 'none'
    let body
    if (p.geo === 'ellipse' || p.geo === 'oval') {
      body = `<ellipse cx="${num(w / 2)}" cy="${num(h / 2)}" rx="${num(w / 2)}" ry="${num(h / 2)}" fill="${fill}" stroke="${stroke}" stroke-width="${num(sw)}"${dash}/>`
    } else if (p.geo === 'diamond') {
      body = `<polygon points="${num(w / 2)},0 ${num(w)},${num(h / 2)} ${num(w / 2)},${num(h)} 0,${num(h / 2)}" fill="${fill}" stroke="${stroke}" stroke-width="${num(sw)}"${dash}/>`
    } else if (p.geo === 'triangle') {
      body = `<polygon points="${num(w / 2)},0 ${num(w)},${num(h)} 0,${num(h)}" fill="${fill}" stroke="${stroke}" stroke-width="${num(sw)}"${dash}/>`
    } else {
      const rx = p.geo === 'rectangle' ? 4 : 8
      body = `<rect x="0" y="0" width="${num(w)}" height="${num(h)}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${num(sw)}"${dash}/>`
    }
    const lines = extractRichTextLines(p.richText, p.text).filter(l => l.length > 0)
    const fs = FONT_SIZE[p.size] || 16
    const textColor = p.fill === 'solid' ? '#ffffff' : stroke
    const labelSvg = lines.length
      ? `<text x="${num(w / 2)}" y="${num(h / 2 - ((lines.length - 1) * fs * 0.65) + fs * 0.35)}" text-anchor="middle" font-size="${num(fs)}" fill="${textColor}">${lines.map((l, i) => `<tspan x="${num(w / 2)}" dy="${i === 0 ? '0' : '1.3em'}">${escXml(l)}</tspan>`).join('')}</text>`
      : ''
    return `<g transform="${tAttr}" opacity="${num(opacity)}">${body}${labelSvg}</g>`
  }

  if (shape.type === 'note') {
    const w = Math.max(100, Number(p.w) || 200)
    const h = Math.max(100, Number(p.h) || 200)
    const bg = SEMI_FILLS[colorKey] || 'rgba(253,221,0,0.22)'
    const lines = extractRichTextLines(p.richText, p.text)
    const fs = FONT_SIZE[p.size] || 16
    const textSvg = lines.length
      ? `<text x="14" y="${num(24 + fs * 0.35)}" font-size="${num(fs)}" fill="#1f2328">${lines.map((l, i) => `<tspan x="14" dy="${i === 0 ? '0' : '1.35em'}">${escXml(l)}</tspan>`).join('')}</text>`
      : ''
    return `<g transform="${tAttr}" opacity="${num(opacity)}"><rect x="0" y="0" width="${num(w)}" height="${num(h)}" rx="6" fill="${bg}" stroke="${stroke}" stroke-width="1.2"/>${textSvg}</g>`
  }

  if (shape.type === 'text' || shape.type === 'math-note') {
    const lines = extractRichTextLines(p.richText, p.text)
    if (!lines.length || lines.every(l => !l.trim())) return ''
    const fs = FONT_SIZE[p.size] || 18
    const align = p.textAlign || p.align || 'start'
    const w = Number(p.w) || 0
    const anchor = align === 'middle' ? 'middle' : align === 'end' ? 'end' : 'start'
    const xPos = anchor === 'middle' && w > 0 ? w / 2 : anchor === 'end' && w > 0 ? w : 0
    const fontFamily = p.font === 'mono'
      ? 'ui-monospace, SFMono-Regular, Menlo, monospace'
      : p.font === 'serif'
        ? 'Georgia, Times New Roman, serif'
        : '-apple-system, BlinkMacSystemFont, Helvetica, Arial, sans-serif'
    const tspans = lines.map((line, i) => `<tspan x="${num(xPos)}" dy="${i === 0 ? num(fs) : '1.3em'}">${escXml(line)}</tspan>`).join('')
    return `<g transform="${tAttr}" opacity="${num(opacity)}"><text x="${num(xPos)}" y="0" text-anchor="${anchor}" font-family="${fontFamily}" font-size="${num(fs)}" fill="${stroke}">${tspans}</text></g>`
  }

  if (shape.type === 'frame') {
    const w = Math.max(1, Number(p.w) || 0)
    const h = Math.max(1, Number(p.h) || 0)
    return `<g transform="${tAttr}" opacity="${num(opacity)}"><rect x="0" y="0" width="${num(w)}" height="${num(h)}" rx="6" fill="none" stroke="rgba(140,149,159,0.45)" stroke-width="1.2"/></g>`
  }

  if (shape.type === 'image') {
    const w = Math.max(1, Number(p.w) || 0)
    const h = Math.max(1, Number(p.h) || 0)
    const asset = p.assetId ? assetsById.get(p.assetId) : null
    const src = asset?.props?.src || p.url || ''
    if (!SAFE_RASTER_DATA_URL_RE.test(String(src))) return ''
    return `<g transform="${tAttr}" opacity="${num(opacity)}"><image x="0" y="0" width="${num(w)}" height="${num(h)}" href="${escXml(src)}" preserveAspectRatio="none"/></g>`
  }

  return ''
}

function sanitizeEnvelopeShape(shape, relX, relY) {
  const clone = JSON.parse(JSON.stringify(shape))
  clone.x = Math.round(relX * 1000) / 1000
  clone.y = Math.round(relY * 1000) / 1000
  return {
    originalId: clone.id,
    originalParentId: clone.parentId || null,
    type: clone.type,
    x: clone.x,
    y: clone.y,
    rotation: Number(clone.rotation) || 0,
    index: clone.index || 'a1',
    opacity: clone.opacity == null ? 1 : Number(clone.opacity),
    isLocked: Boolean(clone.isLocked),
    props: clone.props || {},
    meta: clone.meta || {},
  }
}

/**
 * Shared capture core: produce a portable, strictly clipped, sanitized SVG
 * snapshot + native editable envelope + honest provenance from tldraw records
 * and/or a document/PDF backdrop.
 */
export function captureTldrawToSvg({
  records = [],
  shapeIds = null,
  frameId = null,
  bounds = null,
  backdrop = null,
  padding = 8,
  background = 'transparent',
  title = '',
} = {}) {
  const allShapes = []
  const shapeById = new Map()
  const assetsById = new Map()

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue
    if (rec.typeName === 'shape' && rec.id) {
      allShapes.push(rec)
      shapeById.set(rec.id, rec)
    } else if (rec.typeName === 'asset' && rec.id) {
      assetsById.set(rec.id, rec)
    }
  }

  // Collect descendants when a frame or group is requested
  const childrenByParent = new Map()
  for (const s of allShapes) {
    if (!s.parentId) continue
    if (!childrenByParent.has(s.parentId)) childrenByParent.set(s.parentId, [])
    childrenByParent.get(s.parentId).push(s)
  }

  const expandIds = (seedIds) => {
    const out = new Set()
    const queue = [...seedIds]
    while (queue.length) {
      const id = queue.shift()
      if (!id || out.has(id)) continue
      const shape = shapeById.get(id)
      if (!shape) continue
      out.add(id)
      for (const child of childrenByParent.get(id) || []) {
        queue.push(child.id)
      }
    }
    return out
  }

  const explicitIds = new Set()
  if (frameId) {
    for (const id of expandIds([frameId])) explicitIds.add(id)
  }
  if (Array.isArray(shapeIds) && shapeIds.length > 0) {
    for (const id of expandIds(shapeIds)) explicitIds.add(id)
  }
  const hasExplicitSelection = Boolean(frameId) || (Array.isArray(shapeIds) && shapeIds.length > 0)

  const eligibleShapes = allShapes
    .filter(s => {
      if (EXCLUDED_SHAPE_TYPES.has(s.type) || String(s.type || '').startsWith('fleet-')) return false
      if (!NATIVE_SHAPE_TYPES.has(s.type)) return false
      if (s.opacity === 0 || s.meta?.hidden === true) return false
      if (hasExplicitSelection) return explicitIds.has(s.id)
      return true
    })
    .sort((a, b) => String(a.index || '').localeCompare(String(b.index || '')))

  const shapeEntries = eligibleShapes.map(shape => {
    const worldMatrix = resolveShapeWorldMatrix(shape, shapeById)
    const localBox = localTldrawShapeBox(shape)
    const worldBox = localBox ? transformBox(localBox, worldMatrix) : null
    return { shape, worldMatrix, worldBox }
  }).filter(entry => isValidBox(entry.worldBox))

  // Determine exact capture bounds
  let captureBox = null
  const hasExplicitBounds = bounds && Number(bounds.w) > 0 && Number(bounds.h) > 0
  if (hasExplicitBounds) {
    const bx = Number(bounds.x) || 0
    const by = Number(bounds.y) || 0
    const bw = Number(bounds.w)
    const bh = Number(bounds.h)
    captureBox = { minX: bx, minY: by, maxX: bx + bw, maxY: by + bh }
  } else if (frameId && shapeById.has(frameId)) {
    const frameEntry = shapeEntries.find(e => e.shape.id === frameId)
    if (frameEntry?.worldBox) captureBox = frameEntry.worldBox
  }

  if (!captureBox) {
    for (const entry of shapeEntries) {
      captureBox = unionBoxes(captureBox, entry.worldBox)
    }
    if (isValidBox(captureBox) && padding > 0) {
      captureBox = expandBox(captureBox, padding)
    }
  }

  if (!isValidBox(captureBox) && backdrop?.bounds && Number(backdrop.bounds.w) > 0 && Number(backdrop.bounds.h) > 0) {
    const b = backdrop.bounds
    captureBox = { minX: Number(b.x) || 0, minY: Number(b.y) || 0, maxX: (Number(b.x) || 0) + Number(b.w), maxY: (Number(b.y) || 0) + Number(b.h) }
  }

  if (!isValidBox(captureBox)) {
    return { ok: false, error: 'Nothing visible was found in the requested selection or region.' }
  }

  const outW = Math.max(1, captureBox.maxX - captureBox.minX)
  const outH = Math.max(1, captureBox.maxY - captureBox.minY)
  const origin = { x: captureBox.minX, y: captureBox.minY }

  // Strict selection clipping: keep ONLY shapes intersecting captureBox
  const includedEntries = shapeEntries.filter(entry => boxesIntersect(entry.worldBox, captureBox))
  const excludedCount = shapeEntries.length - includedEntries.length

  if (!includedEntries.length && !backdrop) {
    return { ok: false, error: 'No visible shapes or backdrop intersect the selected capture region.' }
  }

  const layers = []
  let backdropInfo = null

  if (backdrop) {
    const bb = backdrop.bounds || { x: origin.x, y: origin.y, w: outW, h: outH }
    const bbX = Number(bb.x) || 0
    const bbY = Number(bb.y) || 0
    const bbW = Math.max(1, Number(bb.w) || outW)
    const bbH = Math.max(1, Number(bb.h) || outH)

    if (backdrop.kind === 'svg' && typeof backdrop.svgMarkup === 'string') {
      // Compute intersection of captureBox with backdrop bounds in normalized [0,1] coords
      const ix0 = Math.max(captureBox.minX, bbX)
      const iy0 = Math.max(captureBox.minY, bbY)
      const ix1 = Math.min(captureBox.maxX, bbX + bbW)
      const iy1 = Math.min(captureBox.maxY, bbY + bbH)
      if (ix1 > ix0 && iy1 > iy0) {
        const normCrop = {
          x: (ix0 - bbX) / bbW,
          y: (iy0 - bbY) / bbH,
          width: (ix1 - ix0) / bbW,
          height: (iy1 - iy0) / bbH,
        }
        const clipped = clipSvgMarkup(backdrop.svgMarkup, normCrop, 0, { idPrefix: 'bd-' })
        if (!clipped.ok) return { ok: false, error: `Document backdrop SVG rejected: ${clipped.error}` }
        const parsedBd = parseSvgAst(clipped.svg)
        if (!parsedBd.ok) return { ok: false, error: parsedBd.error }
        const innerBd = parsedBd.root.children.map(serializeSvgNode).join('')
        const scaleX = (ix1 - ix0) / Math.max(1e-6, clipped.width)
        const scaleY = (iy1 - iy0) / Math.max(1e-6, clipped.height)
        layers.push(`<g data-tlda-layer="backdrop" transform="translate(${num(ix0 - origin.x)} ${num(iy0 - origin.y)}) scale(${num(scaleX)} ${num(scaleY)})">${innerBd}</g>`)
        backdropInfo = {
          kind: backdrop.sourceKind || 'svg-page',
          sourceFile: backdrop.sourceFile || null,
          page: backdrop.page || null,
          prunedElements: clipped.prunedCount,
          editable: false,
        }
      }
    } else if ((backdrop.kind === 'raster' || backdrop.kind === 'pdf') && typeof backdrop.dataUrl === 'string') {
      if (!SAFE_RASTER_DATA_URL_RE.test(backdrop.dataUrl.trim())) {
        return { ok: false, error: 'Document/PDF backdrop must be a safe PNG, JPEG, WebP, or GIF data URL.' }
      }
      layers.push(`<g data-tlda-layer="backdrop"><image x="${num(bbX - origin.x)}" y="${num(bbY - origin.y)}" width="${num(bbW)}" height="${num(bbH)}" href="${escXml(backdrop.dataUrl.trim())}" preserveAspectRatio="none"/></g>`)
      backdropInfo = {
        kind: backdrop.sourceKind || backdrop.kind,
        sourceFile: backdrop.sourceFile || null,
        page: backdrop.page || null,
        mimeType: backdrop.mimeType || 'image/png',
        editable: false,
      }
    } else {
      return { ok: false, error: `Unsupported backdrop kind: ${String(backdrop.kind || 'unknown')}` }
    }
  }

  const markerIds = new Map()
  const renderedShapes = []
  for (const entry of includedEntries) {
    // When capturing a frame directly, omit its outer border if it has child shapes
    // unless it is the only shape in the capture.
    if (frameId && entry.shape.id === frameId && includedEntries.length > 1) continue
    const piece = renderTldrawShapeSvg(entry.shape, entry.worldMatrix, origin, assetsById, markerIds)
    if (piece) renderedShapes.push(piece)
  }
  if (renderedShapes.length) {
    layers.push(`<g data-tlda-layer="native">${renderedShapes.join('')}</g>`)
  }

  const markerDefs = [...markerIds.entries()].map(([key, color]) => (
    `<marker id="tlda-arr-${key}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="${color}"/></marker>`
  )).join('')

  const bodyMarkup = layers.join('')
  const clipId = `tlda-cap-${shortContentHash(`${outW}:${outH}:${bodyMarkup.length}:${title}`)}`
  const bgRect = background && background !== 'transparent'
    ? `<rect x="0" y="0" width="${num(outW)}" height="${num(outH)}" fill="${escXml(background)}"/>`
    : ''
  const titleEl = title ? `<title>${escXml(title)}</title>` : ''

  const svg = [
    // A page's links write xlink:href, which is an error in a picture that doesn't declare it.
    `<svg xmlns="http://www.w3.org/2000/svg"${bodyMarkup.includes('xlink:') ? ' xmlns:xlink="http://www.w3.org/1999/xlink"' : ''} viewBox="0 0 ${num(outW)} ${num(outH)}" width="${num(outW)}" height="${num(outH)}">`,
    titleEl,
    `<defs><clipPath id="${clipId}"><rect x="0" y="0" width="${num(outW)}" height="${num(outH)}"/></clipPath>${markerDefs}</defs>`,
    `<g clip-path="url(#${clipId})">${bgRect}${bodyMarkup}</g>`,
    '</svg>',
  ].join('')

  const checked = validateSafeSvgMarkup(svg)
  if (!checked.ok) return { ok: false, error: checked.error }

  // Build native editable envelope (preserving internal parent/child links)
  const includedIds = new Set(includedEntries.map(e => e.shape.id))
  const envelopeShapes = includedEntries.map(entry => {
    const s = entry.shape
    const parentIncluded = s.parentId && includedIds.has(s.parentId)
    if (parentIncluded) {
      return sanitizeEnvelopeShape(s, Number(s.x) || 0, Number(s.y) || 0)
    }
    // Top-level shape in capture: store page-world position & rotation relative to captureBox origin
    const relX = entry.worldMatrix[4] - origin.x
    const relY = entry.worldMatrix[5] - origin.y
    const out = sanitizeEnvelopeShape(s, relX, relY)
    out.rotation = Math.atan2(entry.worldMatrix[1], entry.worldMatrix[0])
    out.originalParentId = null
    return out
  })

  const referencedAssets = []
  const seenAssets = new Set()
  for (const s of envelopeShapes) {
    const aid = s.props?.assetId
    if (!aid || seenAssets.has(aid)) continue
    const asset = assetsById.get(aid)
    if (asset && SAFE_RASTER_DATA_URL_RE.test(String(asset.props?.src || ''))) {
      seenAssets.add(aid)
      referencedAssets.push(JSON.parse(JSON.stringify(asset)))
    }
  }

  const hasBackdrop = Boolean(backdropInfo)
  const hasNativeShapes = envelopeShapes.length > 0
  const editable = hasNativeShapes && !hasBackdrop
  const captureKind = hasBackdrop
    ? (backdropInfo.kind === 'pdf' ? 'pdf-region' : 'doc-region')
    : (frameId ? 'frame' : hasExplicitBounds ? 'region' : 'native')

  const envelope = hasNativeShapes
    ? {
      schemaVersion: CAPTURE_ENVELOPE_SCHEMA_VERSION,
      editable,
      captureKind,
      bounds: { x: origin.x, y: origin.y, w: outW, h: outH },
      shapes: envelopeShapes,
      assets: referencedAssets,
    }
    : null

  return {
    ok: true,
    svg: checked.value,
    width: outW,
    height: outH,
    bounds: { x: origin.x, y: origin.y, w: outW, h: outH },
    captureKind,
    editable,
    hasNativeOverlay: hasBackdrop && hasNativeShapes,
    nativeShapeCount: envelopeShapes.length,
    excludedShapeCount: excludedCount,
    backdrop: backdropInfo,
    fidelityNote: hasBackdrop
      ? 'Document/PDF region preserved as a clipped non-editable backdrop; overlaid ink is captured faithfully without claiming editable document internals.'
      : null,
    envelope,
  }
}

// --- Immutable versioned Library entries, links & reopen helpers ---

export function slugifyCaptureTitle(title, fallback = 'capture') {
  const slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || fallback
}

export function buildLibraryCaptureId({ title = 'capture', version = 1, svgText = '' }) {
  const slug = slugifyCaptureTitle(title)
  const v = Math.max(1, Math.floor(Number(version) || 1))
  const hash = shortContentHash(`${slug}:v${v}:${svgText}`)
  return `${slug}-v${v}-${hash}`
}

/**
 * Matches `feat/generalized-library` (`shared/library-link.mjs`) priority order
 * so captures written here land in the exact same default library file.
 */
export function pickCaptureLibraryFile(files = [], preferredFile = '') {
  const cleanPref = String(preferredFile || '').replace(/\\/g, '/').replace(/^\.\//, '').trim()
  if (cleanPref && /\.(?:md|markdown|qmd)$/i.test(cleanPref) && !cleanPref.startsWith('/') && !cleanPref.split('/').includes('..')) {
    return cleanPref
  }
  const mdFiles = (files || [])
    .map(f => String(f || '').replace(/\\/g, '/').replace(/^\.\//, ''))
    .filter(f => /\.(?:md|markdown|qmd)$/i.test(f))
  const byPriority = [
    f => /^library\.(?:md|markdown|qmd)$/i.test(f),
    f => /\.library\.(?:md|markdown|qmd)$/i.test(f),
    f => /(?:^|\/)library\.(?:md|markdown|qmd)$/i.test(f),
    f => /^scratch\/.*library.*\.(?:md|markdown|qmd)$/i.test(f),
  ]
  for (const predicate of byPriority) {
    const found = mdFiles.find(predicate)
    if (found) return found
  }
  return DEFAULT_LIBRARY_FILE
}

/** Canonical Library link matching `feat/generalized-library` (`/?project=<p>&library=<file>#<id>`). */
export function buildLibraryCaptureLink({ project, file, itemId }) {
  const p = encodeURIComponent(String(project || ''))
  const f = encodeURIComponent(String(file || DEFAULT_LIBRARY_FILE).replace(/^\.\//, ''))
  const id = encodeURIComponent(String(itemId || ''))
  return `/?project=${p}&library=${f}#${id}`
}

export function computeRelativeAssetPath(fromFile, assetPath) {
  const target = String(assetPath || '').replace(/\\/g, '/').replace(/^\.\//, '')
  const source = String(fromFile || '').replace(/\\/g, '/').replace(/^\.\//, '')
  if (!source || !source.includes('/')) return target
  const fromParts = source.split('/').slice(0, -1).filter(Boolean)
  const toParts = target.split('/').filter(Boolean)
  let shared = 0
  while (shared < fromParts.length && shared < toParts.length && fromParts[shared] === toParts[shared]) {
    shared += 1
  }
  const up = fromParts.slice(shared).map(() => '..')
  return [...up, ...toParts.slice(shared)].join('/') || target
}

export function encodeSourcePathUrl(project, relPath) {
  const encodedProject = encodeURIComponent(String(project || ''))
  const cleanRel = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
  return `/api/projects/${encodedProject}/source/${encodeURIComponent(cleanRel)}`
}

export function formatLibraryCaptureReferences({
  project,
  libraryFile = DEFAULT_LIBRARY_FILE,
  itemId,
  title,
  assetPath,
  version = 1,
  targetFile = '',
}) {
  const cleanTitle = String(title || itemId || 'Capture').replace(/[\r\n\[\]]+/g, ' ').trim() || 'Capture'
  const libraryLink = buildLibraryCaptureLink({ project, file: libraryFile, itemId })
  const assetUrl = encodeSourcePathUrl(project, assetPath)
  const relativeAssetPath = computeRelativeAssetPath(targetFile, assetPath)
  const markdownReference = `![${cleanTitle}](${relativeAssetPath})`
  const linkReference = `[${cleanTitle}](${libraryLink})`
  const chatReference = `![${cleanTitle}](${assetUrl})\n[${cleanTitle} (v${version})](${libraryLink})`
  return {
    libraryLink,
    assetUrl,
    relativeAssetPath,
    markdownReference,
    linkReference,
    chatReference,
  }
}

const CAPTURE_META_COMMENT_RE = /<!--\s*tlda-library-capture:\s*(\{[\s\S]*?\})\s*-->/g

/**
 * Format an immutable `.library` Markdown section compatible with
 * `shared/deck-outline.mjs` and `feat/generalized-library`.
 */
export function formatLibraryCaptureSection(record) {
  const cleanTitle = String(record.title || record.itemId || 'Capture').replace(/[\r\n{}#]+/g, ' ').trim() || 'Capture'
  const libraryRelativeAsset = computeRelativeAssetPath(record.libraryFile || DEFAULT_LIBRARY_FILE, record.assetPath)
  const headingAttrs = [
    `#${record.itemId}`,
    '.library',
    `version=${record.version}`,
    `capture=${record.captureKind}`,
    `editable=${record.editable ? 'true' : 'false'}`,
  ]
  if (record.parentId) headingAttrs.push(`parent=${record.parentId}`)
  if (record.sourceRevision) headingAttrs.push(`rev=${String(record.sourceRevision).slice(0, 12)}`)

  const metaPayload = {
    schemaVersion: CAPTURE_ENVELOPE_SCHEMA_VERSION,
    itemId: record.itemId,
    title: cleanTitle,
    version: record.version,
    parentId: record.parentId || null,
    captureKind: record.captureKind,
    editable: Boolean(record.editable),
    hasNativeOverlay: Boolean(record.hasNativeOverlay),
    assetPath: record.assetPath,
    envelopePath: record.envelopePath || null,
    libraryFile: record.libraryFile || DEFAULT_LIBRARY_FILE,
    sourceProject: record.sourceProject || null,
    sourceRevision: record.sourceRevision || null,
    sourceFile: record.sourceFile || null,
    page: record.page || null,
    bounds: record.bounds || null,
    nativeShapeCount: record.nativeShapeCount || 0,
    fidelityNote: record.fidelityNote || null,
    capturedAt: record.capturedAt || new Date().toISOString(),
  }

  const metaLine = [
    `v${record.version}`,
    record.editable ? 'editable native drawing' : (record.captureKind === 'pdf-region' ? 'PDF region (non-editable backdrop)' : 'document region (non-editable backdrop)'),
    record.parentId ? `from \`${record.parentId}\`` : null,
  ].filter(Boolean).join(' · ')

  return [
    `## ${cleanTitle} {${headingAttrs.join(' ')}}`,
    '',
    `![${cleanTitle}](${libraryRelativeAsset})`,
    '',
    `_${metaLine}_`,
    '',
    `<!-- tlda-library-capture: ${JSON.stringify(metaPayload)} -->`,
    '',
  ].join('\n')
}

/**
 * Append a new immutable section without touching any prior section in the file.
 */
export function appendLibraryCaptureSection(existingMarkdown, sectionMarkdown) {
  const existing = String(existingMarkdown || '')
  if (!existing.trim()) {
    return `# Library\n\n${sectionMarkdown.trimEnd()}\n`
  }
  const normalized = existing.replace(/\s+$/, '')
  return `${normalized}\n\n${sectionMarkdown.trimEnd()}\n`
}

/** Parse recorded `tlda-library-capture` metadata entries from a Library Markdown file. */
export function parseLibraryCaptureSections(markdownText) {
  const entries = []
  const text = String(markdownText || '')
  CAPTURE_META_COMMENT_RE.lastIndex = 0
  let m
  while ((m = CAPTURE_META_COMMENT_RE.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(m[1])
      if (parsed && typeof parsed.itemId === 'string') entries.push(parsed)
    } catch {
      /* ignore malformed comment */
    }
  }
  return entries
}

/**
 * Convert a stored native editable envelope back into fresh tldraw shape & asset
 * records placed at `insertAt`, preserving internal parent-child hierarchy and
 * stamping `meta.libraryCaptureOrigin` so re-saving creates a new version (`v+1`)
 * without mutating the original saved entry.
 */
export function prepareEnvelopeShapesForReopen(
  envelope,
  {
    origin,
    insertAt = { x: 80, y: 80 },
    pageId = 'page:page',
    createShapeId = (i) => `shape:reopen-${Date.now().toString(36)}-${i}`,
    createAssetId = (i) => `asset:reopen-${Date.now().toString(36)}-${i}`,
  } = {},
) {
  if (!envelope || !Array.isArray(envelope.shapes) || !envelope.shapes.length) {
    return { ok: false, error: 'This library capture does not contain editable native objects.' }
  }
  if (envelope.editable === false) {
    return { ok: false, error: 'This library capture is a non-editable document/PDF region and cannot be reopened as editable internals.' }
  }

  const idMap = new Map()
  const assetIdMap = new Map()
  const assets = []

  ;(envelope.assets || []).forEach((asset, idx) => {
    if (!asset?.id || !SAFE_RASTER_DATA_URL_RE.test(String(asset.props?.src || ''))) return
    const nextAssetId = createAssetId(idx)
    assetIdMap.set(asset.id, nextAssetId)
    assets.push({
      ...JSON.parse(JSON.stringify(asset)),
      id: nextAssetId,
    })
  })

  envelope.shapes.forEach((shape, idx) => {
    idMap.set(shape.originalId, createShapeId(idx))
  })

  const stamp = {
    itemId: origin?.itemId || null,
    version: Number(origin?.version) || 1,
    libraryFile: origin?.libraryFile || DEFAULT_LIBRARY_FILE,
    title: origin?.title || '',
    project: origin?.project || '',
  }

  const shapes = envelope.shapes.map(s => {
    const newId = idMap.get(s.originalId)
    const mappedParent = s.originalParentId && idMap.has(s.originalParentId)
      ? idMap.get(s.originalParentId)
      : pageId
    const isTopLevel = mappedParent === pageId
    const nextProps = JSON.parse(JSON.stringify(s.props || {}))
    if (nextProps.assetId && assetIdMap.has(nextProps.assetId)) {
      nextProps.assetId = assetIdMap.get(nextProps.assetId)
    }
    return {
      id: newId,
      typeName: 'shape',
      type: s.type,
      parentId: mappedParent,
      x: isTopLevel ? (Number(insertAt.x) || 0) + (Number(s.x) || 0) : (Number(s.x) || 0),
      y: isTopLevel ? (Number(insertAt.y) || 0) + (Number(s.y) || 0) : (Number(s.y) || 0),
      rotation: Number(s.rotation) || 0,
      opacity: s.opacity == null ? 1 : Number(s.opacity),
      isLocked: false,
      props: nextProps,
      meta: {
        ...(s.meta || {}),
        libraryCaptureOrigin: stamp,
      },
    }
  })

  return { ok: true, shapes, assets, shapeIds: shapes.map(s => s.id) }
}
