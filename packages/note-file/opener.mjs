// The small program in every note file. It makes the page again when the
// Markdown in the file isn't the one the page was made from, and lets whoever
// has the file change it, with nothing but a browser.
import { cameBack, changes } from './changes.mjs'
import { fileText, nameOf, noteOf } from './text.mjs'

const byId = id => document.getElementById(id)
const make = (tag, properties, ...children) => { const node = Object.assign(document.createElement(tag), properties); node.append(...children); return node }
const button = (text, onclick, more) => make('button', { type: 'button', onclick, ...more }, text)
// The note as it is now, as it was saved last, and the page's own styles.
let note, saved, look

let program
/** Make the page from the note as it is once there is something to make it with. */
async function show() {
  program ||= (async () => {
    const packed = Uint8Array.from(atob(byId('maker').textContent), character => character.charCodeAt(0))
    const code = await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text()
    document.head.append(make('script', { textContent: code }))
  })()
  await program
  const markdown = note
  const page = byId('page'), aside = [...page.querySelectorAll('template')].map(({ content }) => content)
  const pictures = new Map([page, ...aside].flatMap(part => [...part.querySelectorAll('img[data-name]')]).map(image => [image.dataset.name, image.getAttribute('src')]))
  const diagrams = new Map([...page.querySelectorAll('.diagram')].map(({ dataset, innerHTML }) => [dataset.source, innerHTML]))
  const { title, html } = window.noteFile.renderNote(markdown, { pictures, diagrams, mathFonts: Boolean(byId('math')) })
  page.innerHTML = html
  // A picture that isn't shown any more stays in the file, for when it is again.
  const unused = [...pictures].filter(([name]) => !page.querySelector(`img[data-name="${CSS.escape(name)}"]`))
  if (unused.length) {
    const kept = make('template')
    kept.content.append(...unused.map(([name, src]) => { const image = new Image(); image.dataset.name = name; image.setAttribute('src', src); return image }))
    page.append(kept)
  }
  page.dataset.of = nameOf(markdown)
  document.title = title
}

async function save() {
  // The page that goes with these words, however soon this is after the last one.
  if (byId('page').dataset.of !== nameOf(note)) await show().catch(error => console.error(error))
  const text = id => byId(id)?.textContent
  const file = fileText({ markdown: note, title: document.title, style: look, page: byId('page').innerHTML.trimStart(), of: byId('page').dataset.of, math: text('math'), start: text('start'), maker: text('maker'), opener: text('opener') })
  const name = decodeURIComponent(location.pathname.split('/').pop()) || 'note.md.html'
  const link = make('a', { href: URL.createObjectURL(new Blob([file], { type: 'text/html' })), download: /\.html?$/i.test(name) ? name : 'note.md.html' })
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
  saved = note
}

function editing() {
  const area = make('textarea', { value: note, spellcheck: true, ariaLabel: 'The note in Markdown' })
  let soon
  const change = markdown => { note = markdown; clearTimeout(soon); soon = setTimeout(show, 200) }
  area.addEventListener('input', () => change(area.value))
  /** Show what `text` would change, and change it when that is wanted. */
  const offer = text => {
    // A whole file that came back is the note in it.
    const inside = /<script type="text\/markdown" id="note">([\s\S]*?)<\/script/i.exec(text)
    const next = cameBack(inside ? noteOf(inside[1]) : text, note), different = changes(note, next)
    const list = different.map(words => make('p', {}, ...words.map(([sign, word]) => sign === ' ' ? word : make(sign === '-' ? 'del' : 'ins', {}, word))))
    const answer = taken => { dialog.close(); dialog.remove(); if (taken) { area.value = next; change(next) } }
    const dialog = make('dialog', { className: 'note-changes', oncancel: () => dialog.remove() }, make('div', {}, ...(list.length ? list : [make('p', {}, 'It says the same as this one.')])),
      make('footer', {}, button(list.length ? 'Leave as it was' : 'Close', () => answer(false)), ...(list.length ? [button('Make these changes', () => answer(true))] : [])))
    document.body.append(dialog)
    dialog.showModal()
  }
  const told = (node, text) => { const was = node.textContent; node.textContent = text; setTimeout(() => { node.textContent = was }, 1500) }
  const copy = make('span', { role: 'button', tabIndex: 0, draggable: true, title: 'Copy the text, or drag it into another window' }, 'Copy')
  copy.onclick = () => {
    const all = make('textarea', { value: note })
    document.body.append(all)
    all.select()
    // A page opened from a disk may not use the clipboard any other way.
    told(copy, document.execCommand('copy') ? 'Copied' : 'Could not copy')
    all.remove()
  }
  copy.onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); copy.onclick() } }
  copy.ondragstart = event => { event.dataTransfer.setData('text/plain', note); event.dataTransfer.effectAllowed = 'copy' }
  const paste = button('Paste', async () => {
    const text = await navigator.clipboard?.readText?.().catch(() => null)
    if (text) { offer(text); return }
    // Where a page may not read the clipboard, somebody pastes it themselves.
    const place = make('textarea', { placeholder: 'Paste the text here', ariaLabel: 'Paste the text here' })
    const dialog = make('dialog', { className: 'note-changes', oncancel: () => dialog.remove() }, place, make('footer', {}, button('Close', () => { dialog.close(); dialog.remove() })))
    // Once: taking the box away is a change to it as well.
    place.oninput = () => { const { value } = place; if (value.trim()) { place.oninput = null; dialog.close(); dialog.remove(); offer(value) } }
    document.body.append(dialog)
    dialog.showModal()
  })
  const pane = make('section', { id: 'note-edit' }, make('header', {}, button('Done', () => { document.documentElement.classList.remove('editing'); pane.remove() }), copy, paste, button('Save', save)), area)
  document.body.prepend(pane)
  document.documentElement.classList.add('editing')
  editing.offer = offer
}

function start() {
  note = noteOf(byId('note').textContent)
  saved = note
  look = document.querySelector('style:not([id])').textContent
  document.head.append(make('style', { id: 'note-tools', textContent: TOOLS }))
  const ends = byId('note').nextSibling
  if (ends?.nodeType !== Node.COMMENT_NODE || !/End of the note/.test(ends.data)) {
    byId('page').prepend(make('p', { className: 'changed' }, 'The text in this file has </script> in it, which ends it there for a browser. Written as <\\/script> in the file, it doesn’t. Nothing is lost; the text is all in the file.'))
    return
  }
  document.body.append(button('Edit', () => editing(), { id: 'note-open' }))
  for (const type of ['dragover', 'drop']) document.addEventListener(type, async event => {
    const { types, files } = event.dataTransfer
    if (!types.includes('Files') && (!types.includes('text/plain') || event.target.matches?.('textarea'))) return
    event.preventDefault()
    if (type !== 'drop') return
    const text = files[0] ? await files[0].text() : event.dataTransfer.getData('text/plain')
    if (!byId('note-edit')) editing()
    if (text.trim()) editing.offer(text)
  })
  addEventListener('beforeunload', event => { if (note !== saved) event.preventDefault() })
  if (nameOf(note) === byId('page').dataset.of) return
  show().catch(error => {
    console.error(error)
    byId('page').prepend(make('p', { className: 'changed' }, 'The text in this file has been changed since this page was made, and this browser can’t show the change. A newer one can.'))
  })
}
document.addEventListener('DOMContentLoaded', start)
