// A note as one file: `name.md.html`. First the Markdown as it was written, in a
// block that a browser doesn't show, and below it the finished page with its
// pictures. So it reads as Markdown in an editor, as a page in anything that
// shows HTML, even without scripts, and in a browser it makes the page again
// when the words no longer match it. Whoever reads only the beginning, as an AI
// that is given the file may, has the whole note.
import { deflateSync, inflateSync, strFromU8, strToU8 } from 'fflate'
import { renderNote } from './render.mjs'
import { AFTER, BEFORE, escapeHtml, hide, nameOf, noteOf } from './text.mjs'

export function toBase64(bytes) {
  let binary = ''
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(binary)
}
export const fromBase64 = text => Uint8Array.from(atob(text), character => character.charCodeAt(0))

/** The names of the picture files `markdown` shows that aren't on the web. */
const shownIn = markdown => [...renderNote(markdown).html.matchAll(/<img\b[^>]*? src=(["'])([^"']*)\1/gi)]
  .map(([, , name]) => { try { return decodeURI(name) } catch { return name } }).filter(name => !/^(?:https?:|data:)/i.test(name))

/**
 * The file. `pictures` has each picture's address as `data:`, by its name in
 * the Markdown; `start` is the text this began as, which goes along so that what
 * comes back can be shown as changes; `parts` is what `parts.mjs` builds, and
 * `tidy` closes whatever HTML the note leaves open, where there is a browser to ask.
 */
export function writeNoteFile({ markdown, start = markdown, pictures = new Map(), diagrams = new Map(), parts, tidy = html => html }) {
  const missing = shownIn(markdown).filter(name => !pictures.has(name))
  if (missing.length) throw new Error(`The picture ${missing[0]} could not be put into the file.`)
  const plain = renderNote(markdown, { pictures, diagrams, mathFonts: false })
  const math = /<math\b/.test(plain.html)
  const { title, html } = math ? renderNote(markdown, { pictures, diagrams }) : plain
  return `${BEFORE}
${hide(markdown)}
${AFTER}
<title>${escapeHtml(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>${parts.style}</style>
<main id="page" data-of="${nameOf(markdown)}">
${tidy(html)}</main>
${math ? `<style id="math">${parts.math(html)}</style>\n` : ''}<script type="text/plain" id="start">${toBase64(deflateSync(strToU8(start), { level: 9 }))}</script>
<script type="text/plain" id="maker">${parts.maker}</script>
<script>${parts.opener}</script>
`
}

const BLOCK = /<script type="text\/markdown" id="note">([\s\S]*?)<\/script/i
/** Whether this is one of these files: its block is there, whatever was done above it. */
export const isNoteFile = text => BLOCK.test(text) && /<main id="page"/.test(text)

/** What a note file holds: the Markdown, its pictures, and the text it began as. */
export function readNoteFile(text) {
  if (!isNoteFile(text)) throw new Error('This is not a note that was downloaded from tlda.')
  const unescape = value => value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  const markdown = noteOf(BLOCK.exec(text)[1]), pictures = new Map()
  for (const [image] of text.matchAll(/<img\b[^>]*\bdata-name="[^>]*>/gi)) {
    const name = / data-name="([^"]*)"/.exec(image)?.[1], address = / src="(data:[^"]*)"/.exec(image)?.[1]
    if (name && address) pictures.set(unescape(name), address)
  }
  const begun = /<script type="text\/plain" id="start">([^<]*)<\/script>/.exec(text)
  const start = begun ? strFromU8(inflateSync(fromBase64(begun[1].trim()))) : null
  return { markdown: start === null ? markdown : markdown.replace(/\r\n/g, start.includes('\r\n') ? '\r\n' : '\n'), pictures, start }
}
