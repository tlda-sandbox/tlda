// Markdown and Quarto prose as the tree parseTexOutline returns, so one
// projection, one route and one view serve TeX, Markdown and Quarto.
// Offsets refer to the original JS string (UTF-16). Nothing is rewritten:
// every row is a span of the source.
import { selectTexOutline } from './tex-outline-parser.mjs'

const itemMarker = /^([ \t]*)([-*+]|\d{1,9}[.)])(?:[ \t]+|$)/
const heading = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*$/
const fence = /^[ \t]*(`{3,}|~{3,})/
const divFence = /^ {0,3}:{3,}/
const rule = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const abbreviation = /(?:\be\.g|\bi\.e|\b(?:Mr|Mrs|Dr|Prof|Fig|Eq|Sec|vs|al|cf|approx|No))\.$/i

const width = text => text.replace(/\t/g, '    ').length

function lineIndex(source) {
  const lines = []
  for (let start = 0; start <= source.length;) {
    const n = source.indexOf('\n', start)
    const stop = n < 0 ? source.length : n
    const end = source[stop - 1] === '\r' && stop > start ? stop - 1 : stop
    lines.push({ start, end, text: source.slice(start, end) })
    if (n < 0) break
    start = n + 1
  }
  return lines
}

// Inline code, math, link targets and bare addresses never contain a
// sentence boundary.
function protectedEnd(source, i, to) {
  const c = source[i]
  if (c === '`') {
    const ticks = /`+/y
    ticks.lastIndex = i
    const run = ticks.exec(source)[0]
    const close = source.indexOf(run, i + run.length)
    return close >= 0 && close < to ? close + run.length : i + run.length
  }
  if (c === '$') {
    const delimiter = source[i + 1] === '$' ? '$$' : '$'
    if (delimiter === '$' && /\s/.test(source[i + 1] ?? ' ')) return i + 1
    for (let j = i + delimiter.length; j < to; j++) {
      if (source[j] === '\\') j++
      else if (source.startsWith(delimiter, j)) {
        // Pandoc: a closing $ follows a non-space and is not followed by a digit.
        if (delimiter === '$' && (/\s/.test(source[j - 1]) || /\d/.test(source[j + 1] ?? ''))) continue
        return j + delimiter.length
      }
    }
    return i + 1
  }
  if (c === '[') {
    // A link, citation or bracketed span, with the target or attributes after it.
    let level = 0, j = i
    for (; j < to; j++) {
      if (source[j] === '\\') j++
      else if (source[j] === '[') level++
      else if (source[j] === ']' && --level === 0) break
    }
    if (j >= to) return i + 1
    const tail = { '(': ')', '{': '}' }[source[j + 1]]
    const close = tail ? source.indexOf(tail, j + 2) : -1
    return close >= 0 && close < to ? close + 1 : j + 1
  }
  if (c === '<' || c === 'h') {
    const address = /<[^<>\s]+>|https?:\/\/[^\s)>\]]+/y
    address.lastIndex = i
    const m = address.exec(source)
    if (m) return i + m[0].replace(/[.,;:!?]+$/, '').length || i + 1
  }
  return 0
}

// A sentence ends at terminal punctuation followed by whitespace, unless the
// next word continues it in lower case or the stop belongs to an abbreviation.
function sentenceSpans(source, from, to) {
  const spans = []
  let start = -1
  for (let i = from; i < to;) {
    if (start < 0) {
      if (/\s/.test(source[i])) { i++; continue }
      start = i
    }
    const skip = protectedEnd(source, i, to)
    if (skip) { i = skip; continue }
    if (/[.!?]/.test(source[i])) {
      const closers = /[.!?'"’”)\]*_]*/y
      closers.lastIndex = i
      const end = i + closers.exec(source)[0].length
      const next = /\s+(\S?)/y
      next.lastIndex = end
      const after = next.exec(source)
      const last = end >= to
      // "1." or "(a)." opening a sentence numbers it; it is not a sentence.
      const enumerator = /^[*_([]*(?:\d{1,3}|[A-Za-z])\)?$/.test(source.slice(start, i))
      if (last || (after && after.index === end && !/[a-z]/.test(after[1]) && !enumerator &&
          !abbreviation.test(source.slice(Math.max(start, i - 7), i + 1)))) {
        spans.push({ start, end: Math.min(end, to) })
        start = -1
      }
      i = end
      continue
    }
    i++
  }
  if (start >= 0) spans.push({ start, end: start + source.slice(start, to).trimEnd().length })
  return spans.filter(s => s.end > s.start)
}

export function parseMarkdownOutline(source, { section = null } = {}) {
  const lines = lineIndex(source)
  const root = { kind: 'root', id: 'root', start: 0, end: source.length, children: [] }
  const stack = [root]
  const counts = { h: 0, p: 0, s: 0 }
  const usedIds = new Set(['root'])
  const id = prefix => {
    let next
    do { next = prefix + ++counts[prefix] } while (usedIds.has(next))
    usedIds.add(next)
    return next
  }
  let paragraph = null
  let run = null
  let previous = null

  function unit(kind, start, end, extra) {
    if (!paragraph) {
      paragraph = { kind: 'paragraph', id: id('p'), start, end, handle: null, children: [] }
      stack.at(-1).children.push(paragraph)
    }
    const first = !paragraph.children.length
    paragraph.children.push({ kind, id: first ? paragraph.id : id('s'), start, end, notes: [], ...extra })
    paragraph.end = end
  }
  function flushRun() {
    if (!run) return
    for (const s of sentenceSpans(source, run.start, run.end)) unit('sentence', s.start, s.end)
    run = null
  }
  function flushParagraph() {
    flushRun()
    previous = paragraph ?? previous
    paragraph = null
  }
  function addText(start, end) {
    if (run) run.end = end
    else run = { start, end }
  }
  const blank = i => i >= lines.length || !lines[i].text.trim()
  const indentOf = i => width(/^[ \t]*/.exec(lines[i].text)[0])
  const startsBlock = i => heading.test(lines[i].text) || fence.test(lines[i].text) || divFence.test(lines[i].text) ||
    rule.test(lines[i].text) || itemMarker.test(lines[i].text) || /^[ \t]*(?:\$\$|\||>|<!--)/.test(lines[i].text)

  // One list item: its own text is split into sentences, and each item nested
  // directly inside it is one further row.
  function listItem(i) {
    const open = itemMarker.exec(lines[i].text)
    const k = width(open[1])
    let j = i + 1
    for (; j < lines.length; j++) {
      if (blank(j)) {
        let next = j
        while (next < lines.length && blank(next)) next++
        if (next >= lines.length || indentOf(next) <= k) break
        j = next
      } else if (indentOf(j) <= k && (blank(j - 1) || startsBlock(j))) break
    }
    let nested = i + 1
    while (nested < j && !(itemMarker.test(lines[nested].text) && indentOf(nested) > k)) nested++
    let ownEnd = nested
    while (ownEnd > i + 1 && blank(ownEnd - 1)) ownEnd--
    flushParagraph()
    addText(lines[i].start + open[0].length, lines[ownEnd - 1].end)
    flushRun()
    // A number is part of what its item says; a bullet is only a marker.
    if (/\d/.test(open[2]) && paragraph) paragraph.start = paragraph.children[0].start = lines[i].start + open[1].length
    function nestedItems(fromIdx, toIdx, nest) {
      for (let n = fromIdx; n < toIdx;) {
        if (blank(n)) { n++; continue }
        const at = itemMarker.exec(lines[n].text)
        if (!at) { n++; continue }
        const level = indentOf(n)
        let stop = n + 1
        while (stop < toIdx && !(itemMarker.test(lines[stop].text) && indentOf(stop) <= level)) stop++
        let child = n + 1
        while (child < stop && !(itemMarker.test(lines[child].text) && indentOf(child) > level)) child++
        let ownLast = child
        while (ownLast > n + 1 && blank(ownLast - 1)) ownLast--
        const from = lines[n].start + (/\d/.test(at[2]) ? at[1].length : at[0].length)
        const hasFence = lines.slice(n + 1, ownLast).some(line => fence.test(line.text))
        const extra = (nest > 1 || hasFence) ? { ...(nest > 1 && { nest }), ...(hasFence && { opaque: true }) } : null
        unit('sentence', from, lines[ownLast - 1].end, extra)
        if (child < stop) nestedItems(child, stop, nest + 1)
        n = stop
      }
    }
    if (nested < j) nestedItems(nested, j, 1)
    flushParagraph()
    return j
  }

  let i = 0
  if (/^﻿?---[ \t]*$/.test(lines[0]?.text ?? '')) {
    const close = lines.findIndex((line, n) => n > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line.text))
    if (close > 0) {
      i = close + 1
      root.start = lines[i]?.start ?? source.length
    }
  }
  while (i < lines.length) {
    const { text, start, end } = lines[i]
    const open = fence.exec(text)
    const head = heading.exec(text)
    if (!text.trim()) {
      flushParagraph()
      i++
    } else if (open) {
      const close = lines.findIndex((line, n) => n > i && new RegExp('^[ \\t]*' + open[1][0] + '{' + open[1].length + ',}[ \\t]*$').test(line.text))
      const last = close < 0 ? lines.length - 1 : close
      flushRun()
      unit('sentence', start + text.search(/\S/), lines[last].end, { opaque: true })
      i = last + 1
    } else if (divFence.test(text) || rule.test(text)) {
      flushParagraph()
      i++
    } else if (/^[ \t]*<!--/.test(text)) {
      let last = i
      while (last < lines.length - 1 && !lines[last].text.includes('-->')) last++
      flushParagraph()
      i = last + 1
    } else if (head) {
      flushParagraph()
      const level = head[1].length
      while (stack.at(-1).kind === 'heading' && stack.at(-1).level >= level) stack.pop()
      const attributes = /[ \t]*\{([^{}]*)\}$/.exec(head[2])
      const title = (attributes ? head[2].slice(0, attributes.index) : head[2]).replace(/[ \t]+#+$/, '')
      const titleStart = start + text.indexOf(head[2])
      const explicitLabel = /(?:^|\s)#([\w:.-]+)/.exec(attributes?.[1] ?? '')?.[1]
      const fallbackId = 'h' + ++counts.h
      let headingId = explicitLabel && !usedIds.has(explicitLabel) && !/^[psf]\d+$/.test(explicitLabel)
        ? explicitLabel
        : fallbackId
      while (usedIds.has(headingId)) headingId = 'h' + ++counts.h
      usedIds.add(headingId)
      const node = {
        kind: 'heading', id: headingId, fallbackId, rank: Math.min(level, 4), level, start, end, openEnd: end, children: [],
        title: { start: titleStart, end: titleStart + title.length, text: title },
        label: explicitLabel,
      }
      stack.at(-1).children.push(node)
      stack.push(node)
      i++
    } else if (/^[ \t]*\$\$/.test(text)) {
      let last = i
      if (!/\$\$.*\$\$/.test(text)) {
        last = lines.findIndex((line, n) => n > i && line.text.includes('$$'))
        if (last < 0) last = lines.length - 1
      }
      flushRun()
      // A display set off by a blank line still belongs to the prose it follows.
      if (!paragraph && previous && stack.at(-1).children.at(-1) === previous) paragraph = previous
      unit('display', start + text.search(/\S/), lines[last].end)
      i = last + 1
    } else if (/^[ \t]*[|>]/.test(text)) {
      const lead = text.trimStart()[0]
      let last = i
      while (last + 1 < lines.length && lines[last + 1].text.trimStart()[0] === lead) last++
      flushRun()
      unit('sentence', start + text.search(/\S/), lines[last].end, { opaque: true })
      i = last + 1
    } else if (itemMarker.test(text) && ((!paragraph && !run) || /^[ \t]*(?:[-*+]|1[.)])[ \t]/.test(text))) {
      // Only a bullet or a list starting at 1 interrupts a paragraph.
      i = listItem(i)
    } else {
      addText(start + text.search(/\S/), end)
      i++
    }
  }
  flushParagraph()
  function finish(node) {
    for (const child of node.children) if (child.kind === 'heading') finish(child)
    if (node.kind === 'heading') node.end = node.children.at(-1)?.end ?? node.openEnd
  }
  finish(root)
  return selectTexOutline(root, section)
}
