import { appendToken } from '../authToken'
import { DATABASE_HTTP, NOTE_NOTEBOOK } from '../activeConfig'
import { bytesToBase64 } from './standaloneHtmlExport'
import { writeNoteFile } from '../../packages/note-file/file.mjs'
import { withMath } from '../../packages/note-file/fonts.mjs'
import { bare } from '../../packages/note-file/pictures.mjs'
import { leftOver, noteId, outgoing, withoutPictures } from '../../packages/note-file/outgoing.mjs'

/**
 * A Markdown note as one file for somebody who isn't on tlda. `from` is where
 * its source was read, and `shownAt` the page it is shown on, which is where its
 * pictures' addresses start from. `left` is what in its words may still only
 * mean something here.
 */
export async function makeNoteFile({ note, from, shownAt }: { note: string; from: string; shownAt: string }): Promise<{ file: string; left: string[] }> {
  const { default: { notebook, ...parts } } = await import('virtual:note-file-parts')
  const hosts = [window.location.href, DATABASE_HTTP].flatMap(address => { try { return [new URL(address).hostname] } catch { return [] } })
  const { markdown: written, pictures } = outgoing(note, { id: await noteId(from), own: hosts })
  // What another website doesn't let this page read is left out, with its description in its place.
  const left = new Set<string>()
  const read = await Promise.all([...pictures].map(async ([name, address]) => {
    const place = new URL(address, shownAt), ours = hosts.includes(place.hostname)
    const response = await fetch(appendToken(place.href), ours ? {} : { credentials: 'omit', referrerPolicy: 'no-referrer' }).catch(() => null)
    const type = response?.headers.get('content-type')?.split(';')[0].trim() || ''
    if (!ours && (!response?.ok || !type.startsWith('image/'))) { left.add(name); return null }
    if (!response?.ok || !type.startsWith('image/')) throw new Error(`The picture ${name} could not be read${response && !response.ok ? ` (HTTP ${response.status})` : ''}, so the file was not made.`)
    return [name, `data:${type};base64,${bytesToBase64(bare(new Uint8Array(await response.arrayBuffer()), type))}`] as [string, string]
  }))
  const tidy = (html: string) => { const box = document.createElement('template'); box.innerHTML = html; return box.innerHTML }
  const markdown = withoutPictures(written, left)
  return { file: writeNoteFile({ markdown, pictures: new Map(read.filter(picture => picture !== null)), parts: withMath(parts), load: NOTE_NOTEBOOK ? { src: `${NOTE_NOTEBOOK.replace(/\/+$/, '')}/${notebook.version}/note.js`, integrity: notebook.integrity } : null, tidy }), left: leftOver(markdown) }
}
