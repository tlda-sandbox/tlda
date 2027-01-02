// Which typed words a stroke is on, and how they stand on this page, for the
// picture that the stroke is handed in with. See `core/drawing-words.mjs`.

import { shortContentHash } from '../../../../shared/svg-markup.mjs'

const SKIP = '.katex-mathml, .nb-ui, script, style, [hidden]'
const round = value => Math.round(value * 10) / 10

/** The lines of text under `node`: one box for each stretch of text on a line. */
function lineBoxes(node) {
  const range = node.ownerDocument.createRange()
  return textNodes(node).flatMap(text => { range.selectNodeContents(text); return [...range.getClientRects()] }).filter(({ width, height }) => width > 0.5 && height > 0.5)
}

function textNodes(node) {
  const found = [], walker = node.ownerDocument.createTreeWalker(node, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) if (walker.currentNode.data.trim() && !walker.currentNode.parentElement.closest(SKIP)) found.push(walker.currentNode)
  return found
}

const picturesIn = node => [...node.querySelectorAll('img')].filter(image => image.complete && image.naturalWidth && !/-drawing-/.test(image.dataset.nbImage || '') && image.getBoundingClientRect().width > 1)

/** Whether ink on `box` is on words, over them or as a line drawn just under, or on a plot or a photo. */
export function touches(box, node) {
  const onPicture = picturesIn(node).some(image => {
    const at = image.getBoundingClientRect()
    const [wide, tall] = [Math.min(box.x + box.w, at.right) - Math.max(box.x, at.left), Math.min(box.y + box.h, at.bottom) - Math.max(box.y, at.top)]
    return wide > 0 && tall > 0 && wide * tall >= 0.3 * box.w * box.h
  })
  return onPicture || lineBoxes(node).some(line => {
    const wide = Math.min(box.x + box.w, line.right) - Math.max(box.x, line.left)
    const tall = Math.min(box.y + box.h, line.bottom + 4) - Math.max(box.y, line.top)
    return wide > 0 && tall > 0 && tall >= Math.min(box.h * 0.5, line.height * 0.3)
  })
}

/** A picture as it is shown, no bigger than it needs to be to look right on a sharp screen. */
function copyPicture(image, width) {
  const scale = Math.min(1, (2 * width) / image.naturalWidth, 1600 / Math.max(image.naturalWidth, image.naturalHeight))
  const vector = /^data:image\/svg|\.svg(?:[?#]|$)/i.test(image.currentSrc || image.src), by = vector ? (2 * width) / image.naturalWidth : scale
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(image.naturalWidth * by)), height: Math.max(1, Math.round(image.naturalHeight * by)) })
  canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height)
  return vector || /\.png(?:[?#]|$)|^data:image\/png/i.test(image.currentSrc || image.src) ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.82)
}

let measure = null
function baseline(rect, style) {
  measure ||= document.createElement('canvas').getContext('2d')
  measure.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
  const { fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = measure.measureText('x')
  return rect.top + (rect.height - up - down) / 2 + up
}

/** What is drawn in `nodes`, from the top left of the first, each length `scale` times as long. */
export function readWords(nodes, keys, scale) {
  const corner = nodes[0].getBoundingClientRect(), last = nodes.at(-1).getBoundingClientRect()
  const X = x => round((x - corner.left) * scale), Y = y => round((y - corner.top) * scale), L = length => round(length * scale)
  const runs = [], pictures = {}
  for (const node of nodes) {
    for (const image of picturesIn(node)) {
      const at = image.getBoundingClientRect()
      let data
      // One the browser will not let be copied stays out, and its ink is by itself.
      try { data = copyPicture(image, at.width) } catch { continue }
      const id = `asset:homework-${shortContentHash(data)}`
      pictures[id] = data
      runs.push({ a: id, x: X(at.left), y: Y(at.top), w: L(at.width), h: L(at.height) })
    }
    const range = node.ownerDocument.createRange()
    for (const text of textNodes(node)) {
      const style = getComputedStyle(text.parentElement)
      if (style.visibility === 'hidden' || Number(style.opacity) === 0) continue
      const common = {
        f: style.fontFamily.split(',')[0].replace(/["']/g, '').trim().replace(/[^\w -]/g, '') || 'serif', s: L(parseFloat(style.fontSize)),
        ...(Number(style.fontWeight) >= 600 ? { b: 1 } : {}), ...(style.fontStyle === 'italic' ? { i: 1 } : {}),
      }
      let run = null
      for (const { 0: word, index } of text.data.matchAll(/\S+/g)) {
        range.setStart(text, index)
        range.setEnd(text, index + word.length)
        const rect = range.getClientRects()[0]
        if (!rect?.width) continue
        if (run && Math.abs(run.top - rect.top) < 1) { run.t += ` ${word}`; run.w = L(rect.right - run.left); continue }
        run = { ...common, t: word, x: X(rect.left), y: Y(baseline(rect, style)), w: L(rect.width) }
        Object.defineProperties(run, { top: { value: rect.top }, left: { value: rect.left } })
        runs.push(run)
      }
    }
    // The marks in front of a list, which are not text.
    for (const item of node.querySelectorAll('li')) {
      const list = item.parentElement, style = getComputedStyle(item), rect = item.getBoundingClientRect(), size = parseFloat(style.fontSize)
      const mark = list.tagName === 'OL' ? `${(list.start || 1) + [...list.children].indexOf(item)}.` : '•'
      const first = lineBoxes(item)[0]
      if (first) runs.push({ f: 'sans-serif', s: L(size), t: mark, x: X(rect.left - size * (mark === '•' ? 1 : 1.4)), y: Y(baseline(first, style)), w: L(size * (mark === '•' ? 0.4 : 0.9)) })
    }
    // The lines of fractions, and the signs that grow with what is under them.
    for (const line of node.querySelectorAll('.katex-html :is(.frac-line, .overline-line, .underline-line)')) {
      const rect = line.getBoundingClientRect(), thick = parseFloat(getComputedStyle(line).borderBottomWidth) || 1
      runs.push({ r: [X(rect.left), Y(rect.bottom - thick), L(rect.width), L(thick)] })
    }
    for (const svg of node.querySelectorAll('.katex-html svg')) {
      const clip = svg.getBoundingClientRect()
      for (const path of svg.querySelectorAll('path')) {
        const m = path.getScreenCTM(), d = path.getAttribute('d')
        if (!m || !d) continue
        runs.push({ m: [m.a * scale, m.b * scale, m.c * scale, m.d * scale, (m.e - corner.left) * scale, (m.f - corner.top) * scale].map(value => Math.round(value * 1e5) / 1e5),
          p: d.replace(/\s+/g, ' '), k: [X(clip.left), Y(clip.top), L(clip.width), L(clip.height)] })
      }
    }
  }
  return { w: L(Math.max(...nodes.map(node => node.getBoundingClientRect().right)) - corner.left), h: L(last.bottom - corner.top),
    keys: nodes.map((node, index) => [keys[index], L(node.getBoundingClientRect().top - corner.top)]), runs, pictures }
}
