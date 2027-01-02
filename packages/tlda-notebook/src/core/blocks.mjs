// The notebook's view of a `.qmd`: an ordered tree of blocks, each with the
// lines it occupies. Only block boundaries are read here; what a block means
// is left to Quarto (the published page) or to render.mjs (an edited piece).

import { parseChunkEngine } from './qmd-chunks.mjs'

const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/
const DIV_OPEN = /^\s*:{3,}\s*(\{.*\}|[^\s:{]+)\s*:*\s*$/
const DIV_CLOSE = /^\s*:{3,}\s*$/
const HEADING = /^#{1,6}(?:\s|$)/
const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d{1,9}[.)]|\(?[a-z]\)|\(\d+\)|#\.)\s/
const RULE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/
const SHORTCODE = /^\s*\{\{<.*>\}\}\s*$/
const HTML_OPEN = /^<(?!!--)\/?([A-Za-z][A-Za-z0-9-]*)(?:[\s/>]|$)/
const HTML_BLOCK_TAGS = new Set(('address article aside audio blockquote button canvas center details dialog div dl embed fieldset figure '
  + 'footer form h1 h2 h3 h4 h5 h6 header hr iframe main nav object ol p picture pre script section style svg table ul video').split(' '))
const OPTION = /^\s*(?:#|\/\/|%)\|\s?(.*)$/

const blank = line => !line.trim()

export function parseAttributes(text) {
  const inner = String(text || '').trim().replace(/^\{/, '').replace(/\}$/, '')
  const id = /(?:^|\s)#([^\s}]+)/.exec(inner)?.[1] || null
  const classes = [...inner.matchAll(/(?:^|\s)\.([^\s}=]+)/g)].map(match => match[1])
  if (!classes.length && !id && /^[\w-]+$/.test(inner)) classes.push(inner)
  const attributes = {}
  for (const match of inner.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/g)) {
    attributes[match[1]] = match[2] ?? match[3] ?? match[4]
  }
  return { id, classes, attributes }
}

function readOption(options, name) {
  for (const line of options) {
    const match = new RegExp(`^\\s*(?:#|//|%)\\|\\s*${name}\\s*:\\s*(.*?)\\s*$`).exec(line)
    if (match) return match[1].replace(/^(["'])(.*)\1$/, '$2')
  }
  return null
}

function readCell(lines, start, end, info) {
  const engine = parseChunkEngine(info)
  const body = lines.slice(start + 1, end - 1)
  let count = body.findIndex(line => !OPTION.test(line))
  if (count < 0) count = body.length
  const options = body.slice(0, count)
  const attrs = /^\{/.test(info) ? parseAttributes(info.replace(/^\{\.?[\w-]+,?/, '{')) : { id: null, classes: [], attributes: {} }
  const knitrLabel = /^\{[A-Za-z]\w*[ ,]+([\w.-]+)\s*(?:[,}])/.exec(info)?.[1]
  const isFalse = name => {
    const value = readOption(options, name) ?? attrs.attributes[name]
    return /^(?:false|FALSE|F|no)$/.test(value || '')
  }
  return {
    engine: engine.engine,
    runnable: engine.runnableInBrowser,
    label: readOption(options, 'label') || knitrLabel || attrs.id || null,
    options,
    code: body.slice(count).join('\n'),
    include: !isFalse('include'),
    echo: !isFalse('echo'),
    evaluates: !isFalse('eval'),
    setup: /^true$/i.test(readOption(options, 'setup') || ''),
    locked: /^true$/i.test(readOption(options, 'locked') || ''),
  }
}

function frontMatterEnd(lines) {
  if (!/^---\s*$/.test(lines[0] || '')) return 0
  for (let i = 1; i < lines.length; i++) if (/^(?:---|\.\.\.)\s*$/.test(lines[i])) return i + 1
  return 0
}

function isTableStart(lines, i) {
  if (/^\s*\+(?:[-=:]+\+)+\s*$/.test(lines[i])) return true
  return /\|/.test(lines[i]) && /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] || '') && /\|/.test(lines[i + 1] || '')
}

/**
 * Split Markdown into blocks. `unclosed` names anything the text opened and
 * never closed, so a half-typed fence can be closed before it swallows the
 * rest of the document.
 */
export function parseBlocks(source, { first = 0 } = {}) {
  const lines = String(source ?? '').split('\n')
  const root = { kind: 'root', children: [], start: 0, end: lines.length }
  const stack = [root]
  const unclosed = []
  const strayClose = []
  const add = block => { stack.at(-1).children.push(block); return block }
  const leaf = (kind, start, end, extra = {}) =>
    add({ kind, start: start + first, end: end + first, raw: lines.slice(start, end).join('\n'), ...extra })
  const top = first === 0 ? frontMatterEnd(lines) : 0
  if (top) leaf('front', 0, top)

  let i = top
  while (i < lines.length) {
    const line = lines[i]
    if (blank(line)) { i++; continue }
    const start = i

    const fence = FENCE.exec(line)
    if (fence && !(fence[2][0] === '`' && fence[3].includes('`'))) {
      const close = new RegExp(`^ {0,3}${fence[2][0] === '`' ? '`' : '~'}{${fence[2].length},}\\s*$`)
      i++
      while (i < lines.length && !close.test(lines[i])) i++
      if (i >= lines.length) { unclosed.push(fence[2]); leaf('code', start, lines.length, { info: fence[3].trim() }); break }
      i++
      const info = fence[3].trim()
      const engine = parseChunkEngine(info)
      const cell = engine.executable || (engine.dotted && lines.slice(start + 1, i - 1).some(row => /\|\s*saved-/.test(row)))
      if (cell) leaf('cell', start, i, { info, fence: fence[2], ...readCell(lines, start, i, info) })
      else leaf('code', start, i, { info, language: engine.engine, code: lines.slice(start + 1, i - 1).join('\n') })
      continue
    }
    if (DIV_CLOSE.test(line)) {
      i++
      if (stack.length === 1) { strayClose.push(start); continue }
      const div = stack.pop()
      div.end = i + first
      div.raw = lines.slice(div.start - first, i).join('\n')
      continue
    }
    const open = DIV_OPEN.exec(line)
    if (open) {
      i++
      stack.push(add({ kind: 'div', open: line.trim(), start: start + first, end: null, children: [], ...parseAttributes(open[1]) }))
      continue
    }
    if (/^\s*<!--/.test(line)) {
      while (i < lines.length && !lines[i].includes('-->')) i++
      if (i >= lines.length) unclosed.push('-->')
      i = Math.min(lines.length, i + 1)
      leaf('comment', start, i)
      continue
    }
    if (HEADING.test(line)) { i++; leaf('heading', start, i, { level: /^#+/.exec(line)[0].length }); continue }
    if (SHORTCODE.test(line)) { i++; leaf('shortcode', start, i); continue }
    if (RULE.test(line)) { i++; leaf('rule', start, i); continue }
    if (/^\[\^[^\]]+\]:/.test(line)) {
      i++
      while (i < lines.length && (!blank(lines[i]) || /^(?: {4}|\t)\S/.test(lines[i + 1] || ''))) i++
      leaf('footnote', start, i)
      continue
    }
    if (/^ {0,3}\[[^\]]+\]:\s*\S/.test(line)) { i++; leaf('definition', start, i); continue }
    const html = HTML_OPEN.exec(line)
    if (html && HTML_BLOCK_TAGS.has(html[1].toLowerCase())) {
      const verbatim = /^(?:script|style|pre)$/i.test(html[1])
      const until = new RegExp(`</${html[1]}>`, 'i')
      if (verbatim) while (i < lines.length && !until.test(lines[i])) i++
      else while (i < lines.length && !blank(lines[i]) && !DIV_CLOSE.test(lines[i])) i++
      if (verbatim) i = Math.min(lines.length, i + 1)
      leaf('html', start, i)
      continue
    }
    if (isTableStart(lines, i)) {
      while (i < lines.length && !blank(lines[i]) && !DIV_CLOSE.test(lines[i])) i++
      let caption = i
      while (caption < lines.length && blank(lines[caption])) caption++
      if (/^\s*(?::|Table:)\s+\S/.test(lines[caption] || '')) {
        i = caption
        while (i < lines.length && !blank(lines[i]) && !DIV_CLOSE.test(lines[i])) i++
      }
      leaf('table', start, i)
      continue
    }
    if (LIST_ITEM.test(line)) {
      i++
      let nested = null
      while (i < lines.length) {
        const row = lines[i]
        const mark = /^\s*(`{3,}|~{3,})/.exec(row)?.[1]
        if (nested) { if (mark && mark.startsWith(nested) && /^\s*[`~]+\s*$/.test(row)) nested = null; i++; continue }
        if (mark && /^\s/.test(row)) { nested = mark; i++; continue }
        if (!blank(row)) { if (DIV_CLOSE.test(row) && !/^\s/.test(row)) break; i++; continue }
        let next = i
        while (next < lines.length && blank(lines[next])) next++
        if (next < lines.length && (/^(?: {2,}|\t)\S/.test(lines[next]) || LIST_ITEM.test(lines[next])) && !RULE.test(lines[next])) { i = next; continue }
        break
      }
      leaf('list', start, i)
      continue
    }
    if (/^ {0,3}>/.test(line)) {
      while (i < lines.length && !blank(lines[i]) && !DIV_CLOSE.test(lines[i])) i++
      leaf('quote', start, i)
      continue
    }
    // A paragraph, including display math it carries on its own lines.
    i++
    while (i < lines.length && !blank(lines[i]) && !DIV_CLOSE.test(lines[i]) && !FENCE.test(lines[i])) i++
    const raw = lines.slice(start, i).join('\n')
    const math = /^\s*\$\$[\s\S]*\$\$\s*(?:\{[^}]*\})?\s*$/.test(raw) && !/\$\$[\s\S]*\$\$[\s\S]*\$\$/.test(raw)
    const parts = math ? null : splitDisplayMath(lines, start, i, first)
    leaf(math ? 'math' : parts ? 'run' : 'paragraph', start, i, parts ? { children: parts } : {})
  }
  while (stack.length > 1) {
    const div = stack.pop()
    unclosed.push(':::')
    div.end = lines.length + first
    div.raw = lines.slice(div.start - first).join('\n')
  }
  return { lines, children: root.children, unclosed, strayClose }
}

/**
 * A paragraph that sets displayed equations on lines of their own is several
 * things to a reader. Its parts are edited one at a time; the paragraph stays
 * one paragraph, with no blank lines between them.
 */
function splitDisplayMath(lines, start, end, first) {
  const parts = []
  let text = start
  const part = (kind, from, to) => {
    if (to > from) parts.push({ kind, start: from + first, end: to + first, raw: lines.slice(from, to).join('\n'), part: true })
  }
  for (let i = start; i < end; i++) {
    if (!/^\s*\$\$/.test(lines[i])) continue
    let close = i
    const opened = lines[i].replace(/^\s*\$\$/, '')
    if (!opened.includes('$$')) { close++; while (close < end && !lines[close].includes('$$')) close++ }
    const tail = close === i ? opened : lines[close] ?? ''
    if (close >= end || !/^[^$]*\$\$\s*(?:\{#[^}]*\})?\s*$/.test(tail)) return null
    part('paragraph', text, i)
    part('math', i, close + 1)
    text = close + 1
    i = close
  }
  part('paragraph', text, end)
  // `[words $$…$$ words]{#id}` is one thing, and so is the paragraph around it.
  const equations = parts.filter(({ kind }) => kind === 'math').map(({ start: line }) => lines.slice(start, line - first).join('\n').length)
  if (bracketedSpans(lines.slice(start, end).join('\n')).some(([from, to]) => equations.some(at => at >= from && at < to))) return null
  return parts.length > 1 ? parts : null
}

/** Where Pandoc's `[words]{#id .class}` begin and end. Brackets in TeX and code are not theirs. */
function bracketedSpans(raw) {
  const text = raw.replace(/\$\$[\s\S]*?\$\$|\$[^$\n]+\$|(`+)[\s\S]*?\1|\\[[\]]/g, all => ' '.repeat(all.length))
  const open = [], spans = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '[') open.push(i)
    else if (text[i] === ']' && open.length) {
      const from = open.pop()
      if (/^\{[^{}\n]*[#.=][^{}\n]*\}/.test(text.slice(i + 1))) spans.push([from, i])
    }
  }
  return spans
}

/** Close whatever half-typed text left open, so it cannot swallow what follows. */
export function closeOpenBlocks(text) {
  const { lines, unclosed, strayClose } = parseBlocks(text, { first: 1 })
  // A lone `:::` would close the callout this text sits in; keep it as text.
  for (const line of strayClose) lines[line] = lines[line].replace(':::', '\\:::')
  return [...lines, ...unclosed].join('\n')
}

export function* walkBlocks(children) {
  for (const block of children) {
    yield block
    if (block.children) yield* walkBlocks(block.children)
  }
}

/**
 * Words of a block as a reader sees them, for matching source to the page.
 * TeX is kept apart because a page shows it as anything from raw TeX to KaTeX.
 */
export function sourceWords(raw) {
  const tex = []
  const text = String(raw || '')
    .replace(/`r [^`]*`/g, ' ')
    .replace(/\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g, (_all, display, inline) => { tex.push(display || inline); return ' ' })
    .replace(/\{\{<.*?>\}\}/g, ' ')
    .replace(/\]\([^)]*\)|\]\[[^\]]*\]/g, ' ')
    .replace(/\{[^{}\n]*[.#=][^{}\n]*\}/g, ' ')
    .replace(/\[?-?@[\w:.#$%&+?<>~/-]+/g, ' ')
    .replace(/<[^>]+>/g, ' ')
  return { words: wordsOf(text), tex: wordsOf(tex.join(' ')) }
}

export function wordsOf(text) {
  return String(text || '').toLowerCase().normalize('NFKD').match(/[\p{L}\p{N}]+/gu) || []
}

function overlap(a, b) {
  if (!a.length || !b.length) return 0
  const counts = new Map()
  for (const word of a) counts.set(word, (counts.get(word) || 0) + 1)
  let shared = 0
  for (const word of b) {
    const left = counts.get(word) || 0
    if (left) { shared++; counts.set(word, left - 1) }
  }
  return 2 * shared / (a.length + b.length)
}

const KINDS = {
  heading: ['heading'], run: ['paragraph'], paragraph: ['paragraph', 'figure', 'math', 'html'], math: ['paragraph', 'math'], list: ['list'], quote: ['quote'],
  table: ['table', 'figure'], code: ['code'], rule: ['rule'], html: ['html', 'paragraph', 'table', 'figure', 'list', 'quote'], cell: ['cell'],
}

function similarity(block, item) {
  if (block.kind === 'div') {
    if (item.kind !== 'container') return 0
    if (block.id || item.id) return block.id && block.id === item.id ? 6 : 0
    // Figures side by side: the source says how many, and the page what came of it.
    if (item.classes.includes('quarto-layout-panel') && Object.keys(block.attributes).some(name => name.startsWith('layout'))) return 4
    return block.classes.some(name => item.classes.includes(name)) ? 4 : 0
  }
  if (!KINDS[block.kind]?.includes(item.kind)) return 0
  if (block.kind === 'rule') return 1
  if (block.kind === 'cell') {
    if (!block.include) return 0
    if (block.label && item.labels.includes(block.label)) return 6
    // No code shown: a chunk or the whole page may have asked for that.
    return item.words.length ? 3 * overlap(wordsOf(block.code), item.words) : .5
  }
  const source = block.kind === 'code' ? { words: wordsOf(block.code), tex: [] } : sourceWords(block.raw)
  const words = overlap(source.words, item.words)
  const tex = overlap(source.tex, item.tex)
  const weight = source.words.length + source.tex.length
  if (!weight) return item.kind === 'figure' || !(item.words.length + item.tex.length) ? .8 : 0
  const score = (words * source.words.length + tex * source.tex.length) / weight
  return score >= .4 ? 3 * score : 0
}

/** Best in-order matching of source blocks to page items; returns [block, item] pairs. */
export function alignBlocks(blocks, items) {
  const n = blocks.length
  const m = items.length
  const width = m + 1
  const best = new Float32Array((n + 1) * width)
  const scores = new Float32Array(n * m)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const score = scores[i * m + j] = similarity(blocks[i], items[j])
      best[i * width + j] = Math.max(best[(i + 1) * width + j], best[i * width + j + 1],
        score ? score + best[(i + 1) * width + j + 1] : 0)
    }
  }
  const pairs = []
  for (let i = 0, j = 0; i < n && j < m;) {
    const score = scores[i * m + j]
    const here = best[i * width + j]
    if (score && Math.abs(here - (score + best[(i + 1) * width + j + 1])) < 1e-3) { pairs.push([blocks[i], items[j]]); i++; j++ }
    else if (here === best[(i + 1) * width + j]) i++
    else j++
  }
  return pairs
}

/**
 * Which old block each new block continues. Unchanged text always continues
 * itself; between unchanged neighbours, a changed cell continues the cell in
 * the same place so its output stays put.
 */
export function matchRevisions(before, after) {
  const same = (a, b) => a.kind === b.kind && (a.kind === 'div' ? a.open === b.open : a.raw === b.raw)
  const result = new Map()
  let head = 0
  while (head < before.length && head < after.length && same(before[head], after[head])) { result.set(after[head], before[head]); head++ }
  let tail = 0
  while (tail < before.length - head && tail < after.length - head && same(before.at(-1 - tail), after.at(-1 - tail))) {
    result.set(after.at(-1 - tail), before.at(-1 - tail)); tail++
  }
  const old = before.slice(head, before.length - tail)
  const next = after.slice(head, after.length - tail)
  const width = next.length + 1
  const run = new Uint32Array((old.length + 1) * width)
  for (let i = old.length - 1; i >= 0; i--) {
    for (let j = next.length - 1; j >= 0; j--) {
      run[i * width + j] = same(old[i], next[j]) ? run[(i + 1) * width + j + 1] + 1 : Math.max(run[(i + 1) * width + j], run[i * width + j + 1])
    }
  }
  let gapOld = []
  let gapNew = []
  const settle = () => {
    const cells = gapOld.filter(block => block.kind === 'cell')
    for (const block of gapNew.filter(block => block.kind === 'cell')) {
      const at = cells.findIndex(cell => block.label && cell.label === block.label)
      const [cell] = at >= 0 ? cells.splice(at, 1) : block.label && cells[0]?.label ? [] : cells.splice(0, 1)
      if (cell && cell.engine === block.engine) result.set(block, cell)
    }
    // A paragraph with equations goes on being the same one while a part changes.
    const runs = gapOld.filter(block => block.kind === 'run')
    for (const block of gapNew.filter(block => block.kind === 'run')) {
      const run = runs.shift()
      if (run) result.set(block, run)
    }
    gapOld = []; gapNew = []
  }
  let i = 0
  let j = 0
  while (i < old.length || j < next.length) {
    if (i < old.length && j < next.length && same(old[i], next[j])) { settle(); result.set(next[j++], old[i++]) }
    else if (j >= next.length || (i < old.length && run[(i + 1) * width + j] >= run[i * width + j + 1])) gapOld.push(old[i++])
    else gapNew.push(next[j++])
  }
  settle()
  return result
}
