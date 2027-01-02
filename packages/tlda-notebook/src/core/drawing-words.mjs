// Ink on typed words. A stroke that crosses out a line or circles a term says
// nothing without what it is on, so it carries those words as they stood under
// it: `words`, in the pixels of the page, from the top left of the paragraph
// they begin in (`keys`, one for each paragraph, with how far down it begins).
import { escXml, num, SAFE_RASTER_DATA_URL_RE, shortContentHash } from '../../../../shared/svg-markup.mjs'

const GAP = 12
const numbers = (list, length) => Array.isArray(list) && list.length === length && list.every(Number.isFinite)
const FAMILY = /^[\w -]{1,60}$/
const PATH = /^[\d\sMLHVCSQTAZmlhvcsqtaz.,+-]{1,20000}$/

/** What a paragraph is known by, on every device: its source, and which of those that read the same it is. */
export function wordKeys(sources) {
  const seen = new Map()
  return sources.map(source => {
    const key = shortContentHash(source.trim())
    seen.set(key, (seen.get(key) || 0) + 1)
    return seen.get(key) > 1 ? `${key}-${seen.get(key)}` : key
  })
}

/**
 * Where a paragraph is that was `keys[index]`, in a text that may have been
 * changed since; -1 when it is gone. `said` is what it said, and `texts` what
 * the paragraphs say now: nothing, for a plot.
 */
export function findWords(keys, index, now, said = '', texts = []) {
  const exact = now.indexOf(keys[index])
  if (exact >= 0) return exact
  // It was written over: it is one of the new ones between its old neighbours.
  const near = (step, edge) => {
    for (let at = index + step; at >= 0 && at < keys.length; at += step) if (now.includes(keys[at])) return [now.indexOf(keys[at]), at]
    return edge
  }
  const [from, before] = near(-1, [-1, -1]), [to] = near(1, [now.length])
  const places = now.flatMap((key, at) => at > from && at < to && !keys.includes(key) ? [at] : [])
  const split = text => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
  const had = split(said), alike = at => [...split(texts[at] || '')].filter(word => had.has(word)).length
  const [best] = [...places].sort((a, b) => alike(b) - alike(a) || a - b)
  // Ink stays with words that are still partly its own, and not with others.
  if (best === undefined || had.size) return best !== undefined && alike(best) ? best : -1
  const same = from + index - before
  return places.includes(same) && !split(texts[same] || '').size ? same : -1
}

const wellFormed = words => words && Number.isFinite(words.w) && Number.isFinite(words.h) && Array.isArray(words.keys) && words.keys.length > 0
  && words.keys.every(entry => Array.isArray(entry) && typeof entry[0] === 'string' && Number.isFinite(entry[1])) && Array.isArray(words.runs)

/** The words a stroke is on, when it says so in a form that can be drawn. */
export const onWords = at => {
  const on = at?.on
  return on && typeof on.key === 'string' && Number.isFinite(on.x) && Number.isFinite(on.y) && wellFormed(on.words) ? on : null
}

/** How far to the right a piece of text or a line goes. */
const reach = ({ x, w, r, k }) => { const [from, , long] = r || k || [x, 0, w]; return Number.isFinite(from + long) ? from + long : 0 }

function drawRun(run, pictures) {
  // A plot or a photo, kept once beside the strokes, however many are on it.
  if (numbers([run.x, run.y, run.w, run.h], 4) && typeof run.a === 'string') {
    const data = pictures.get(run.a)
    return SAFE_RASTER_DATA_URL_RE.test(data || '') ? `<image x="${num(run.x)}" y="${num(run.y)}" width="${num(run.w)}" height="${num(run.h)}" preserveAspectRatio="none" href="${data}"/>` : ''
  }
  if (numbers(run.r, 4)) return `<rect x="${num(run.r[0])}" y="${num(run.r[1])}" width="${num(run.r[2])}" height="${num(Math.max(run.r[3], 0.6))}"/>`
  // A root's bar is drawn far longer than it is, and cut off where it ends.
  if (numbers(run.m, 6) && numbers(run.k, 4) && typeof run.p === 'string' && PATH.test(run.p)) {
    const [x, y, w, h] = run.k.map(num)
    return `<svg x="${x}" y="${y}" width="${w}" height="${h}" viewBox="${x} ${y} ${w} ${h}"><path transform="matrix(${run.m.join(' ')})" d="${run.p}"/></svg>`
  }
  if (typeof run.t !== 'string' || !numbers([run.x, run.y, run.w, run.s], 4) || !FAMILY.test(run.f || '')) return ''
  const generic = /mono|courier|consol|menlo/i.test(run.f) ? 'monospace' : /^KaTeX|serif|times|georgia/i.test(run.f) && !/sans/i.test(run.f) ? 'serif' : 'sans-serif'
  return `<text x="${num(run.x)}" y="${num(run.y)}" font-family="'${run.f}', ${generic}" font-size="${num(run.s)}"${run.b ? ' font-weight="700"' : ''}${run.i ? ' font-style="italic"' : ''}`
    + `${run.t.length > 1 ? ` textLength="${num(run.w)}" lengthAdjust="spacingAndGlyphs"` : ''}>${escXml(run.t)}</text>`
}

/**
 * Where an answer's strokes go in its picture: those on words with the words,
 * in the order they come in the answer, and the others below. `pictures` has
 * the plots and photos that ink is on, by their ids.
 */
export function layOut(strokes, pictures = new Map()) {
  const groups = []
  const on = strokes.map(stroke => ({ stroke, on: onWords(stroke.at) })).filter(({ on }) => on)
    // The newest reading of the most paragraphs holds the others.
    .sort((a, b) => b.on.words.keys.length - a.on.words.keys.length || (b.on.at || 0) - (a.on.at || 0) || (a.stroke.id < b.stroke.id ? -1 : 1))
  const loose = strokes.filter(stroke => !onWords(stroke.at))
  for (const { stroke, on: { key, x, y, n = 0, words } } of on) {
    let group = groups.find(({ words: { keys } }) => keys.some(([held]) => held === key))
    if (!group) groups.push(group = { words, n, strokes: [] })
    group.strokes.push({ stroke, x, y: y + group.words.keys.find(([held]) => held === key)[1] })
  }
  groups.sort((a, b) => a.n - b.n)
  // Somebody reading down the answer has just read these words without the ink.
  let top = groups.length ? 30 : 0
  const markup = groups.length ? ['<text x="0" y="14" font-family="sans-serif" font-size="13" fill="#5c6078">With handwriting:</text>'] : [], placed = []
  for (const { words, strokes: own } of groups) {
    // Ink that reaches over the top of its words needs room there.
    const over = Math.max(0, ...own.map(({ stroke, y }) => -(y + (stroke.reach?.top ?? 0))))
    const under = Math.max(words.h, ...own.map(({ stroke, y }) => y + (stroke.reach?.bottom ?? 0)))
    top += over
    markup.push(`<g transform="translate(0 ${num(top)})" fill="#1f2328">${words.runs.map(run => drawRun(run, pictures)).join('')}</g>`)
    for (const { stroke, x, y } of own) placed.push({ stroke, x, y: y + top })
    top += under + GAP
  }
  return { placed, loose, markup: markup.join(''), // A formula longer than its line is there to its end.
    width: Math.max(120, ...groups.flatMap(({ words }) => [words.w, ...words.runs.map(reach)])), height: top }
}

/** The typesetting fonts a picture's words are in, for whoever stores it to put inside. */
export const mathFonts = svg => [...new Set([...svg.matchAll(/<text [^>]*?font-family="'(KaTeX_\w+)', serif"[^>]*?>/g)]
  .map(([text, family]) => `${family}|${/font-weight="700"/.test(text) ? 'Bold' : ''}${/font-style="italic"/.test(text) ? 'Italic' : ''}`))]
