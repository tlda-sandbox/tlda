// A note as one file: `name.md.html`. First the Markdown as it was written, in a
// block that a browser doesn't show, and below it the finished page with its
// pictures. So it reads as Markdown in an editor, as a page in anything that
// shows HTML, even without scripts, and in a browser it makes the page again
// when the words no longer match it. Whoever reads only the beginning, as an AI
// that is given the file may, has the whole note.
import { renderNote } from './render.mjs'
import { idIn } from './outgoing.mjs'
import { fileText, noteOf } from './text.mjs'

/** The names of the picture files `markdown` shows that aren't on the web. */
const shownIn = markdown => [...renderNote(markdown).html.matchAll(/<img\b[^>]*? src=(["'])([^"']*)\1/gi)]
  .map(([, , name]) => { try { return decodeURI(name) } catch { return name } }).filter(name => !/^(?:https?:|data:)/i.test(name))

/**
 * The file. `pictures` has each picture's address as `data:`, by its name in
 * the Markdown, and only those it shows go along; `parts` is what `parts.mjs` builds, and
 * `load` is the notebook that it becomes when it is opened, as `loadFrom` gives it, and
 * `tidy` closes whatever HTML the note leaves open, where there is a browser to ask.
 */
export function writeNoteFile({ markdown, pictures = new Map(), diagrams = new Map(), parts, load = null, tidy = html => html }) {
  const missing = shownIn(markdown).filter(name => !pictures.has(name))
  if (missing.length) throw new Error(`The picture ${missing[0]} could not be put into the file.`)
  const plain = renderNote(markdown, { pictures, diagrams, mathFonts: false })
  const math = /<math\b/.test(plain.html)
  const { title, html } = math ? renderNote(markdown, { pictures, diagrams }) : plain
  return fileText({ markdown, title, style: parts.style, page: tidy(html), math: math && parts.math(html), note: lineOf(idIn(markdown)), load })
}

export const lineOf = which => which ? `${which.id}-${which.version}` : ''

// Up to its last line, where somebody wrote the end of a script in it themselves.
const BLOCK = /<script type="text\/markdown" id="note">((?:(?!<main id="page")[\s\S])*)<\/script>\s*<!-- End of the note|<script type="text\/markdown" id="note">([\s\S]*?)<\/script/i
/** Whether this is one of these files: its block is there, whatever was done above it. */
export const isNoteFile = text => BLOCK.test(text) && /<main id="page"/.test(text)

/** What a note file holds: the Markdown, its pictures, and which note and version it was when it went out. */
export function readNoteFile(text) {
  if (!isNoteFile(text)) throw new Error('This is not a note that was downloaded from tlda.')
  const unescape = value => value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  const [, whole, begun] = BLOCK.exec(text), markdown = noteOf(whole ?? begun), pictures = new Map()
  for (const [image] of text.matchAll(/<img\b[^>]*\bdata-name="[^>]*>/gi)) {
    const name = / data-name="([^"]*)"/.exec(image)?.[1], address = / src="(data:[^"]*)"/.exec(image)?.[1]
    if (name && address) pictures.set(unescape(name), address)
  }
  const [, id, version] = /<main id="page"[^>]* data-note="([a-z\d]{4}-[a-z\d]{4})-([a-f\d]{6})"/.exec(text) || []
  // An editor that changed the line ends did so in the whole file, and the note's were as the rest.
  const changed = /^<!DOCTYPE html>[^\n]*\r\n/i.test(text.trimStart())
  return { markdown: changed ? markdown.replace(/\r\n/g, '\n') : markdown, pictures, which: idIn(markdown) || (id ? { id, version } : null) }
}
