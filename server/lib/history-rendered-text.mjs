import { createHash } from 'node:crypto'
import { DOMParser } from '@xmldom/xmldom'
import { create as openFont } from 'fontkit'

// This reads the positioned text dvisvgm emits. A figure is drawn in its own
// coordinates, so anything transformed, and any drawing, counts as one figure
// and lends no positions. Text attributes that would shift a glyph without
// saying where are refused; never estimate an advance from font size.
const textAttributes = ['class', 'x', 'y', 'fill']
const drawings = new Set(['path', 'circle', 'ellipse', 'line', 'polygon', 'polyline', 'image', 'use', 'svg', 'foreignObject'])
const fail = message => { throw new Error(message) }
const tight = text => text.replace(/\s+/gu, '')
const unique = (haystack, needle) => needle.length && haystack.indexOf(needle) >= 0 &&
  haystack.indexOf(needle, haystack.indexOf(needle) + 1) === -1

// dvisvgm exposes these TeX forms as individual, positioned glyphs.
const texSpellings = { 'ﬀ':'ff', 'ﬁ':'fi', 'ﬂ':'fl', 'ﬃ':'ffi', 'ﬄ':'ffl', '’':"'", '—':'---', '–':'--' }
const spell = text => text.replace(/[ﬀﬁﬂﬃﬄ’—–]/gu, c => texSpellings[c])
// An authored hyphen at a possible printed wrap must also count as a
// competing source occurrence when proving that the context is unique.
const sourceKey = text => tight(spell(text).replace(/(?<=\p{L})-(?=\p{L})/gu,''))
const wordChar = c => c != null && /[\p{L}\p{N}]/u.test(c)
const literalProse = /^[\p{L}\p{N} .,'’():;!?—–-]+$/u
export const svgUnits = texPt => texPt * 72 / 72.27
export const onBaseline = (r,g) => (g.page == null || r.page === g.page) && Math.abs(svgUnits(r.y)-g.y) <= 1/65536

export function positionedPage(svg, number) {
  if (/<!DOCTYPE|<\?xml-stylesheet/i.test(svg)) fail('unsupported SVG document declaration')
  const reject = () => fail('invalid SVG markup')
  const doc = new DOMParser({ errorHandler: { warning: reject, error: reject, fatalError: reject } }).parseFromString(svg, 'image/svg+xml')
  const root = doc.documentElement
  if (root.localName !== 'svg' || root.namespaceURI !== 'http://www.w3.org/2000/svg') fail('expected an SVG page')
  const vb = root.getAttribute('viewBox').trim().split(/\s+/).map(Number)
  // The existing TeX canvas transform is for a US Letter dvisvgm viewBox.
  if (vb.length !== 4 || vb[0] !== -72 || vb[1] !== -72 || vb[2] !== 612 ||
      !Number.isFinite(vb[3]) || Math.abs(vb[3] - 792) > 0.0001) fail('unsupported page viewBox')
  const fonts = new Map(), styles = new Map()
  const stylesheets = Array.from(root.childNodes).filter(el => el.nodeName === 'style')
  if (stylesheets.length > 1) fail('missing or ambiguous page stylesheet')
  const rest = (stylesheets[0]?.textContent ?? '')
    .replace(/@font-face\s*\{font-family:([\w-]+);src:url\(data:application\/x-font-woff2;base64,([a-zA-Z0-9+/=]+)\) format\('woff2'\);\}/g, (_, family, bytes) => {
      if (fonts.has(family)) fail('ambiguous embedded font')
      fonts.set(family, bytes)
      return ''
    })
    .replace(/text\.([\w-]+)\s*\{font-family:([\w-]+);font-size:([\d.]+)px\}/g, (_, cls, family, size) => {
      if (styles.has(cls) || !(Number(size) > 0)) fail('ambiguous SVG text style')
      styles.set(cls, { family, size: Number(size) })
      return ''
    })
  if (rest.trim()) fail('unsupported SVG text styles')
  // Everything printed, in the order TeX set it.
  const items = [], rules = []
  function readText(el, inherited) {
    if (Array.from(el.attributes).some(a => !textAttributes.includes(a.name))) fail('unsupported SVG layout')
    const style = styles.get(el.getAttribute('class'))
    if (!style || !fonts.has(style.family)) fail('missing embedded font')
    let font = fonts.get(style.family)
    if (typeof font === 'string') {
      const bytes = Buffer.from(font, 'base64')
      if (bytes.toString('ascii', 0, 4) !== 'wOF2') fail('invalid embedded font')
      font = openFont(bytes)
      if (['kern','GPOS','GSUB','fvar','morx','mort','kerx','trak'].some(key => key in font.directory.tables)) fail('unsupported font shaping')
      fonts.set(style.family, font)
    }
    let x = NaN, y = NaN
    function position(node) {
      for (const key of ['x','y']) {
        if (!node.hasAttribute(key)) continue
        const coord = node.getAttribute(key)
        if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(coord) || !Number.isFinite(Number(coord))) fail('unsupported glyph coordinate')
        if (key === 'x') x = Number(coord)
        else y = Number(coord)
      }
    }
    position(el)
    const fill = el.getAttribute('fill') || inherited
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === 8) continue
      let value, color = fill
      if (node.nodeType === 3) {
        value = node.data
        if (!value.trim()) continue
      } else {
        if (node.nodeName !== 'tspan') fail('unsupported text run')
        if (Array.from(node.attributes).some(a => !textAttributes.includes(a.name))) fail('unsupported SVG layout')
        if (Array.from(node.childNodes).some(child => child.nodeType === 1)) fail('unsupported SVG nesting')
        position(node)
        value = node.textContent
        color = node.getAttribute('fill') || fill
      }
      for (const c of value) {
        if (/\s/u.test(c) || c.length !== 1 || !font.hasGlyphForCodePoint(c.codePointAt(0))) fail('unsupported glyph')
        const glyph = font.glyphForCodePoint(c.codePointAt(0))
        const scale = style.size / font.unitsPerEm
        const width = glyph.advanceWidth * scale
        // Zero is a measured advance: TeX's \mapstochar and \not slash are
        // zero-width by design and overprint the glyph that follows.
        if (!Number.isFinite(x+y+width) || !(width >= 0)) fail('unmeasured glyph')
        items.push({ c, spelling:texSpellings[c] ?? c, page:number, x, y, end: x + width, glyph, scale, size: style.size, fill: color })
        x += width
      }
    }
  }
  function read(el, fill = null) {
    if (el.nodeType !== 1) return
    const own = el.getAttribute('fill') || fill
    if (el.hasAttribute('transform') || /transform/.test(el.getAttribute('style') || '') || drawings.has(el.nodeName)) {
      if (el.parentNode === root && el.nodeName === 'g') fail('unsupported SVG layout')
      // The parts of one drawing follow each other. Where it sits is not part of it.
      const drawn = Array.from(el.childNodes).map(String).join('') || String(el)
      const last = items.at(-1)
      if (last?.drawn) last.drawn.push(drawn)
      else items.push({ page: number, drawn: [drawn] })
    } else if (el.nodeName === 'text') readText(el, fill)
    else if (el.nodeName === 'rect') {
      const values = ['x', 'y', 'width', 'height'].map(key => Number(el.getAttribute(key)))
      if (!values.every(Number.isFinite)) fail('unsupported SVG rule bounds')
      rules.push(values)
    } else if (el.nodeName === 'g' || el.nodeName === 'a') for (const child of Array.from(el.childNodes)) read(child, own)
    // Anything else (definitions, link targets, metadata) draws nothing itself.
  }
  for (const child of Array.from(root.childNodes)) read(child)
  for (const item of items) if (item.drawn) {
    // Names inside a drawing are numbered afresh on every build.
    const names = new Map(), text = item.drawn.join('\n')
    for (const [, id] of text.matchAll(/\sid=["']([^"']+)["']/g)) if (!names.has(id)) names.set(id, `#${names.size}`)
    const plain = text.replace(/(\sid=["']|#)([^"')\s]+)/g, (all, before, id) => names.has(id) ? before + names.get(id) : all)
    item.figure = createHash('sha256').update(plain).digest('hex')
    delete item.drawn
  }
  const glyphs = items.filter(item => !item.figure).sort((a,b) => a.y-b.y || a.x-b.x)
  // Discard dashes only in this fast rejection index. matchContext below
  // still consumes every original glyph and checks every printed break.
  const searchable = glyphs.map(g => g.spelling).join('').replaceAll('-','')
  return { number, viewBox: vb, items, glyphs, text: glyphs.map(g => g.c).join(''), rules, searchable }
}

// Compare a word break against measured whitespace in this font. Reject the
// gap between the two dvisvgm spacing populations used by injectWordSpaces.
function sameBreak(a, b, space) {
  if (a.page !== b.page) return space && b.page === a.page + 1
  if (a.y !== b.y) return space
  const gap = (b.x - a.end) / a.size
  // A gap of an em or more can separate columns. Ordinary prose spacing
  // cannot establish a continuous highlight across that layout.
  return space ? gap >= 0.23 && gap < 1 : gap <= 0.05 && b.x > a.x && b.end > a.end
}

export function renderedSpan(page, source, line, info, records) {
  return renderedSpanOnPages([page], source, line, info, records)
}

function wrapHyphen(left, hyphen, right) {
  return left && right && hyphen.c === '-' && /\p{L}/u.test(left.c) && /\p{L}/u.test(right.c) &&
    left.page === hyphen.page && left.y === hyphen.y && sameBreak(left,hyphen,false) &&
    ((right.page === hyphen.page && right.y > hyphen.y) || right.page === hyphen.page + 1) && right.x < hyphen.x
}

// Justification can shrink every space on one printed row. Only admit a gap
// in the uncertain band when the ENTIRE row matches one literal passage,
// the row's largest measured gap jump separates exactly the authored words
// from their internal letter gaps, and this source line supplies an x point
// in the actual ink-free gap. A lone kern or a merely similar row cannot do so.
function measuredWordBreaks(layout, y, line, src, records) {
  const row = layout.glyphs.filter(g => g.y === y)
  const breaks = new Set(), gaps = []
  const rowKey = row.map(g => g.spelling).join('')
  const text = spell(line)
  // indexOf and the authored columns both count UTF-16 units.
  const chars = [...text.matchAll(/\S/g)]
  const offset = tight(text).indexOf(rowKey)
  if (!rowKey || offset < 0 || !unique(src,sourceKey(rowKey))) return breaks
  const start = chars[offset].index, end = chars[offset+rowKey.length-1].index+1
  if (!literalProse.test(text.slice(start,end)) ||
      text.slice(0,end).includes('%') ||
      (wordChar(text[end-1]) && wordChar(text[end]))) return breaks
  if (wordChar(text[start-1]) && wordChar(text[start])) {
    const i = layout.glyphs.indexOf(row[0]), hyphen = layout.glyphs[i-1]
    if (!hyphen || !wrapHyphen(layout.glyphs[i-2],hyphen,row[0])) return breaks
    const prefix = text.slice(0,start).match(/\p{L}+$/u)?.[0]
    const previous = layout.glyphs.slice(0,i-1).filter(g => g.y === hyphen.y)
    if (!prefix || !previous.map(g => g.spelling).join('').endsWith(prefix)) return breaks
  }
  let pos = offset
  for (let i = 0; i < row.length; i++) {
    const b = row[i]
    for (let j = 1; j < b.spelling.length; j++) {
      if (chars[pos+j].index !== chars[pos+j-1].index+1) return breaks
    }
    if (i) {
      const a = row[i-1], space = chars[pos].index > chars[pos-1].index+1
      const gap = (b.x-a.end)/a.size
      if (a.size !== b.size || (space ? gap <= 0.05 || gap >= 1 : !sameBreak(a,b,false))) return breaks
      gaps.push({a,b,space,gap})
    }
    pos += b.spelling.length
  }
  const words = gaps.filter(g => g.space)
  if (words.length < 2 || words.length === gaps.length) return breaks
  gaps.sort((a,b) => a.gap-b.gap)
  let within = 0, between = 0
  for (let i = 1; i < gaps.length; i++) {
    const jump = gaps[i].gap-gaps[i-1].gap
    if (gaps[i].space !== gaps[i-1].space) between = jump
    else within = Math.max(within,jump)
  }
  if (between <= within) return breaks
  for (const {a,b} of words) {
    const left = Math.max(a.x+a.glyph.bbox.maxX*a.scale,a.end)
    const right = Math.min(b.x+b.glyph.bbox.minX*b.scale,b.x)
    if (records.some(r => onBaseline(r,a) && svgUnits(r.x) > left && svgUnits(r.x) < right)) breaks.add(b)
  }
  return breaks
}

// Consume a complete source context at one physical glyph boundary. A marked
// endpoint inside a ligature (or an em dash made from three source characters)
// has no independently measured box. A discretionary hyphen can stand between
// letters of the same source word only at an observed wrap.
function matchContext(glyphs, first, chars, start, end, measuredSpace) {
  let offset = 0, firstMarked = -1, lastMarked = -1, wrapped = false
  let verified = true
  function acceptsBreak(a,b,space) {
    if (sameBreak(a,b,space)) return true
    if (a.page !== b.page || a.y !== b.y) return false
    const gap = (b.x-a.end)/a.size
    if (gap <= 0.05 || gap >= 0.23) return false
    if (!space || !measuredSpace(b)) verified = false
    return true
  }
  for (let i = first; i < glyphs.length; i++) {
    const g = glyphs[i], prev = glyphs[i - 1]
    const space = offset > 0 && chars[offset].index > chars[offset-1].index + 1
    if (i > first && !space && chars[offset][0] !== '-' && wrapHyphen(prev,g,glyphs[i+1])) {
      wrapped = true
      continue
    }
    if (i > first && !wrapped && !acceptsBreak(prev,g,space)) return null
    wrapped = false
    const next = offset + g.spelling.length
    if (next > chars.length) return null
    for (let k = offset; k < next; k++) {
      if (chars[k][0] !== g.spelling[k-offset] || (k > offset && chars[k].index !== chars[k-1].index + 1)) return null
    }
    if (offset <= start && start < next) {
      firstMarked = i
      if (start !== offset) verified = false
    }
    if (offset < end && end <= next) {
      lastMarked = i
      if (end !== next) verified = false
    }
    if (next === chars.length) {
      const edge = (a,b) => !a || !b || !wordChar(a.c) || !wordChar(b.c) ||
        acceptsBreak(a,b,true)
      if (!edge(glyphs[first-1],glyphs[first]) || !edge(g,glyphs[i+1]) ||
          (first >= 2 && wrapHyphen(glyphs[first-2],glyphs[first-1],glyphs[first])) ||
          (glyphs[i+1] && wrapHyphen(g,glyphs[i+1],glyphs[i+2]))) return null
      // An uncertain word break or sub-glyph endpoint still spells the
      // context. It can disqualify a competing match on a nominated row.
      return { firstMarked, lastMarked, verified }
    }
    offset = next
  }
  return null
}

// A changed span, split at its word boundaries into the runs a rendered page
// can verify (literal prose) and the runs it cannot (macros, citations, math).
// Adjacent words of the same kind form one run.
export function literalProseRuns(line, { colStart, colEnd }) {
  const runs = []
  for (const word of line.slice(colStart, colEnd).matchAll(/\S+/gu)) {
    const start = colStart + word.index, end = start + word[0].length
    const literal = literalProse.test(word[0])
    const last = runs.at(-1)
    if (last?.literal === literal) last.colEnd = end
    else runs.push({ colStart: start, colEnd: end, literal })
  }
  return runs.map(run => ({ ...run, text: line.slice(run.colStart, run.colEnd) }))
}

export function renderedSpanOnPages(pages, source, line, info, records) {
  const layouts = new Map(pages.map(page => [page.number,page]))
  if (pages.length !== 1 || pages[0].number != null) {
    for (const r of records) if (!layouts.has(r.page)) fail(`missing candidate page ${r.page}`)
  }
  const ordered = pages.length === 1 ? pages : [...pages].sort((a,b) => a.number-b.number)
  const glyphs = ordered.length === 1 ? ordered[0].glyphs : ordered.flatMap(page => page.glyphs)
  const searchable = ordered.map(p => p.searchable).join('')
  const { colStart, colEnd } = info
  const value = line.slice(colStart, colEnd)
  if (!value.trim() || !literalProse.test(value) || line.slice(0, colEnd).includes('%')) fail('changed text is not literal prose')
  const left = line.slice(0, colStart).match(/[\p{L}\p{N} .,'’():;!?—–-]*$/u)[0]
  const right = line.slice(colEnd).match(/^[\p{L}\p{N} .,'’():;!?—–-]*/u)[0]
  const before = left.match(/\S+\s*|\s+/g) || []
  const after = right.match(/\s*\S+|\s+/g) || []
  let prefix = '', suffix = ''
  const src = sourceKey(source)
  const verifiedBreaks = new Map()
  function measuredSpace(g) {
    const key = `${g.page}:${g.y}`
    if (!verifiedBreaks.has(key)) {
      verifiedBreaks.set(key, measuredWordBreaks(layouts.get(g.page), g.y, line, src, records))
    }
    return verifiedBreaks.get(key).has(g)
  }
  let missedBaseline = false
  for (;;) {
    prefix = (before.pop() || '') + prefix
    suffix += after.shift() || ''
    const context = (prefix+value+suffix).trim()
    if (!searchable.includes(tight(spell(context)).replaceAll('-',''))) fail('no unique rendered occurrence in source context')
    if (unique(src,sourceKey(context))) {
      const chars = [...spell(context).matchAll(/\S/g)]
      const start = tight(spell(prefix)).length, end = start+tight(spell(value)).length
      let hits, verified
      for (let i = 0; i < glyphs.length; i++) {
        if (glyphs[i].spelling[0] !== chars[0][0]) continue
        const match = matchContext(glyphs,i,chars,start,end,measuredSpace)
        if (!match) continue
        const candidate = glyphs.slice(match.firstMarked, match.lastMarked+1)
        // SyncTeX y is in TeX pt. Check each physical row in its own page,
        // to one scaled point, including a visible hyphen inside the change.
        if (!candidate.every(g => records.some(r => onBaseline(r,g)))) {
          missedBaseline = true
          continue
        }
        if (hits) {
          hits = null
          break
        }
        hits = candidate
        verified = match.verified
      }
      if (hits && verified) {
        const rows = []
        for (const g of hits) {
          const ink = g.glyph.bbox
          if (!(ink.maxX > ink.minX && ink.maxY > ink.minY) || /^#(?:fff|ffffff)$/i.test(g.fill)) fail('changed glyph has no visible ink')
          if (layouts.get(g.page).rules.some(([x, y, w, h]) => x < g.x + ink.maxX * g.scale && x + w > g.x + ink.minX * g.scale &&
            y < g.y - ink.minY * g.scale && y + h > g.y - ink.maxY * g.scale)) fail('graphic intersects changed glyph')
          const span = rows.at(-1)
          if (span && span.page === g.page && span.y === g.y) span.xEnd = g.end
          else rows.push({ ...(g.page == null ? {} : {page:g.page}), y:g.y, xStart:g.x, xEnd:g.end })
        }
        return rows
      }
    }
    if (!before.length && !after.length) fail(missedBaseline ? 'rendered baseline does not match this source line' : 'no unique rendered occurrence in source context')
  }
}
