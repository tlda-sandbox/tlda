import { STORE_HTTP } from '../activeConfig'
import { log } from '../logger'
import { getPref } from '../preferences'
import { measureCssScale } from '../shapes/anchoredScrollPhysics.mjs'
import { contextPieces } from './compare-card.mjs'

interface Passage { group: number; file: string; line: number; slot: string | null; option: string | null; shown: string[] }
interface Section { revision: string; heading: number; end: number; before: string; after: string; macros?: Record<string, string> }

const KEPT = 200
const sections = new Map<string, Promise<Section | null> | Section | null>()
// Remember the exact pieces already shown across virtualization and badge refreshes.
const expanded = new Map<string, string[]>()

function keep<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key)
  map.set(key, value)
  if (map.size > KEPT) map.delete(map.keys().next().value!)
}

function sectionOf(project: string, passage: Passage, key: string) {
  const known = sections.get(key)
  if (known !== undefined) return known
  const { file, line, shown, slot, option } = passage
  const asked = fetch(`${STORE_HTTP}/api/projects/${encodeURIComponent(project)}/passage-section`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file, line, shown, ...(slot ? { slot_id: slot } : {}), ...(option ? { option_id: option } : {}) }),
  }).then(async response => {
    const found = response.ok ? await response.json() as Section : null
    // A passage no version has any more is an answer. Anything else may pass.
    if (found || response.status === 404) keep(sections, key, found)
    else throw new Error((await response.json().catch(() => null))?.error || `HTTP ${response.status}`)
    return found
  }).catch(error => {
    sections.delete(key)
    log.warn('chat', 'the section around a compared passage could not be read', { project, file, error: String(error?.message || error) })
    return null
  })
  keep(sections, key, asked)
  return asked
}

type Render = (markdown: string, macros?: Record<string, string>) => string
type Side = 'before' | 'after'
type Gap = { pieces: string[]; buttons: HTMLButtonElement[] }

// Count the actual wrapped lines in this chat. Include an equation once,
// without counting its superscripts or its accessible copy as more lines.
function lineCount(el: HTMLElement) {
  const boxes: DOMRect[] = []
  const range = el.ownerDocument.createRange()
  function collect(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.textContent?.trim()) return
      range.selectNodeContents(node)
      boxes.push(...range.getClientRects())
    } else if (node instanceof Element && node.matches('.katex, .katex-display')) {
      boxes.push(node.getBoundingClientRect())
    } else node.childNodes.forEach(collect)
  }
  collect(el)
  let lines = 0, bottom = -Infinity
  for (const box of boxes) {
    if (!box.width || !box.height) continue
    if (box.top >= bottom) lines++
    bottom = Math.max(bottom, box.bottom)
  }
  return lines
}

function attach(edge: HTMLElement, side: Side, gap: Gap, key: string, render: Render, section: Section) {
  const up = side === 'before'
  const chunks = expanded.get(key) ?? []
  const insert = () => {
    const part = edge.ownerDocument.createElement('div')
    part.className = 'compare-card__context'
    part.dataset.side = side
    if (up) edge.after(part)
    else edge.before(part)
    return part
  }
  // The chat's large virtual scroll offset loses fractional pixels. Keep
  // prepends on whole CSS pixels without fixing their height on reflow.
  const align = (part: HTMLElement) => {
    if (!up) return
    const height = part.getBoundingClientRect().height / measureCssScale(edge)
    const padding = parseFloat(getComputedStyle(part).paddingTop)
    part.style.paddingTop = (padding + Math.round(height) - height) + 'px'
  }
  for (const chunk of chunks) {
    const part = insert()
    part.innerHTML = render(chunk, section.macros)
    align(part)
  }
  const button = edge.ownerDocument.createElement('button')
  button.type = 'button'
  button.className = 'compare-card__more'
  button.dataset.compareMore = side
  if (up) button.dataset.growUp = ''
  button.setAttribute('aria-label', up ? 'Show more before this passage' : 'Show more after this passage')
  button.onclick = () => {
    const part = insert()
    const min = getPref('compare-context-lines')
    let chunk = ''
    do {
      chunk = up ? gap.pieces.pop()! + chunk : chunk + gap.pieces.shift()!
      part.innerHTML = render(chunk, section.macros)
    } while (gap.pieces.length && lineCount(part) < min)
    align(part)
    chunks.push(chunk)
    keep(expanded, key, chunks)
    if (!gap.pieces.length) for (const b of gap.buttons) b.remove()
  }
  gap.buttons.push(button)
  edge.append(button)
}

export function addCompareContext(row: HTMLElement, rowKey: string, render: Render) {
  const edges: HTMLElement[] = []
  let gone = false
  row.querySelectorAll<HTMLElement>('.compare-card[data-compare-passages]').forEach((card, c) => {
    const project = card.dataset.compareProject!
    let passages: (Passage | null)[]
    try { passages = JSON.parse(decodeURIComponent(card.dataset.comparePassages!)) } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof URIError)) throw error
      // Leave the original comparison readable without the invalid context lookup.
      delete card.dataset.comparePassages
      log.warn('chat', 'Invalid compare card data', { project, rowKey, error: String(error) })
      return
    }
    const quotes = card.querySelectorAll<HTMLElement>(':scope > .compare-card__body > blockquote')
    if (quotes.length !== passages.length) return
    const groups = new Map<number, { passage: Passage; first: HTMLElement; last: HTMLElement }>()
    passages.forEach((passage, i) => {
      if (!passage) return
      const group = groups.get(passage.group)
      if (group) group.last = quotes[i]
      else groups.set(passage.group, { passage, first: quotes[i], last: quotes[i] })
    })
    const edge = () => {
      const el = row.ownerDocument.createElement('div')
      el.className = 'compare-card__edge'
      edges.push(el)
      return el
    }
    const entries = [...groups.values()].map(({ passage, first, last }) => {
      const before = edge(), after = edge()
      first.prepend(before)
      last.append(after)
      const key = JSON.stringify([project, passage])
      return { before, after, file: passage.file, key: JSON.stringify([rowKey, c, key]), section: sectionOf(project, passage, key) }
    })
    const fill = (sections: (Section | null)[]) => {
      if (gone) return
      const bySection = new Map<string, number[]>()
      sections.forEach((section, i) => {
        if (!section) return
        const id = JSON.stringify([entries[i].file, section.revision, section.heading])
        if (!bySection.has(id)) bySection.set(id, [])
        bySection.get(id)!.push(i)
      })
      for (const indices of bySection.values()) {
        indices.sort((a, b) => sections[a]!.before.length - sections[b]!.before.length)
        for (let n = 0; n <= indices.length; n++) {
          const left = indices[n - 1], right = indices[n]
          const a = sections[left], b = sections[right]
          const text = b ? b.before.slice(a?.end ?? 0) : a!.after
          const sides: [number, Side][] = []
          if (a) sides.push([left, 'after'])
          if (b) sides.push([right, 'before'])
          const gap: Gap = { pieces: contextPieces(text), buttons: [] }
          for (const [i, side] of sides) {
            const shown = expanded.get(entries[i].key + side)
            if (shown) {
              const count = shown.reduce((sum, chunk) => sum + contextPieces(chunk).length, 0)
              gap.pieces.splice(side === 'before' ? -count : 0, count)
            }
          }
          for (const [i, side] of sides) attach(entries[i][side], side, gap, entries[i].key + side, render, sections[i]!)
          if (!gap.pieces.length) for (const button of gap.buttons) button.remove()
        }
      }
    }
    const sections = entries.map(entry => entry.section)
    if (sections.some(s => s instanceof Promise)) void Promise.all(sections).then(fill)
    else fill(sections as (Section | null)[])
  })
  return () => {
    gone = true
    for (const edge of edges) {
      edge.parentElement?.querySelectorAll(':scope > .compare-card__context').forEach(part => part.remove())
      edge.remove()
    }
  }
}
