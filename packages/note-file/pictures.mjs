// The pictures in a note file: nothing goes along that they don't show, and what
// a friend put in comes back under a name that no picture here has.
import { aroundCode, withPictures } from './outgoing.mjs'
import { nameOf } from './text.mjs'

const TYPES = { png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp', avif: 'avif', 'svg+xml': 'svg' }
/** `{ type, ending, data }` of a picture's `data:` address, or null when it is not one of a picture. */
export function pictureIn(address) {
  const [, type, data] = /^data:image\/([\w+]+)(?:;[\w=-]+)*;base64,([\w+/=\s]*)$/i.exec(address) || []
  return type && Object.hasOwn(TYPES, type.toLowerCase()) ? { type: type.toLowerCase(), ending: TYPES[type.toLowerCase()], data } : null
}

const ascii = (bytes, from, to) => String.fromCharCode(...bytes.subarray(from, to))
const join = parts => { const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { all.set(part, at); at += part.length } return all }

/** Which way up a camera held a photo: 1 to 8, from its Exif. */
function turned(exif) {
  const view = new DataView(exif.buffer, exif.byteOffset, exif.length), little = ascii(exif, 0, 2) === 'II'
  const start = view.getUint32(4, little), count = view.getUint16(start, little)
  for (let n = 0; n < count; n++) if (view.getUint16(start + 2 + 12 * n, little) === 0x112) return view.getUint16(start + 10 + 12 * n, little)
  return 1
}

function jpeg(bytes) {
  const kept = [bytes.subarray(0, 2)], view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  let at = 2, turn = 1
  while (at + 4 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] !== 0xda) {
    const marker = bytes[at + 1], end = at + 2 + view.getUint16(at + 2)
    const exif = marker === 0xe1 && ascii(bytes, at + 4, at + 8) === 'Exif'
    if (exif) try { turn = turned(bytes.subarray(at + 10, end)) } catch { /* as it lies */ }
    // Of what a camera or an editor wrote beside the picture, only how its colors are meant.
    const about = marker === 0xfe || marker === 0xe1 || marker === 0xed || (marker === 0xe2 && ascii(bytes, at + 4, at + 15) !== 'ICC_PROFILE') || (marker >= 0xe3 && marker <= 0xef && marker !== 0xee)
    if (!about) kept.push(bytes.subarray(at, end))
    at = end
  }
  if (turn > 1 && turn < 9) kept.splice(1, 0, Uint8Array.of(0xff, 0xe1, 0, 34, 69, 120, 105, 102, 0, 0, 77, 77, 0, 42, 0, 0, 0, 8, 0, 1, 1, 18, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0, 0, 0, 0, 0))
  // Something a phone put after the end of the picture, as a second one or a film, isn't shown either.
  return join([...kept, bytes.subarray(at, endOfScan(bytes, at))])
}
function endOfScan(bytes, from) {
  for (let at = from; at + 1 < bytes.length; at++) if (bytes[at] === 0xff && bytes[at + 1] === 0xd9) return at + 2
  return bytes.length
}

function png(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), kept = [bytes.subarray(0, 8)]
  for (let at = 8; at + 12 <= bytes.length;) {
    const end = at + 12 + view.getUint32(at), name = ascii(bytes, at + 4, at + 8)
    if (!/^(?:tEXt|zTXt|iTXt|eXIf|tIME)$/.test(name)) kept.push(bytes.subarray(at, end))
    at = name === 'IEND' ? bytes.length : end
  }
  return join(kept)
}

function webp(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length), kept = []
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = view.getUint32(at + 4, true), end = at + 8 + size + size % 2, name = ascii(bytes, at, at + 4)
    if (name === 'VP8X') { const about = bytes.slice(at, end); about[8] &= ~0x0c; kept.push(about) }
    else if (!/^(?:EXIF|XMP )$/.test(name)) kept.push(bytes.subarray(at, end))
    at = end
  }
  const made = join([bytes.slice(0, 12), ...kept])
  new DataView(made.buffer).setUint32(4, made.length - 8, true)
  return made
}

const svg = text => text.replace(/<!--[\s\S]*?-->/g, '').replace(/<metadata\b[\s\S]*?<\/metadata\s*>|<metadata\b[^>]*\/>/gi, '')
  .replace(/<sodipodi:namedview\b(?:[^>]*\/>|[\s\S]*?<\/sodipodi:namedview\s*>)/gi, '')
  .replace(/\s(?:sodipodi|inkscape):[\w-]+=(?:"[^"]*"|'[^']*')/g, '')

/**
 * A picture without what is written in it beside the picture: where a photo was
 * taken, by whom and with what, and the folder a drawing was saved in.
 */
export function bare(bytes, type) {
  try {
    if (type === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8) return jpeg(bytes)
    if (type === 'image/png' && ascii(bytes, 1, 4) === 'PNG') return png(bytes)
    if (type === 'image/webp' && ascii(bytes, 8, 12) === 'WEBP') return webp(bytes)
    if (type === 'image/svg+xml') return new TextEncoder().encode(svg(new TextDecoder().decode(bytes)))
  } catch { /* not what it says it is: below */ }
  return bytes
}

/** The same for a picture's `data:` address; anything else is as it was. */
export function bareAddress(address) {
  const picture = pictureIn(address)
  if (!picture) return address
  let bytes
  try { bytes = Uint8Array.from(atob(picture.data.replace(/\s/g, '')), character => character.charCodeAt(0)) } catch { return address }
  const made = bare(bytes, `image/${picture.type}`)
  let binary = ''
  for (let at = 0; at < made.length; at += 0x8000) binary += String.fromCharCode(...made.subarray(at, at + 0x8000))
  return `data:image/${picture.type};base64,${btoa(binary)}`
}

/** The same for the pictures that are written into a Markdown text itself, but for those in `ours`. */
export const bareInline = (markdown, ours = '') => aroundCode(markdown, text => text.replace(/data:image\/[\w+]+(?:;[\w=-]+)*;base64,[\w+/=]+/gi, address => ours.includes(address) ? address : bareAddress(address)))

const SHAPES = new Set('svg g defs symbol use path rect circle ellipse line polyline polygon text tspan textpath title desc style clippath mask pattern marker lineargradient radialgradient stop image filter fegaussianblur feoffset feblend fecolormatrix feflood fecomposite femerge femergenode'.split(' '))
/** Whether a drawing only draws. Anything this doesn't know is a no. */
export function onlyDraws(text) {
  const plain = text.replace(/^\uFEFF?\s*<\?xml [^<>]*\?>/, '').replace(/<!DOCTYPE [^<>[\]]*>/i, '').replace(/<!--(?:(?!--)[\s\S])*-->/g, '')
    .replace(/(<style\b[^<>]*>)\s*<!\[CDATA\[((?:(?!\]\]>|<)[\s\S])*)\]\]>\s*(?=<\/style>)/g, '$1$2')
  const tag = /<\/?([a-z]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*\/?>/iy
  for (let at = plain.indexOf('<'); at >= 0; at = plain.indexOf('<', tag.lastIndex)) {
    tag.lastIndex = at
    const [, name, attributes] = tag.exec(plain) || []
    if (!name || !SHAPES.has(name.toLowerCase())) return false
    for (const [, key, double, single] of attributes.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (/^on/i.test(key)) return false
      if (/(?:^|:)href$/i.test(key) && !/^(?:#|data:image\/(?:png|jpeg|gif|webp);base64,)/.test(double ?? single)) return false
    }
  }
  return true
}

/** A file's name for a picture that came back: what it was called, what it is, and a name for its bytes, so that no other picture has it. */
function nameFor(name, { ending, data }) {
  const parts = name.split(/[\\/]/).map(part => part.replace(/[^\w.-]+/g, '-').replace(/^[.-]+/, '')).filter(Boolean)
  const stem = (parts.join('/') || 'picture').replace(/\.[a-z0-9]{2,4}$/i, ''), own = nameOf(data.replace(/\s/g, '')).slice(0, 8)
  return `${stem.endsWith(`-${own}`) ? stem : `${stem}-${own}`}.${ending}`
}

/**
 * `{ markdown, pictures }` for a note that came back with pictures in it. One
 * that `known` says is here already keeps its name; any other gets its own, so
 * that no picture takes the place of another that somebody else called the same.
 */
export function withTheirPictures(markdown, theirs, { known }) {
  const names = new Map(), pictures = new Map()
  for (const [name, address] of theirs) {
    const picture = pictureIn(address)
    if (!picture || known(name, address) || withPictures(markdown, new Map([[name, '\uE000']])) === markdown) continue
    const made = nameFor(name, picture)
    names.set(name, made)
    if (!known(made, address)) pictures.set(made, address)
  }
  return { markdown: withPictures(markdown, names), pictures }
}
