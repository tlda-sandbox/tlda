// The whole note at once, for an AI or another editor: out by Copy or a drag,
// and back by Paste or a drop, which says what it would change first.
import { cameBack, changes } from './changes.mjs'
import { incoming } from './incoming.mjs'
import { bareAddress, withTheirPictures } from './pictures.mjs'

export const make = (tag, properties, ...children) => { const node = Object.assign(document.createElement(tag), properties); node.append(...children); return node }
const button = (text, onclick, className = '') => make('button', { type: 'button', onclick, className }, text)
const open = (...inside) => {
  const dialog = make('dialog', { className: 'note-changes' }, ...inside)
  dialog.onclose = () => dialog.remove()
  document.body.append(dialog)
  dialog.showModal()
  return dialog
}

/**
 * `read` answers with the note as it is, and `write` takes another one and the pictures
 * that are new in it. `readFile` reads a note file, and `has` gives a picture here by its name.
 */
export function wholeNote({ read, write, readFile, has, className = '' }) {
  const offer = text => {
    // A whole file that came back is the note in it.
    const now = read(), whole = /<script type="text\/markdown" id="note">/i.test(text)
    let held
    try { held = whole ? readFile(text) : { markdown: text, pictures: new Map() } } catch (error) { open(make('p', {}, error.message), make('footer', {}, button('Close', event => event.target.closest('dialog').close()))); return }
    const { markdown, pictures } = withTheirPictures(held.markdown, new Map([...held.pictures].map(([name, address]) => [name, bareAddress(address)])), { known: (name, address) => has(name) === address })
    const next = incoming(cameBack(markdown, now), now), different = changes(now, next)
    const list = different.map(words => make('p', {}, ...words.map(([sign, word]) => sign === ' ' ? word : make(sign === '-' ? 'del' : 'ins', {}, word))))
    const shown = [...pictures].map(([name, src]) => make('figure', {}, make('img', { src, alt: '' }), make('figcaption', {}, name)))
    const dialog = open(make('div', {}, ...(list.length ? [...list, ...shown] : [make('p', {}, 'It says the same as this one.')])), make('footer', {},
      button(list.length ? 'Leave as it was' : 'Close', () => dialog.close()), ...(list.length ? [button('Make these changes', () => { dialog.close(); write(next, pictures) })] : [])))
  }
  const copy = make('span', { role: 'button', tabIndex: 0, draggable: true, className, title: 'Copy the whole note, or drag it into another window' }, 'Copy')
  copy.onclick = () => {
    const all = make('textarea', { value: read() })
    document.body.append(all)
    all.select()
    // A page opened from a disk may not use the clipboard any other way.
    copy.textContent = document.execCommand('copy') ? 'Copied' : 'Not copied'
    all.remove()
    setTimeout(() => { copy.textContent = 'Copy' }, 1500)
  }
  copy.onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); copy.onclick() } }
  copy.ondragstart = event => { event.dataTransfer.setData('text/plain', read()); event.dataTransfer.effectAllowed = 'copy' }
  const paste = button('Paste', async () => {
    const text = await navigator.clipboard?.readText?.().catch(() => null)
    if (text) { offer(text); return }
    // Where a page may not read the clipboard, somebody pastes it themselves.
    const place = make('textarea', { placeholder: 'Paste the whole note here', ariaLabel: 'Paste the whole note here' })
    const dialog = open(place, make('footer', {}, button('Close', () => dialog.close())))
    // Once: taking the box away is a change to it as well.
    place.oninput = () => { const { value } = place; if (value.trim()) { place.oninput = null; dialog.close(); offer(value) } }
  }, className)
  paste.title = 'Put in the whole note, from a chat or another editor'
  for (const type of ['dragover', 'drop']) document.addEventListener(type, async event => {
    const { types, files } = event.dataTransfer
    if (!types.includes('Files') && (!types.includes('text/plain') || event.target.closest?.('textarea, .cm-editor'))) return
    if (files[0]?.type.startsWith('image/')) return
    event.preventDefault()
    if (type !== 'drop') return
    const text = files[0] ? await files[0].text() : event.dataTransfer.getData('text/plain')
    if (text.trim()) offer(text)
  })
  return { copy, paste, offer }
}
