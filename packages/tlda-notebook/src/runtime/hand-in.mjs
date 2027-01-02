import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { placeDrawings, placedDrawings } from '../core/drawings.mjs'

// What the page needs to run code or to be edited. A hand-in is only read.
const NOT_HANDED_IN = 'script[data-api-base], script[src$="live-runtime.js"], script[src*="quarto-ojs"], link[href*="quarto-ojs"], script[type^="webr"], script[type="ojs-module-contents"], script[type^="exercise-"], .exercise-cell'
export const HAND_IN_STYLE = `
  .tlda-hand-in pre { white-space: pre-wrap; }
  .tlda-hand-in .nb-line { display: block; }
  .tlda-hand-in .nb-line-number { display: none; }
  .tlda-hand-in img { max-inline-size: 100%; height: auto; }
  .tlda-hand-in .nb-table { overflow-x: auto; }
  .tlda-hand-in table { border-collapse: collapse; margin-block: .5rem; }
  .tlda-hand-in :is(th, td) { padding: .15rem .6rem; border-block-end: 1px solid #ccc; }
  .tlda-hand-in .nb-tok-comment { color: #5e6b73; font-style: italic; }
  .tlda-hand-in .nb-tok-string { color: #20794d; }
  .tlda-hand-in .nb-tok-keyword { color: #003b4f; font-weight: 600; }
  .tlda-hand-in-note { font-style: italic; }
`

/** Every file the posted page shows itself with, by its place in the hand-in. */
async function pageFiles(page, address, root, have) {
  const files = {}
  const seen = new Set()
  const waiting = []
  const want = (reference, from) => {
    if (!reference || /^(?:data|blob|mailto|javascript):|^#/i.test(reference)) return
    const url = new URL(reference, from)
    if (!url.href.startsWith(root)) return
    const path = decodeURIComponent(url.pathname.slice(new URL(root).pathname.length))
    if (!path || path.endsWith('/') || seen.has(path) || have[path]) return
    seen.add(path)
    waiting.push({ path, url })
  }
  for (const node of page.querySelectorAll('link[rel~="stylesheet"][href], script[src], img[src], source[src], audio[src], video[src]')) {
    want(node.getAttribute('href') || node.getAttribute('src'), address)
  }
  const work = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const response = await fetch(next.url, { credentials: 'same-origin' })
      // The page is handed in as it is posted: what it lacks there it lacks here.
      if (response.status === 404) continue
      if (!response.ok) throw new Error(`Part of the homework page could not be read (HTTP ${response.status}).`)
      files[next.path] = new Uint8Array(await response.arrayBuffer())
      if (/\.css$/i.test(next.path)) {
        for (const [, , reference] of new TextDecoder().decode(files[next.path]).matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/g)) want(reference, next.url)
      }
    }
  }
  while (waiting.length) await Promise.all(Array.from({ length: 6 }, work))
  return files
}

const plainPath = path => { try { return decodeURI(path) } catch { return path } }

/** An answer as it reads on the page, without what is there only to edit it. */
export function settle(answer) {
  answer.querySelectorAll('button, .nb-ui').forEach(node => node.remove())
  // The browser draws MathML by itself; the other copy KaTeX makes needs its fonts and styles.
  for (const formula of answer.querySelectorAll('.katex')) {
    const math = formula.querySelector('math')
    if (math) (formula.closest('.katex-display') || formula).replaceWith(math)
  }
  for (const image of answer.querySelectorAll('img[data-nb-image]')) image.setAttribute('src', image.dataset.nbImage)
  for (const card of answer.querySelectorAll('[data-nb-pdf]')) {
    const embed = document.createElement('embed')
    Object.entries({ src: encodeURI(plainPath(card.dataset.nbPdf)), type: 'application/pdf', width: '100%', height: '600' })
      .forEach(([name, value]) => embed.setAttribute(name, value))
    card.replaceWith(embed)
  }
  return answer
}

/**
 * The hand-in: the homework page as posted with this student's answers in its
 * boxes, beside their document and their own files. `answers` holds each
 * question's rendered answer and `own` the ZIP of what the student wrote.
 * With `answersOnly` it is without what the page shows itself with, to look at
 * here. `late` has handwriting that did not reach that ZIP in time, and that
 * `answers` already show: question → its picture, or null where it was erased.
 */
export async function buildHandIn({ answers, own, late = new Map(), answersOnly = false }) {
  const address = new URL(location.pathname, location.origin)
  const root = address.href.slice(0, address.href.indexOf('/draft/page/') + '/draft/page/'.length)
  const pagePath = decodeURIComponent(address.href.slice(root.length))
  const folder = pagePath.includes('/') ? pagePath.slice(0, pagePath.lastIndexOf('/') + 1) : ''
  const response = await fetch(address, { credentials: 'same-origin', cache: 'no-store' })
  if (!response.ok) throw new Error(`The homework page could not be read (HTTP ${response.status}).`)
  const page = new DOMParser().parseFromString(await response.text(), 'text/html')

  page.querySelectorAll(NOT_HANDED_IN).forEach(node => node.remove())
  for (const [question, answer] of answers) {
    const box = page.getElementById(`ans-${question}`)
    if (!box) throw new Error(`The homework page has no box for ${question}. Reload it and try again.`)
    const body = box.querySelector('.callout-body') || box
    const filled = page.importNode(settle(answer), true)
    filled.className = 'tlda-hand-in'
    body.replaceChildren(filled)
    // A box posted folded away would hide the answer from whoever marks it.
    box.querySelectorAll('.callout-collapse.collapse').forEach(node => node.classList.add('show'))
  }
  const style = page.createElement('style')
  style.textContent = HAND_IN_STYLE
  page.head.append(style)

  const files = {}
  for (const [name, bytes] of Object.entries(unzipSync(own))) {
    if (!name.endsWith('/')) files[folder + name.slice(name.indexOf('/') + 1)] = bytes
  }
  // Their document says the same as the page.
  for (const name of late.size ? Object.keys(files).filter(name => name.endsWith('.qmd')) : []) {
    const before = strFromU8(files[name]), after = placeDrawings(before, new Map([...late].map(([id, made]) => [id, made && made.path])))
    if (after === before) continue
    files[name] = strToU8(after)
    for (const path of placedDrawings(before).values()) if (!after.includes(`(${path})`)) delete files[folder + path]
  }
  for (const made of late.values()) if (made) files[folder + made.path] = strToU8(made.svg)
  if (!answersOnly) Object.assign(files, await pageFiles(page, address, root, files))
  files[pagePath] = strToU8(`<!DOCTYPE html>\n${page.documentElement.outerHTML}`)
  return { pagePath, files, bytes: answersOnly ? null : zipSync(files) }
}
