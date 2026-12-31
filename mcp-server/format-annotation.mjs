// format-annotation.mjs — shared formatters for annotation types.
//
// Used by:
//   - read_annotations (mcp-server/index.mjs) — formats shapes for agents
//   - resolveChipTokens (mcp-server/fleet.mjs) — expands «type:label#id» tokens
//
// All formatters return plain text strings suitable for agent consumption.

import { normalizePrettyResult } from '../shared/activity-pretty-result.mjs'
import { displayZoneOptions } from '../shared/display-time.mjs'

/**
 * Format a highlight/highlighter shape.
 * @param {object} annotation - processed annotation object with fields:
 *   color, sortLine, page, lines, highlightedText, highlightText, id
 * @returns {string}
 */
/**
 * Where an annotation is, for agents: its slide on a deck (stamped when the
 * mark was drawn), else its source line, else its page.
 */
export function isHiddenSystemShape(record) {
  if (!record || typeof record !== 'object') return false
  const id = typeof record.id === 'string' ? record.id : ''
  return id === 'shape:wm-project-layer-model'
    || id === 'shape:fleet-hud-anchor'
    || id.startsWith('shape:fleet-hud-anchor--')
    || record.meta?.wmLayerModel != null
}

export function extractRichTextPlain(doc) {
  if (!doc || typeof doc !== 'object') return ''
  const parts = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'hardBreak') {
      parts.push('\n')
      return
    }
    if (typeof node.text === 'string') {
      parts.push(node.text)
    }
    if (Array.isArray(node.content)) {
      node.content.forEach((child, idx) => {
        if (idx > 0 && child?.type === 'paragraph' && parts.length > 0 && parts[parts.length - 1] !== '\n') {
          parts.push('\n')
        }
        walk(child)
      })
    }
  }
  walk(doc)
  return parts.join('')
}

export function shapePlainText(props) {
  if (typeof props?.text === 'string' && props.text.length > 0) return props.text
  return extractRichTextPlain(props?.richText)
}

export function classifyGesture(bbox, shape) {
  const w = bbox.maxX - bbox.minX
  const h = bbox.maxY - bbox.minY
  // A line the app has tied to words says which it is by its height beside
  // them. These boxes reach a little below the letters' feet.
  const words = shape?.type === 'draw' && Array.isArray(shape.meta?.anchoredRects) ? shape.meta.anchoredRects[0] : null
  if (words && shape.meta.ringed) return 'circle'
  if (words) {
    const first = getDrawShapeBBox({ ...shape, props: { ...shape.props, segments: shape.props.segments.slice(0, 1) } })
    if (first) return (first.minY + first.maxY) / 2 > words.y + words.h * 0.72 ? 'underline' : 'strikethrough'
  }
  const ratio = w / Math.max(h, 1)
  if (w < 20 && h < 20) return 'dot'
  // A ring around a phrase is wide and low, as a line is, but it comes back to where it began.
  const ink = shape?.type === 'draw' ? drawnPoints(shape) : []
  if (ink.length > 3 && h >= 12 && Math.hypot(ink.at(-1).x - ink[0].x, ink.at(-1).y - ink[0].y) < Math.max(w * 0.25, 12)) return 'circle'
  if (ratio > 4) return 'strikethrough'
  if (ratio > 2) return 'underline'
  if (ratio < 0.3) return 'vertical-line'
  if (ratio < 0.5) return 'bracket'
  return 'circle'
}

// Decode a 16-bit float (IEEE 754 half-precision)
export function float16(bits) {
  const sign = bits >> 15
  const exp = (bits >> 10) & 0x1f
  const frac = bits & 0x3ff
  if (exp === 0) {
    const val = frac * (Math.pow(2, -14) / 1024)
    return sign ? -val : val
  }
  if (exp === 31) return frac ? NaN : (sign ? -Infinity : Infinity)
  const val = Math.pow(2, exp - 15) * (1 + frac / 1024)
  return sign ? -val : val
}

// Decode TLDraw v4/v5 delta-encoded base64 path into points. A stroke without
// pressure, as from a mouse or a finger, is stored with `dim` 2: x and y alone.
export function decodeB64Path(b64, dim = 3) {
  if (!b64 || b64.length === 0) return []
  const buf = Buffer.from(b64, 'base64')
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  if (dim === 2) {
    if (buf.length < 8) return []
    let x = dv.getFloat32(0, true)
    let y = dv.getFloat32(4, true)
    const points = [{ x, y, z: 0.5 }]
    for (let off = 8; off + 3 < buf.length; off += 4) {
      x += float16(dv.getUint16(off, true))
      y += float16(dv.getUint16(off + 2, true))
      points.push({ x, y, z: 0.5 })
    }
    return points
  }
  if (buf.length < 12) return []
  const points = []
  let x = dv.getFloat32(0, true)
  let y = dv.getFloat32(4, true)
  let z = dv.getFloat32(8, true)
  points.push({ x, y, z })
  for (let off = 12; off + 5 < buf.length; off += 6) {
    x += float16(dv.getUint16(off, true))
    y += float16(dv.getUint16(off + 2, true))
    z += float16(dv.getUint16(off + 4, true))
    points.push({ x, y, z })
  }
  return points
}

const drawnPoints = shape => (shape.props?.segments || []).flatMap(seg => seg.path ? decodeB64Path(seg.path, seg.dim) : (seg.points || []))

export function getDrawShapeBBox(shape) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const pt of drawnPoints(shape)) {
    const absX = (shape.x || 0) + pt.x
    const absY = (shape.y || 0) + pt.y
    if (absX < minX) minX = absX
    if (absY < minY) minY = absY
    if (absX > maxX) maxX = absX
    if (absY > maxY) maxY = absY
  }
  return isFinite(minX) ? { minX, minY, maxX, maxY } : null
}

export function getArrowEndpoints(shape) {
  const start = shape.props?.start
  const end = shape.props?.end
  if (!start || !end) return null
  if (!Number.isFinite(start.x) || !Number.isFinite(start.y) || !Number.isFinite(end.x) || !Number.isFinite(end.y)) return null
  const sx = shape.x || 0
  const sy = shape.y || 0
  return {
    start: { x: sx + start.x, y: sy + start.y },
    end: { x: sx + end.x, y: sy + end.y },
  }
}

export function getArrowBBox(shape) {
  const ep = getArrowEndpoints(shape)
  if (!ep) return null
  return {
    minX: Math.min(ep.start.x, ep.end.x),
    minY: Math.min(ep.start.y, ep.end.y),
    maxX: Math.max(ep.start.x, ep.end.x),
    maxY: Math.max(ep.start.y, ep.end.y),
  }
}

export function getGeoBBox(shape) {
  const w = shape.props?.w
  const h = shape.props?.h
  if (w == null || h == null) return null
  const x = shape.x || 0
  const y = shape.y || 0
  return { minX: x, minY: y, maxX: x + w, maxY: y + h }
}

export function getFrameBBox(shape) {
  return getGeoBBox(shape)
}

export function getTextBBox(shape) {
  const w = shape.props?.w || 200
  const text = shapePlainText(shape.props)
  const lineCount = Math.max(1, text.split('\n').length)
  const fontSize = shape.props?.size === 's' ? 16 : shape.props?.size === 'l' ? 28 : 22
  const h = lineCount * fontSize * 1.4
  const x = shape.x || 0
  const y = shape.y || 0
  return { minX: x, minY: y, maxX: x + w, maxY: y + h }
}

export function getLineBBox(shape) {
  // tldraw 5.x stores line vertices under props.points; older records used props.handles.
  const handles = shape.props?.points || shape.props?.handles
  if (!handles) return null
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const h of Object.values(handles)) {
    const ax = (shape.x || 0) + (h?.x || 0)
    const ay = (shape.y || 0) + (h?.y || 0)
    if (ax < minX) minX = ax
    if (ay < minY) minY = ay
    if (ax > maxX) maxX = ax
    if (ay > maxY) maxY = ay
  }
  return isFinite(minX) ? { minX, minY, maxX, maxY } : null
}

export function formatCropBounds(bbox) {
  if (!bbox || !isFinite(bbox.minX) || !isFinite(bbox.minY) || !isFinite(bbox.maxX) || !isFinite(bbox.maxY)) return null
  const x = Math.round(bbox.minX)
  const y = Math.round(bbox.minY)
  const w = Math.max(0, Math.round(bbox.maxX - bbox.minX))
  const h = Math.max(0, Math.round(bbox.maxY - bbox.minY))
  return { x, y, w, h }
}

function formatEndpoint(page, lines, bound, point) {
  if (lines?.length > 0) {
    const pagePart = page ? `page ${page}, ` : ''
    const content = typeof lines[0].content === 'string' && lines[0].content ? ` "${lines[0].content}"` : ''
    return `${pagePart}L${lines[0].line}${content}`
  }
  if (bound) return bound
  if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
    const pagePart = page ? `page ${page}, ` : ''
    return `${pagePart}(${Math.round(point.x)}, ${Math.round(point.y)})`
  }
  return page ? `page ${page} (no matching line)` : null
}

/**
 * The words a pen line is under or through, or a ring is around, shown in their source line as a
 * highlight's are, when the app has tied it to some. Null for other pen marks.
 */
export function markedWords(shape) {
  if (shape?.type !== 'draw' || !Array.isArray(shape.meta?.anchoredRects) || shape.meta.sourceDetached === true) return null
  return resolveHighlightMeta(shape.meta).highlightedText
}

/**
 * Shared plain-text readout for non-highlight, non-note drawn shapes
 * (pen/draw, arrow, geo, text, line, frame). Used by both annotations() pull
 * and tlda-feedback push so the two surfaces carry the same geometry/labels.
 */
export function formatDrawnAnnotation(a) {
  const kind = a.annotationType || a.shapeType || 'draw'
  const lineRef = annotationWhere(a)
  const crop = a.crop || formatCropBounds(a.bbox)
  const cropLine = crop ? `\n  crop: (${crop.x}, ${crop.y}, ${crop.w}, ${crop.h})` : ''
  const fileRef = a.sourceFile ? ` ${a.sourceFile}` : (a.file ? ` ${a.file}` : '')
  if (kind === 'draw' || kind === 'pen') {
    const gestureTag = a.gesture ? ` ${a.gesture}` : ''
    let out = `[pen] ${a.color || 'black'}${gestureTag}${lineRef ? ' ' + lineRef : ''}${fileRef}`
    if (a.words) out += `\n  ${a.words.includes('⟦') ? a.words : `⟦${a.words}⟧`}`
    else if (!a.transcription) out += '\n  not clearly on particular words'
    if (a.transcription) out += `\n  transcription: "${a.transcription}"`
    if (a.rendered) out += `\n  rendered: "${a.rendered}"`
    if (a.lines?.length > 0) out += `\n  near: "${a.lines[0].content?.substring(0, 60)}"`
    if (cropLine) out += cropLine
    return out
  }
  if (kind === 'arrow') {
    let out = `[arrow] ${a.color || 'black'}${lineRef ? ' ' + lineRef : ''}${fileRef}`
    if (a.label) out += `\n  label: "${a.label}"`
    const from = formatEndpoint(a.startPage, a.startLines, a.startBound, a.endpoints?.start)
    const to = formatEndpoint(a.endPage, a.endLines, a.endBound, a.endpoints?.end)
    if (from) out += `\n  from: ${from}`
    if (to) out += `\n  to: ${to}`
    if (a.rendered) out += `\n  rendered: "${a.rendered}"`
    if (cropLine) out += cropLine
    return out
  }
  let out = `[${kind}] ${a.color || 'black'}${lineRef ? ' ' + lineRef : ''}${fileRef}`
  if (a.label) out += `\n  label: "${a.label}"`
  if (a.text) out += `\n  "${a.text}"`
  if (a.rendered) out += `\n  rendered: "${a.rendered}"`
  if (cropLine) out += cropLine
  return out
}

export function annotationWhere(annotation) {
  const slide = annotation.deckSlide
  if (slide?.n) return `${slide.near ? 'near slide' : 'slide'} ${slide.n}${slide.title ? ' ' + JSON.stringify(slide.title) : ''}`
  return annotation.sortLine ? `L${annotation.sortLine}` : (annotation.page ? `p${annotation.page}` : '')
}

/**
 * Resolve a highlight shape's tagged source file, line, and exact bracketed
 * text span from `meta.sourceLines` (authoritative tagged source span) before
 * falling back to `meta.sourceAnchor` or `meta.highlightedText` / `highlightText`.
 */
export function resolveHighlightMeta(meta) {
  const m = meta || {}
  const allLines = Array.isArray(m.sourceLines) ? m.sourceLines : []
  const anchored = allLines.filter(
    sl => sl && sl.anchored !== false && Number.isFinite(Number(sl.line)),
  )
  const highlighted = anchored.filter(sl => sl.highlighted === true)
  const chosen = highlighted.length > 0 ? highlighted : anchored
  const first = chosen[0] || null
  const anchor = m.sourceAnchor && m.sourceAnchor.anchored !== false ? m.sourceAnchor : null

  const sourceLine = first ? Number(first.line) : (Number.isFinite(Number(anchor?.line)) ? Number(anchor.line) : (m.sourceLine || null))
  const sourceFile = (first?.file || anchor?.file || null)

  let highlightedText = null
  if (highlighted.length > 0) {
    const spans = highlighted.map(sl => {
      const content = typeof sl.content === 'string' ? sl.content : ''
      if (!content) return ''
      if (sl.hlStart != null && sl.hlEnd != null && sl.hlEnd > sl.hlStart) {
        return content.slice(0, sl.hlStart) + '⟦' + content.slice(sl.hlStart, sl.hlEnd) + '⟧' + content.slice(sl.hlEnd)
      }
      return '⟦' + content + '⟧'
    }).filter(Boolean)
    if (spans.length > 0) highlightedText = spans.join('\n  ')
  }
  // The words were not found in the source line, as when they are part of an
  // equation or a reference's number. The line is not what was highlighted.
  const placed = sl => sl.hlStart != null && sl.hlEnd > sl.hlStart
  if (highlighted.some(sl => sl.approximate === true) && !highlighted.some(placed) && m.highlightText) {
    highlightedText = `⟦${m.highlightText}⟧ as printed, in:\n  ${highlighted.map(sl => sl.content).filter(Boolean).join('\n  ')}`
  }
  if (!highlightedText) {
    highlightedText = m.highlightedText || m.highlightText || null
  }

  return {
    sourceLine,
    sourceFile,
    highlightedText,
    highlightText: m.highlightText || null,
    addressed: m.addressed === true,
    sourceDetached: m.sourceDetached === true,
  }
}

export function formatHighlight(annotation) {
  const lineRef = annotationWhere(annotation)
  const hlText = annotation.highlightedText || annotation.highlightText || ''
  const fileRef = annotation.sourceFile ? ` ${annotation.sourceFile}` : (annotation.file ? ` ${annotation.file}` : '')
  const detachedTag = annotation.sourceDetached ? ' [detached]' : ''
  let out = `[highlight] ${annotation.color || 'yellow'} ${lineRef}${fileRef}${detachedTag}`.trimEnd()
  if (hlText) {
    if (hlText.includes('⟦')) {
      out += `\n  ${hlText}`
    } else {
      out += `\n  ⟦${hlText}⟧`
    }
  } else if (annotation.lines?.length > 0) {
    out += `\n  covers lines ${annotation.lines[0].line}–${annotation.lines[annotation.lines.length - 1].line}`
  }
  if (annotation.mergedWith?.length) out += `\n  merged with ${annotation.mergedWith.join(', ')}`
  if (Array.isArray(annotation.voiceComments)) {
    for (const comment of annotation.voiceComments) {
      if (typeof comment?.text !== 'string') continue
      // Spoken while other passages were merged into this card.
      const about = Array.isArray(comment.passages) && comment.passages.length > 1
        ? ` [about ${comment.passages.join(' + ')}]` : ''
      out += `\n  ${comment.author || 'Voice'} · ${comment.text}${about}`
    }
  }
  return out
}

/**
 * Format a math-note annotation.
 * @param {object} annotation - annotation object with fields:
 *   color, sortLine, page, text, id, choices, selectedChoice
 * @returns {string}
 */
export function formatNote(annotation) {
  const lineRef = annotation.sortLine ? `L${annotation.sortLine}` : (annotation.page ? `p${annotation.page}` : '')
  const fileRef = annotation.sourceFile ? ` ${annotation.sourceFile}` : (annotation.file ? ` ${annotation.file}` : '')
  let out = `[note] ${annotation.color || 'yellow'} ${lineRef}${fileRef}`.trimEnd()
  const noteText = annotation.text || ''
  if (noteText) out += `\n  "${noteText}"`
  const choices = Array.isArray(annotation.choices) ? annotation.choices : null
  if (choices?.length) {
    out += `\n  choices: ${choices.join(' | ')}`
    const sel = annotation.selectedChoice
    if (Number.isInteger(sel) && sel >= 0 && sel < choices.length) {
      out += `\n  selected: ${choices[sel]}`
    }
  }
  return out
}

/**
 * Format a chat message event.
 * @param {object} event - event with fields: from, to, text, timestamp
 * @param {Array} agents - agent list for name resolution [{id, friendly_name, name}]
 * @returns {string}
 */
export function formatMessage(event, agents = []) {
  const nameOf = (id) => {
    if (!id) return '?'
    const a = agents.find(a => a.id === id)
    if (a) return a.friendly_name || a.name || id
    return id.replace('fleet:', '')
  }
  const from = nameOf(event.from)
  const to = nameOf(event.to)
  const msgText = event.text || ''
  const d = new Date(event.timestamp)
  const ts = d.toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ...displayZoneOptions() })
  const iso = isNaN(d.getTime()) ? null : d.toISOString()
  // The party whose thread to open for surrounding history: the non-human side.
  const isHuman = (id) => !!id && id.startsWith('fleet:skip')
  const threadAgent = isHuman(event.from) ? event.to : event.from
  const body = `[msg] ${from} → ${to}, ${ts}\n> ${msgText.split('\n').join('\n> ')}`
  if (!iso || !threadAgent) return body
  return `${body}\n↳ reference to the conversation history at this point. To read the surrounding thread: thread({ agent: "${threadAgent}", until: "${iso}" })`
}

/**
 * Format a list of activity events for an agent.
 * @param {Array} events - activity events with fields: from, timestamp, metadata, text
 * @param {Array} agents - agent list for name resolution
 * @returns {string}
 */
export function formatActivity(events, agents = []) {
  if (!events || events.length === 0) return ''
  const agentId = events[0]?.from || events[0]?.to || ''
  const nameOf = (id) => {
    if (!id) return '?'
    const a = agents.find(a => a.id === id)
    if (a) return a.friendly_name || a.name || id
    return id.replace('fleet:', '')
  }
  const agentName = nameOf(agentId)
  const firstTs = events[0]?.timestamp || new Date().toISOString()
  const ts = new Date(firstTs).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', ...displayZoneOptions() })

  const toolLines = events
    .filter(e => {
      const tool = e.metadata?.tool || e.text || ''
      return tool && tool !== '_text' && !tool.includes('\n')
    })
    .map(e => {
      const m = e.metadata || {}
      const tool = m.tool || e.text || ''
      let line = `  ${tool}${m.arg ? ': ' + m.arg : ''}`
      if (m.prettyResult) {
        const result = normalizePrettyResult(m.prettyResult).slice(0, 300)
        line += `\n    ${result.split('\n').join('\n    ')}`
      }
      return line
    })
  const textBlocks = events
    .filter(e => (e.metadata?.tool === '_text' || (!e.metadata?.tool && e.text?.includes('\n'))) && e.text)
    .map(e => e.text.slice(0, 300))

  let out = `[activity] ${agentName} ${ts}`
  if (toolLines.length > 0) out += `\n${toolLines.join('\n')}`
  if (textBlocks.length > 0) out += `\n> ${textBlocks.join('\n> ')}`
  return out
}

/**
 * Format an annotation ref attachment (from message metadata.attachments).
 * Used to expand «annotation:label#shape:id» and «highlight:label#shape:id» chip tokens.
 *
 * @param {object} refData - ref attachment with fields:
 *   type, label, color, file, sourceLines, content
 *   sourceLines: [{line, content, file, highlighted, hlStart?, hlEnd?}]
 *   hlStart/hlEnd are character offsets within the line for precise column ranges.
 * @returns {string}
 */
export function formatAnnotationRef(refData) {
  if (!refData) return null
  const { type, label, color } = refData
  const sourceLines = Array.isArray(refData.sourceLines)
    ? refData.sourceLines.filter(sl => sl?.anchored !== false && Number.isFinite(Number(sl?.line)))
    : []
  const file = refData.file || sourceLines.find(sl => sl.file)?.file

  // Unresolved highlight — calibration failed, show SVG-extracted text
  if (refData.unresolved) {
    const content = refData.content || label || ''
    return `[${type || 'highlight'}] ${color || ''} ⚠ unresolved\n  ⟦${content}⟧`
  }

  // Build location string as "file:line:col–line:col" ranges.
  // Group contiguous highlighted lines into ranges; handle discontinuous highlights.
  let locationRef = ''
  if (file && sourceLines && sourceLines.length > 0) {
    const highlighted = sourceLines.filter(sl => sl.highlighted)
    if (highlighted.length > 0) {
      // Group into contiguous runs
      const runs = []
      let runStart = highlighted[0], runEnd = highlighted[0]
      for (let i = 1; i < highlighted.length; i++) {
        if (highlighted[i].line === runEnd.line + 1) {
          runEnd = highlighted[i]
        } else {
          runs.push([runStart, runEnd])
          runStart = highlighted[i]
          runEnd = highlighted[i]
        }
      }
      runs.push([runStart, runEnd])

      const rangeStrs = runs.map(([start, end]) => {
        const sc = start.hlStart != null ? `:${start.hlStart}` : ''
        const ec = end.hlEnd != null ? `:${end.hlEnd}` : ''
        if (start.line === end.line) return `${start.line}${sc}–${start.line}${ec}`
        return `${start.line}${sc}–${end.line}${ec}`
      })
      locationRef = ` ${file.split('/').pop()}:${rangeStrs.join(', ')}`
    } else if (file) {
      locationRef = ` ${file.split('/').pop()}`
    }
  } else if (file) {
    locationRef = ` ${file.split('/').pop()}`
  }

  let out = `[${type || 'annotation'}] ${color || ''}${locationRef}`.trimEnd()

  // Build passage: context lines with highlighted portions wrapped in ⟦⟧.
  // Lines the resolver flagged ambiguous or low-confidence arrive marked —
  // a co-nomination or a guess must say so rather than read as exact.
  if (sourceLines.length > 0) {
    const passageLines = sourceLines.map(sl => {
      if (!sl.highlighted) return sl.content
      let text
      if (sl.hlStart != null && sl.hlEnd != null && sl.hlEnd > sl.hlStart) {
        text = sl.content.slice(0, sl.hlStart) + '⟦' + sl.content.slice(sl.hlStart, sl.hlEnd) + '⟧' + sl.content.slice(sl.hlEnd)
      } else {
        text = '⟦' + sl.content + '⟧'
      }
      if (sl.ambiguous === true || (sl.confidence != null && sl.confidence < 0.5)) text += ' ⚠ approximate'
      return text
    })
    out += '\n  ' + passageLines.join('\n  ')
  } else {
    const content = refData.content || label || ''
    if (content) out += content.includes('⟦') ? `\n  ${content}` : `\n  ⟦${content}⟧`
  }

  return out
}
