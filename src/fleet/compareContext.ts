/**
 * The passage in a compare() card can be read where it would go: it opens on
 * the change, as big as it always was, and scrolls to the rest of the section
 * above and below.
 *
 * What the card showed goes on setting its size, unseen, and the scrolling text
 * lies over it. So a card is as tall before its section arrives as after, and
 * one whose section can't be had stays as it was.
 */
import { STORE_HTTP } from '../activeConfig'
import { log } from '../logger'
import { attachCardWheel } from './cardWheel'

interface Passage { file: string; line: number; slot: string | null; option: string | null; shown: string[] }
interface Section { before: string; after: string; macros?: Record<string, string> }

const KEPT = 200
const sections = new Map<string, Promise<Section | null> | Section | null>()
/** How far from its change the reader left each passage: a chat's rows come and go as it scrolls. */
const places = new Map<string, number>()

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

function surround(quote: HTMLElement, { before, after, macros }: Section, key: string, render: (markdown: string, macros?: Record<string, string>) => string) {
  const doc = quote.ownerDocument, part = (name: string) => { const el = doc.createElement('div'); el.className = `compare-card__${name}`; return el }
  const size = part('size'), scroll = part('scroll'), change = part('change')
  size.append(...[...quote.childNodes].map(node => node.cloneNode(true)))
  size.setAttribute('aria-hidden', 'true')
  change.append(...quote.childNodes)
  const beside = (markdown: string, apart: boolean) => {
    const el = part('around')
    el.innerHTML = render(markdown, macros)
    if (apart) el.dataset.apart = ''
    return el
  }
  if (before.trim()) scroll.append(beside(before, /\n\s*\n\s*$/.test(before)))
  scroll.append(change)
  if (after.trim()) scroll.append(beside(after, /^\s*\n\s*\n/.test(after)))
  quote.classList.add('compare-card__passage')
  quote.replaceChildren(size, scroll)
  const start = () => change.offsetTop - parseFloat(doc.defaultView!.getComputedStyle(scroll).paddingTop)
  const settle = () => { scroll.scrollTop = start() + (places.get(key) ?? 0) }
  settle()
  // Type that arrives later, or a chat made wider, moves the change: go with it.
  let width = scroll.clientWidth, top = start()
  const resized = new ResizeObserver(() => {
    if (scroll.clientWidth === width && start() === top) return
    width = scroll.clientWidth
    top = start()
    settle()
  })
  for (const el of scroll.children) resized.observe(el)
  scroll.addEventListener('scroll', () => { if (start() === top) keep(places, key, scroll.scrollTop - top) }, { passive: true })
  const detach = attachCardWheel(scroll)
  return () => { resized.disconnect(); detach(); quote.classList.remove('compare-card__passage'); quote.replaceChildren(...change.childNodes) }
}

/** Gives the passages of a row's compare() cards the sections around them. Returns what undoes the listening. */
export function addCompareContext(row: HTMLElement, rowKey: string, render: (markdown: string, macros?: Record<string, string>) => string) {
  const undo: (() => void)[] = []
  let gone = false
  row.querySelectorAll<HTMLElement>('.compare-card[data-compare-passages]').forEach((card, c) => {
    const project = card.dataset.compareProject!
    let passages: (Passage | null)[]
    try { passages = JSON.parse(decodeURIComponent(card.dataset.comparePassages!)) } catch { return }
    const quotes = card.querySelectorAll<HTMLElement>(':scope > .compare-card__body > blockquote')
    if (quotes.length !== passages.length) return
    passages.forEach((passage, i) => {
      if (!passage) return
      const key = JSON.stringify([project, passage]), place = JSON.stringify([rowKey, c, i])
      const add = (section: Section | null) => {
        if (section && !gone && (section.before.trim() || section.after.trim())) undo.push(surround(quotes[i], section, place, render))
      }
      const section = sectionOf(project, passage, key)
      if (section instanceof Promise) void section.then(add)
      else add(section)
    })
  })
  return () => { gone = true; for (const stop of undo) stop() }
}
