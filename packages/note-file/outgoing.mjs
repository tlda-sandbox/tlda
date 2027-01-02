// What a note says to somebody who isn't on tlda. Comments stay out, and a link
// that only works here becomes its words. The same note always gives the same
// text, so what comes back can be held against it and the rest put back.
import { bareAddress } from './pictures.mjs'
import { FRONTMATTER } from './render.mjs'
import { nameOf } from './text.mjs'

const AS_IS = /^(?:https?:|mailto:|tel:|data:|#)/i
// Names that only mean something on somebody's own network.
const OWN = /^(?:localhost|[^.]+|.*\.(?:local|lan|internal|ts\.net|home\.arpa)|(?:10|127)\..*|192\.168\..*|172\.(?:1[6-9]|2\d|3[01])\..*|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\..*|\[.*\])$/i
// Where somebody's own files are, which says who they are.
const HOME = /(?<![\w.~/-])(?:\/(?:Users|home)\/[\w.-]+|\/root)(?=\/|\b)/g
const PATH = new RegExp(`${HOME.source}(?:\\/[\\w.@+-]+)*\\/([\\w.@+-]+)`, 'g')

/** Whether an address works for anybody. `own` are the hosts of this tlda. */
export function worksAnywhere(address, own = []) {
  if (!AS_IS.test(address)) return false
  if (!/^https?:/i.test(address)) return true
  try { const { hostname } = new URL(address); return !OWN.test(hostname) && !own.includes(hostname) } catch { return false }
}

/** A picture's name in the file: its own, short, and no other picture's. */
function shortName(address, taken) {
  let leaf = address.split(/[?#]/)[0]
  const path = /[?&]path=([^&#]+)/.exec(address)?.[1]
  if (path) leaf = path
  try { leaf = decodeURIComponent(leaf) } catch { /* as it is */ }
  leaf = leaf.split(/[\\/]/).pop().toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'picture'
  const [, stem, type = ''] = /^(.*?)(\.[a-z0-9]{2,4})?$/.exec(leaf)
  let name = `${stem.slice(0, 40)}${type}`
  for (let n = 2; taken.has(name); n++) name = `${stem.slice(0, 40)}-${n}${type}`
  taken.add(name)
  return name
}

// A block between ``` or ~~~ lines, and code in a line.
const CODE = /^([ \t>]*)(`{3,}|~{3,})[^\n]*\n(?:[\s\S]*?\n)??[ \t>]*\2[`~]*[ \t]*$|(?<![`\\])(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\3(?!`)/gm

/** `change` what is outside code, and `inCode` what is in it. */
export function aroundCode(text, change, inCode = code => code) {
  const kept = []
  const masked = text.replace(CODE, code => `\uE010${kept.push(inCode(code)) - 1}\uE011`)
  return change(masked).replace(/\uE010(\d+)\uE011/g, (_, at) => kept[at])
}

/**
 * `{ markdown, pictures }`: the note as it goes out, and where each picture in
 * it is to be read, by the name it has there. `id`, and which version this is, is a line in its front
 * matter, which is where somebody else's editor or AI is likeliest to leave it.
 */
export function outgoing(note, { id, own = [] } = {}) {
  const front = FRONTMATTER.exec(note)?.[0] || ''
  // Of the front matter only what a reader has a use for.
  const kept = front.split(/\r?\n/).filter(line => /^(?:title|subtitle|date):/i.test(line))
  const pictures = new Map(), names = new Map(), taken = new Set()
  // One on the web too: who has the file shouldn't need a connection, nor be seen opening it.
  const named = address => {
    if (/^data:/i.test(address)) return bareAddress(address)
    if (!names.has(address)) { names.set(address, shortName(address, taken)); pictures.set(names.get(address), address) }
    return names.get(address)
  }
  const link = (words, address) => worksAnywhere(address, own) ? null : words
  const target = /(?:<([^<>\n]*)>|([^\s()]*(?:\([^\s()]*\)[^\s()]*)*))/.source, title = /((?:\s+(?:"[^"\n]*"|'[^'\n]*'))?)\s*/.source
  const plain = text => text
    .replace(/^[ \t]*<!--[\s\S]*?-->[ \t]*\r?\n(?:[ \t]*\r?\n)?/gm, '').replace(/<!--[\s\S]*?-->/g, '')
    .replace(new RegExp(`!\\[([^\\]]*)\\]\\(\\s*${target}${title}\\)`, 'g'), (_, words, angled, bare, more) => `![${words}](${named(angled ?? bare)}${more})`)
    .replace(/(<img\b[^>]*?\bsrc=)(["'])(.*?)\2/gi, (_, before, quote, address) => `${before}${quote}${named(address)}${quote}`)
    .replace(new RegExp(`(?<!!)\\[((?:!\\[[^\\]]*\\]\\([^)]*\\)|[^\\[\\]])*)\\]\\(\\s*${target}${title}\\)`, 'g'), (all, words, angled, bare) => link(words, angled ?? bare) ?? all)
    .replace(/<a\b[^>]*?\bhref=(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi, (all, _quote, address, words) => link(words, address) ?? all)
    // [words][name], with the addresses listed elsewhere.
    .replace(/^ {0,3}\[([^\]^]+)\]:[ \t]*<?([^\s>]+)>?.*(?:\r?\n|$)/gm, (all, name, address) => worksAnywhere(address, own) ? all : (gone.add(name.toLowerCase()), ''))
    .replace(/(?<!!)\[([^\]]+)\](?:\[([^\]]*)\])?(?![(:])/g, (all, words, name) => gone.has((name || words).toLowerCase()) ? words : all)
    .replace(/<?\bhttps?:\/\/[^\s<>)\]"']*[^\s<>)\]"'.,;:!?]>?/g, all => worksAnywhere(all.replace(/^<|>$/g, ''), own) ? all : '(a page in tlda)')
    .replace(/<?\b(?:texsync|file|tlda):\/\/[^\s<>)\]]+>?/g, '(a file in tlda)')
    // A path on somebody's own machine is the name of a file to anybody else.
    .replace(PATH, '$1')
  const gone = new Set()
  const inCode = code => /^[ \t>]*(?:```|~~~)/.test(code) ? code.replace(HOME, '~')
    : code.replace(PATH, '$1')
  const body = aroundCode(note.slice(front.length), plain, inCode)
  const end = /\r\n/.test(note) ? '\r\n' : '\n'
  const text = head => (head.length ? ['---', ...head, '---', ''].join(end) : '') + (front || !head.length ? '' : end) + body
  return { markdown: text([...kept, ...(id ? [`note: ${id}-${nameOf(text(kept)).slice(0, 6)}`] : [])]), pictures }
}

/** `markdown` with its pictures shown from `addresses`, by the names they have in it. */
export const withPictures = (markdown, addresses) => aroundCode(markdown, text => text
  .replace(/(!\[[^\]]*\]\(\s*<?)([^\s<>)]+)/g, (all, before, name) => addresses.has(name) ? before + addresses.get(name) : all)
  .replace(/(<img\b[^>]*?\bsrc=)(["'])(.*?)\2/gi, (all, before, quote, name) => addresses.has(name) ? before + quote + addresses.get(name) + quote : all))

/** `markdown` with what is said about those pictures, in place of them. */
export const withoutPictures = (markdown, names) => aroundCode(markdown, text => text
  .replace(/!\[([^\]]*)\]\(\s*<?([^\s<>)]+)>?[^)]*\)/g, (all, words, name) => names.has(name) ? words : all)
  .replace(/<img\b[^>]*?\bsrc=(["'])(.*?)\1[^>]*>/gi, (all, _quote, name) => names.has(name) ? /\balt=(["'])(.*?)\1/i.exec(all)?.[2] || '' : all))

/** A note's ID, from where its source is: the same each time, and no telling where that is from it. */
export async function noteId(address) {
  const place = new URL(address, 'http://tlda.invalid'), path = `${decodeURIComponent(place.pathname)}?${place.searchParams.get('path') || ''}`
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`note\0${path}`)))
  const letters = '23456789abcdefghjkmnpqrstuvwxyz'
  return [...hash.slice(0, 8)].map(byte => letters[byte % letters.length]).join('').replace(/^(.{4})/, '$1-')
}

/** Which note a text is from, and which version of it, when its line is still there. */
export const idIn = markdown => {
  const [, id, version] = /^note:[ \t]*([a-z\d]{4}-[a-z\d]{4})-([a-f\d]{6})[ \t]*$/m.exec(FRONTMATTER.exec(markdown.trimStart())?.[0] || '') || []
  return id ? { id, version } : null
}

/** What in `markdown` may still only mean something here, to show whoever sends it. */
export const leftOver = markdown => [...new Set([
  ...markdown.match(/\b(?:fleet:[\w-]+|[\w-]+(?:\.[\w-]+)*\.(?:ts\.net|local))\b/g) || [],
  ...markdown.match(/(?<![\w.~/-])\/(?:Users|home|root|private|var\/folders)\/\S*/g) || [],
])]
