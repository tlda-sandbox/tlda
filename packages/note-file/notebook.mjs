// A note file as a tlda notebook: what the line at its end loads. The page that
// is in the file becomes the notebook's, where it stands, and Save gives the
// same kind of file with the changes in it.
import katex from 'katex'
import { createLocalStandaloneAdapter } from '../tlda-notebook/src/runtime/local-standalone-adapter.mjs'
import { mountNotebook } from '../tlda-notebook/src/runtime/notebook.mjs'
import { baseMacros } from '../../shared/katex-base-macros.mjs'
import { macrosIn } from '../../shared/markdown-math.mjs'
import { lineOf, readNoteFile } from './file.mjs'
import { hasFonts, withMath } from './fonts.mjs'
import { rFromDisk } from './r-from-disk.mjs'
import { idIn } from './outgoing.mjs'
import { bare, pictureIn } from './pictures.mjs'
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
const toBase64 = bytes => { let binary = ''; for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000)); return btoa(binary) }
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
  for (const image of page.querySelectorAll('img[data-name]')) pictures.set(image.dataset.name, image.getAttribute('src'))
  const draw = (text, options) => renderNote(text, { pictures, diagrams, ...options }), which = page.dataset.note || lineOf(idIn(began))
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
  const local = createLocalStandaloneAdapter({ notebookId: `note-${nameOf(began)}`, qmdFilename: `${name.replace(/(?:\.md)?\.html?$/i, '')}.qmd`, assetPaths: [], savedOutputs: {},
    takenPath: path => pictures.has(path), onLibraryStored: ({ persisted }) => { unstored.pictures = persisted === 'memory'; tell() } })
  // What this browser couldn't keep, and only this tab has.
  const unstored = { text: false, pictures: false }
  let draft, saved = began, savedOnce = false
  const say = text => { status.textContent = text }
  const status = make('output', { className: 'note-state' })
  const small = matchMedia('(max-width: 600px)')
  const resultsNow = () => [...page.querySelectorAll('.nb-cell')].flatMap(resultsOf).map(({ outerHTML }) => outerHTML).join('\n')
  let results = ''
  // Whether a file the browser was given was kept, it doesn't say.
  const tell = () => draft && say(draft.document === saved && resultsNow() === results ? (saved === began && !savedOnce ? '' : small.matches ? 'Saved. See Downloads' : 'Saved as a new file: check your downloads')
    : unstored.text || unstored.pictures ? (small.matches ? 'Only in this tab' : 'Your changes are only in this tab until you save them')
    : small.matches ? 'Not saved yet' : draft.document === saved ? 'These results aren’t in the file yet' : 'Your changes aren’t in the file yet')
  const adapter = { ...local, name: 'note', downloadQmd: undefined, downloadZip: undefined, repository: undefined, capabilities: { ...local.capabilities, pdfs: false, cropsInPlace: true }, pictureUrl: path => pictures.get(path),
    async addMedia(scope, payload) { const held = await local.addMedia(scope, payload); absorb(held); return held },
    async openDraft(_status, options) {
      // It keeps in this browser what was typed, for somebody who closes the page; the file has it once it is saved.
      draft = await local.openDraft((said, failed) => { if (failed) { console.warn(said); unstored.text = true } else if (said === 'Saved in this browser') unstored.text = false; queueMicrotask(tell) }, options)
      const update = draft.update
      draft.update = text => { update(text); readMacros(text); tell(); soon() }
      return draft
    } }
  // The embedded source is asked for by this name.
  block.before(make('script', { type: 'application/x-quarto-qmd', textContent: began }))
  block.previousSibling.setAttribute('data-tlda-notebook-source', '')
  rFromDisk()
  /** A photo that was added here is one of the note's, without what the camera wrote in it. */
  const absorb = ({ photos = [] }) => {
    for (const { path, url } of photos) {
      const picture = path && !absorbed.has(path) && pictureIn(url || '')
      if (!picture) continue
      pictures.set(path, `data:image/${picture.type};base64,${toBase64(bare(Uint8Array.from(atob(picture.data), character => character.charCodeAt(0)), `image/${picture.type}`))}`)
      absorbed.add(path)
    }
  }
  const absorbed = new Set(), brought = await local.storedPictures()
  for (const [path, address] of Object.entries(brought)) pictures.set(path, address)
  for (const held of Object.values((await local.listLibrary()).questions)) absorb(held)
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

  /** What a chunk on the page printed and drew, unless its code has changed since or it went wrong. */
  const resultsOf = live => live.matches('.nb-stale') ? [] : [...live.querySelectorAll('.nb-output :is(pre, table, img)')]
    .filter(result => !(result.matches('pre') && result.querySelector('.nb-stderr') && [...result.childNodes].every(node => node.nodeType === 3 ? !node.data.trim() : node.matches('.nb-stderr'))))
    .map(result => {
      if (result.matches('img')) return make('img', { src: result.src, alt: result.alt })
      return result.matches('pre') ? make('pre', { textContent: result.textContent }) : make('table', { innerHTML: result.innerHTML })
    })
  function withResults(into) {
    const ran = [...page.querySelectorAll('.nb-cell')]
    for (const cell of into.querySelectorAll('.cell')) {
      const code = cell.textContent.trimEnd(), at = ran.findIndex(live => [...live.querySelectorAll('.nb-code .nb-line-code')].map(line => line.textContent).join('\n').trimEnd() === code)
      if (at < 0) continue
      const [live] = ran.splice(0, at + 1).slice(-1), results = resultsOf(live)
      if (results.length) cell.append(make('div', { className: 'cell-output' }, ...results))
    }
  }

  let mathParts = null
  async function save() {
    notebook.close()
    // Only what the page shows goes into the file: nothing that was taken out, and not what a picture was cut from.
    const text = notebook.currentText()
    let { title, html } = draw(text), math = ''
    if (/class="katex/.test(html)) {
      math = byId('math')?.textContent || ''
      if (!hasFonts(math, html, FONTS)) math = await (mathParts ||= fetch(beside('math-in-file.json'), { integrity: MATH_IN_FILE }).then(answer => answer.json())).then(parts => withMath(parts).math(html), () => { mathParts = null; return '' })
      // Without them, the browser that opens it draws the math by itself.
      if (!math) ({ html } = draw(text, { mathFonts: false }))
    }
    const fresh = make('template', { innerHTML: html })
    withResults(fresh.content)
    const file = fileText({ markdown: text, title, style: look, page: fresh.innerHTML, math, note: which, load: { src: script.src, integrity: script.integrity } })
    const link = make('a', { href: URL.createObjectURL(new Blob([file], { type: 'text/html' })), download: /\.html?$/i.test(name) ? name : 'note.md.html' })
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000)
    saved = text
    savedOnce = true
    results = resultsNow()
    tell()
  }

  const { copy, paste } = wholeNote({ read: () => notebook.currentText(), write: (text, more) => {
    for (const [name, address] of more) { pictures.set(name, address); brought[name] = address }
    if (more.size) void local.storePictures(brought)
    notebook.replace(text)
  }, readFile: readNoteFile, has: name => pictures.get(name), className: 'nb-button nb-text-button note-whole' })
  const keep = make('button', { type: 'button', className: 'nb-button nb-text-button note-save', title: 'Get this file with your changes in it', onclick: () => void save() }, 'Save')
  notebook.bar.querySelector('output')?.replaceWith(status)
  notebook.tools.append(copy, paste, keep)
  tools.replaceChildren(notebook.bar)
  results = resultsNow()
  new MutationObserver(changes => { if (changes.some(({ target }) => target.matches?.('.nb-output'))) tell() }).observe(page, { childList: true, subtree: true })
  tell()
  addEventListener('beforeunload', event => { const text = notebook.currentText(); if (text !== saved || (text !== began && (unstored.text || unstored.pictures))) event.preventDefault() })
  window.noteNotebook = notebook
  document.documentElement.dataset.note = 'ready'
}

void start().catch(error => {
  console.error(error)
  byId('tools').textContent = 'This note can be read, but this browser couldn’t make it into a notebook.'
})
