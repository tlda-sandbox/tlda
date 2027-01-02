/**
 * SVG markup without a DOM: checking it is inert, measuring it, and clipping it
 * to a rectangle with everything outside removed. Shared by Library capture on
 * the canvas and by the notebook, which must not carry canvas code to do it.
 */

export const MAX_CAPTURE_SVG_BYTES = 4 * 1024 * 1024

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

export const SAFE_RASTER_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i

// A typeset page carries its own fonts, and its letters are placed for them.
const EMBEDDED_FONT_URL_RE = /^data:(?:application\/(?:x-)?font-woff2?|font\/(?:woff2?|ttf|otf));base64,[A-Za-z0-9+/=\s]+$/i

export function escXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function num(value) {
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

export function parseSvgAst(svgText) {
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

export function serializeSvgNode(node) {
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

export const IDENTITY_MATRIX = [1, 0, 0, 1, 0, 0]

export function mulMatrix(m1, m2) {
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

export function emptyBox() {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }
}

export function isValidBox(box) {
  return !!box && Number.isFinite(box.minX) && Number.isFinite(box.minY)
    && Number.isFinite(box.maxX) && Number.isFinite(box.maxY)
    && box.maxX >= box.minX && box.maxY >= box.minY
}

export function extendBox(box, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return
  if (x < box.minX) box.minX = x
  if (y < box.minY) box.minY = y
  if (x > box.maxX) box.maxX = x
  if (y > box.maxY) box.maxY = y
}

export function unionBoxes(a, b) {
  if (!isValidBox(a)) return b
  if (!isValidBox(b)) return a
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  }
}

export function transformBox(box, matrix) {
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

export function expandBox(box, pad) {
  if (!isValidBox(box)) return null
  return {
    minX: box.minX - pad,
    minY: box.minY - pad,
    maxX: box.maxX + pad,
    maxY: box.maxY + pad,
  }
}

export function boxesIntersect(a, b) {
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
