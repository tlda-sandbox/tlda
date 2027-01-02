// The small program in every note file. It makes the page again when the
// Markdown in the file isn't the one the page was made from.
import { nameOf, noteOf } from './text.mjs'

const byId = id => document.getElementById(id)
async function make(markdown) {
  if (!window.noteFile) {
    const packed = Uint8Array.from(atob(byId('maker').textContent), character => character.charCodeAt(0))
    const program = await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text()
    document.head.append(Object.assign(document.createElement('script'), { textContent: program }))
  }
  const page = byId('page')
  const pictures = new Map([...page.querySelectorAll('img[data-name]'), ...[...page.querySelectorAll('template')].flatMap(({ content }) => [...content.querySelectorAll('img[data-name]')])].map(image => [image.dataset.name, image.getAttribute('src')]))
  const diagrams = new Map([...page.querySelectorAll('.diagram')].map(({ dataset, innerHTML }) => [dataset.source, innerHTML]))
  const { title, html } = window.noteFile.renderNote(markdown, { pictures, diagrams, mathFonts: Boolean(byId('math')) })
  page.innerHTML = html
  // A picture that isn't shown any more stays in the file, for when it is again.
  const unused = [...pictures].filter(([name]) => !page.querySelector(`img[data-name="${CSS.escape(name)}"]`))
  if (unused.length) {
    const aside = document.createElement('template')
    aside.content.append(...unused.map(([name, src]) => { const image = new Image(); image.dataset.name = name; image.setAttribute('src', src); return image }))
    page.append(aside)
  }
  page.dataset.of = nameOf(markdown)
  document.title = title
}

document.addEventListener('DOMContentLoaded', async () => {
  const markdown = noteOf(byId('note').textContent)
  if (nameOf(markdown) === byId('page').dataset.of) return
  try { await make(markdown) } catch (error) {
    console.error(error)
    byId('page').prepend(Object.assign(document.createElement('p'), { className: 'changed', textContent: 'The text in this file has been changed since this page was made, and this browser can’t show the change. A newer one can.' }))
  }
})
