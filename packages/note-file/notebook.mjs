// A note file as a tlda notebook: what the line at its end loads. The page that
// is in the file becomes the notebook's, where it stands, and Save gives the
// same kind of file with the changes in it.
import katex from 'katex'
import { createLocalStandaloneAdapter } from '../tlda-notebook/src/runtime/local-standalone-adapter.mjs'
import { mountNotebook } from '../tlda-notebook/src/runtime/notebook.mjs'
import { baseMacros } from '../../shared/katex-base-macros.mjs'
import { macrosIn } from '../../shared/markdown-math.mjs'
import { renderNote } from './render.mjs'
import { fileText, nameOf, noteOf } from './text.mjs'
import { make, wholeNote } from './whole.mjs'

const byId = id => document.getElementById(id)
const script = document.currentScript
const beside = name => new URL(name, script.src).href
const load = (tag, properties) => new Promise((resolve, reject) => {
  const node = make(tag, { ...properties, crossOrigin: 'anonymous' })
  node.onload = () => resolve(node)
  node.onerror = () => { node.remove(); reject(new Error(`${Object.values(properties)[0]} did not load.`)) }
  document.head.append(node)
})
let editor = null
const loadEditor = () => editor ||= load('script', { src: beside('editor.js'), integrity: EDITOR })
  .then(() => window.TldaNotebookEditor, () => { editor = null; throw new Error('The editor didn’t load. Writing needs a connection the first time.') })

async function start() {
  const block = byId('note'), page = byId('page'), tools = byId('tools'), look = document.querySelector('style:not([id])').textContent
  const ends = block.nextSibling
  if (ends?.nodeType !== Node.COMMENT_NODE || !/End of the note/.test(ends.data)) {
    tools.textContent = 'The text in this file has </script> in it, which ends it there for a browser. Written as <\\/script>, it doesn’t.'
    return
  }
  const began = noteOf(block.textContent)
  const pictures = new Map(), diagrams = new Map([...page.querySelectorAll('.diagram')].map(({ dataset, innerHTML }) => [dataset.source, innerHTML]))
  for (const part of [page, ...[...page.querySelectorAll('template')].map(({ content }) => content)]) {
    for (const image of part.querySelectorAll('img[data-name]')) pictures.set(image.dataset.name, image.getAttribute('src'))
  }
  const draw = text => renderNote(text, { pictures, diagrams })
  // Changed by hand since the page was made, or made without the math's letters.
  if (nameOf(began) !== page.dataset.of) { const { title, html } = draw(began); page.innerHTML = html; document.title = title }
  const mathLook = () => byId('math') || !page.querySelector('.katex') ? null : load('link', { rel: 'stylesheet', href: beside('math.css'), integrity: MATH }).catch(error => console.warn(error))
  document.documentElement.classList.toggle('note-code', /^ {0,3}(?:`{3,}|~{3,})\{/m.test(began))
  void mathLook()
  window.katex = katex
  const readMacros = text => { window.__tldaKatexMacros = { ...baseMacros, ...macrosIn(text) } }
  readMacros(began)
  // Dress the page for the notebook before it is matched: a picture is known by its name.
  document.documentElement.classList.add('note')
  document.head.append(make('style', { id: 'note-look', textContent: LOOK }))

  const name = decodeURIComponent(location.pathname.split('/').pop() || '') || 'note.md.html'
  const local = createLocalStandaloneAdapter({ notebookId: `note-${nameOf(began)}`, qmdFilename: `${name.replace(/(?:\.md)?\.html?$/i, '')}.qmd`, assetPaths: [], savedOutputs: {} })
  let draft, saved = began
  const say = text => { status.textContent = text }
  const status = make('output', { className: 'note-state' })
  const small = matchMedia('(max-width: 600px)')
  const tell = () => draft && say(draft.document === saved ? (saved === began ? '' : 'In the file you saved') : small.matches ? 'Not in the file yet' : 'Your changes aren’t in the file yet')
  const adapter = { ...local, name: 'note', downloadQmd: undefined, downloadZip: undefined, repository: undefined, pictureUrl: path => pictures.get(path),
    async openDraft(_status, options) {
      // It keeps in this browser what was typed, for somebody who closes the page; the file has it once it is saved.
      draft = await local.openDraft((_text, failed) => { if (failed) console.warn(_text); queueMicrotask(tell) }, options)
      const update = draft.update
      draft.update = text => { update(text); readMacros(text); tell(); soon() }
      return draft
    } }
  // The embedded source is asked for by this name.
  block.before(make('script', { type: 'application/x-quarto-qmd', textContent: began }))
  block.previousSibling.setAttribute('data-tlda-notebook-source', '')
  const notebook = await mountNotebook({ adapter, loadEditor, body: page })
  block.previousSibling.remove()

  let timer
  /** Footnotes are written in one place and read in another. */
  function soon() {
    clearTimeout(timer)
    timer = setTimeout(() => {
      const fresh = make('template', { innerHTML: draw(notebook.currentText()).html }).content, notes = fresh.querySelector('.footnotes'), here = page.querySelector(':scope > .footnotes')
      if (notes && here) { if (here.innerHTML !== notes.innerHTML) here.innerHTML = notes.innerHTML }
      else if (here) here.remove()
      else if (notes) page.append(notes)
      document.documentElement.classList.toggle('note-code', /^ {0,3}(?:`{3,}|~{3,})\{/m.test(notebook.currentText()))
      void mathLook()
    }, 400)
  }

  async function save() {
    notebook.close()
    const text = notebook.currentText(), library = await local.listLibrary().catch(() => null)
    for (const { photos = [] } of Object.values(library?.questions || library || {})) for (const { path, url } of photos) if (path && /^data:/.test(url || '')) pictures.set(path, url)
    const { title, html } = draw(text), fresh = make('template', { innerHTML: html })
    const unused = [...pictures].filter(([name]) => !fresh.content.querySelector(`img[data-name="${CSS.escape(name)}"]`))
    if (unused.length) {
      const aside = make('template')
      aside.content.append(...unused.map(([name, src]) => { const image = make('img'); image.dataset.name = name; image.setAttribute('src', src); return image }))
      fresh.content.append(aside)
    }
    const math = byId('math')?.textContent || (fresh.content.querySelector('.katex') ? await fetch(beside('math-in-file.css'), { integrity: MATH_IN_FILE }).then(answer => answer.text()).catch(() => '') : '')
    const file = fileText({ markdown: text, title, style: look, page: fresh.innerHTML, math, start: byId('start').textContent, load: { src: script.src, integrity: script.integrity } })
    const link = make('a', { href: URL.createObjectURL(new Blob([file], { type: 'text/html' })), download: /\.html?$/i.test(name) ? name : 'note.md.html' })
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
    saved = text
    tell()
  }

  const { copy, paste } = wholeNote({ read: () => notebook.currentText(), write: text => notebook.replace(text), className: 'nb-button nb-text-button' })
  const keep = make('button', { type: 'button', className: 'nb-button nb-text-button note-save', title: 'Get this file with your changes in it', onclick: () => void save() }, 'Save')
  notebook.bar.querySelector('output')?.replaceWith(status)
  notebook.tools.append(copy, paste, keep)
  tools.replaceChildren(notebook.bar)
  tell()
  addEventListener('beforeunload', event => { if (notebook.currentText() !== saved) event.preventDefault() })
  window.noteNotebook = notebook
  document.documentElement.dataset.note = 'ready'
}

void start().catch(error => {
  console.error(error)
  byId('tools').textContent = 'This note can be read, but this browser couldn’t make it into a notebook.'
})
