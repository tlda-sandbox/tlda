// The `+` button and its drawer: add an R chunk, a photo or a PDF, and reuse
// what is already in the Library.

import { classroomImageMarkdown, classroomPdfMarkdown } from '../core/qmd-chunks.mjs'
import { classroomAttachmentLinked, classroomLinkedAttachmentMessage } from '../core/library-links.mjs'
import { CLASSROOM_TABLE_LIMIT } from '../core/result-table.mjs'
import { formatCropProvenance } from '../core/crop.mjs'
import { openClassroomCropModal } from './crop-modal.mjs'
import { element, icon, iconButton, setIcon } from './icons.mjs'
import rLogo from './assets/r-logo.svg'

const PDF_LIMIT = 16 * 1024 * 1024
const IMAGE_LIMIT = 8 * 1024 * 1024

function readDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(new Error('The file could not be read.'))
    reader.readAsDataURL(file)
  })
}

const markdownFor = item => item.kind === 'pdf' ? classroomPdfMarkdown(item) : classroomImageMarkdown(item)

export function createLibrary({ adapter, host, renderer, notices, pdfjsBase, camera, isHomework = false, getScope, getSource, insertChunk, insertMarkdown, replaceMarkdown, addToAnswer, onChange, onOpen }) {
  const doc = host.ownerDocument
  const make = (tag, properties, ...children) => element(tag, { doc, ...properties }, ...children)
  const button = (name, label, onClick, options) => iconButton(name, label, onClick, { doc, ...options })
  const scopes = new Map()
  let removable = adapter.capabilities?.libraryRemoval !== false
  let tables = adapter.capabilities?.tableLibrary !== false
  const cropsInPlace = adapter.capabilities?.cropsInPlace === true
  let queue = Promise.resolve()

  // Browsers refuse to open a PDF from a data: address, so give it one of its own.
  const files = new Map()
  const fileUrl = data => {
    if (!files.has(data)) {
      const bytes = Uint8Array.from(atob(data.slice(data.indexOf(',') + 1)), char => char.charCodeAt(0))
      files.set(data, URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })))
    }
    return files.get(data)
  }
  const resolve = url => {
    if (/^data:application\/pdf[^,]*;base64,/i.test(url || '')) return fileUrl(url)
    if (!url || /^(?:data:|blob:|https?:|\/)/i.test(url)) return url
    try { return new URL(url, document.baseURI).href } catch { return url }
  }
  const photos = scope => scopes.get(scope)?.photos || []

  const tray = make('div', { className: 'nb-tray' })
  const inputs = make('div', { className: 'nb-insert-actions' })
  const drawer = make('div', { className: 'nb-drawer' }, inputs, tray)
  const toggle = button('plus', 'Insert', () => { panel.open = !panel.open; sync() }, { className: 'nb-plus' })
  const panel = make('div', { className: 'nb-insert nb-ui' }, toggle, drawer)
  panel.open = false
  function sync() {
    drawer.hidden = !panel.open
    if (panel.open) placeDrawer()
    toggle.setAttribute('aria-expanded', String(panel.open))
    onOpen(panel.open)
    if (panel.open) { draw(); void refresh() }
  }
  const close = () => { if (panel.open) { panel.open = false; sync() } }
  for (const part of [panel, drawer]) {
    part.addEventListener('wheel', event => event.stopPropagation())
    part.addEventListener('keydown', event => { if (panel.open && event.key === 'Escape') { event.stopPropagation(); close(); toggle.focus() } })
  }
  // In a piece's own line the drawer opens at the button: under it, or over it
  // where the screen or its keyboard leaves more room above.
  let docked = null
  function placeDrawer() {
    if (!docked) return
    const { line, visible, scale } = docked
    const button = toggle.getBoundingClientRect()
    const { top, bottom } = visible()
    const [above, below] = [(button.top - top) * scale - 16, (bottom - button.bottom) * scale - 16]
    const up = below < 220 && above > below
    drawer.classList.toggle('nb-above', up)
    drawer.style.setProperty('--nb-room', `${Math.round(Math.max(60, up ? above : below))}px`)
    drawer.style.setProperty('--nb-drawer-scale', String(1 / scale))
    line.append(drawer)
  }
  panel.hidden = adapter.capabilities?.text === false
  host.append(panel)
  // On a touch screen the keyboard covers the bottom of the page; stay above it.
  const view = doc.defaultView.visualViewport
  const lift = () => panel.style.setProperty('--nb-keyboard', `${Math.max(0, Math.round(doc.defaultView.innerHeight - view.offsetTop - view.height))}px`)
  const stopWatching = () => { view?.removeEventListener('resize', lift); view?.removeEventListener('scroll', lift) }
  view?.addEventListener('resize', lift)
  view?.addEventListener('scroll', lift)

  const chunk = button('plus', 'Insert R chunk', () => { close(); insertChunk() })
  chunk.replaceChildren(make('img', { className: 'nb-r-logo', src: rLogo, alt: '' }))
  inputs.append(chunk)
  function picker(name, label, accept, capture) {
    const input = make('input', { type: 'file', accept, hidden: true })
    if (capture) input.setAttribute('capture', 'environment')
    input.addEventListener('change', () => {
      const [file] = input.files
      input.value = ''
      if (file) void addFile(file)
    })
    inputs.append(button(name, label, () => input.click()), input)
  }
  if (camera) picker('camera', 'Take photo', 'image/*', true)
  const pdfs = adapter.capabilities?.pdfs !== false
  picker('image', pdfs ? 'Choose photo or PDF' : 'Choose photo', pdfs ? 'image/*,application/pdf,.pdf' : 'image/*')

  function add(scope, payload) {
    const save = queue.then(async () => {
      scopes.set(scope, await adapter.addMedia(scope, payload))
      draw()
      onChange()
      return [...photos(scope), ...(scopes.get(scope)?.tables || [])].find(item => item.id === payload.id) || null
    })
    queue = save.catch(() => {})
    return save.catch(error => {
      notices.error(error.message, { retry: () => void add(scope, payload) })
      return null
    })
  }

  async function addFile(file) {
    const pdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '')
    if (file.size > (pdf ? PDF_LIMIT : IMAGE_LIMIT)) {
      notices.error(pdf ? 'Choose a PDF under 16 MB.' : 'Choose a photo under 8 MB.')
      return null
    }
    // The answer being written when it was chosen, however long it takes to send.
    const scope = getScope()
    try {
      const saved = await add(scope, { id: crypto.randomUUID(), kind: pdf ? 'pdf' : 'photo', name: file.name || null, data: await readDataUrl(file) })
      if (saved) { close(); addToAnswer(scope, markdownFor(saved), saved.name) }
      return saved
    } catch (error) { notices.error(error.message); return null }
  }

  async function copy(text, trigger, name) {
    let copied = true
    try { await doc.defaultView.navigator.clipboard.writeText(text) } catch { copied = false }
    notices.say(copied ? `${name} copied` : 'The browser could not copy that.')
    if (!trigger) return copied
    const before = trigger.dataset.icon || 'copy'
    setIcon(trigger, copied ? 'check' : 'alert')
    trigger.classList.add('nb-copied')
    setTimeout(() => { setIcon(trigger, before); trigger.classList.remove('nb-copied') }, 1800)
    return copied
  }

  async function saveCrop(scope, payload, { insert = false, copyReference = false } = {}) {
    const parent = payload.meta?.parentId
    const versions = parent ? photos(scope).filter(item => item.meta?.parentId === parent).map(item => Number(item.meta?.version) || 1) : []
    const saved = await add(scope, {
      id: crypto.randomUUID(), kind: payload.kind, data: payload.data,
      meta: payload.meta ? { ...payload.meta, version: versions.length ? Math.max(...versions) + 1 : 1 } : null,
    })
    if (saved && copyReference) await copy(classroomImageMarkdown(saved), null, saved.name)
    // Where a crop takes the photo's place, nobody has to find a second one to take out.
    const whole = saved && insert && cropsInPlace && photos(scope).find(item => item.id === parent)
    if (whole && replaceMarkdown(whole.path, saved.path)) { close(); return saved }
    if (saved && insert) { close(); insertMarkdown(classroomImageMarkdown(saved), { block: false }) }
    return saved
  }

  function crop(scope, item, options = {}) {
    openClassroomCropModal({
      item: { ...item, url: resolve(item.url) }, title: options.title || null, initialMeta: options.initialMeta || null,
      pdfjsBase, host, inPlace: cropsInPlace, onSave: (payload, choice) => saveCrop(scope, payload, choice),
    })
  }

  async function remove(scope, item, kind, trigger) {
    trigger.disabled = true
    try {
      const source = getSource()
      if (kind === 'image' && classroomAttachmentLinked(source, item.path, adapter.linkPrefixes || [])) {
        notices.error(classroomLinkedAttachmentMessage(item.name))
        return
      }
      scopes.set(scope, await adapter.removeMedia(scope, kind, item.id, { source }))
      draw()
      onChange()
      notices.say(`${item.name} removed from the Library.`)
      ;(tray.querySelector('button') || toggle).focus({ preventScroll: true })
    } catch (error) { notices.error(error.message) }
    finally { trigger.disabled = false }
  }

  function tile(scope, item, kind) {
    const text = kind === 'table' ? item.markdown : markdownFor(item)
    const face = make('div', { className: 'nb-tile-face' })
    if (kind === 'table') face.innerHTML = renderer.drawText(item.markdown)
    else if (item.kind === 'pdf') face.append(icon('pdf', doc))
    else face.append(make('img', { src: resolve(item.url), alt: item.name, loading: 'lazy' }))
    const parent = photos(scope).find(photo => photo.id === item.meta?.parentId)
    const copyButton = button('copy', `Copy ${item.name}`, () => void copy(text, copyButton, item.name))
    const actions = make('div', { className: 'nb-over' },
      copyButton,
      button('insert', `Insert ${item.name}`, () => { close(); insertMarkdown(text, { block: kind === 'table' || item.kind === 'pdf' }) }),
      // A cropped drawing would still have all of it inside.
      kind === 'table' || (cropsInPlace && !/^image\/(?:png|jpeg|webp)$/.test(item.mimeType || '')) ? null : button('crop', `Crop ${item.name}`, () => crop(scope, item)),
      parent && !parent.removed && !cropsInPlace ? button('adjust', `Adjust crop of ${item.name}`, () => crop(scope, parent, { initialMeta: item.meta, title: `Adjust crop of ${parent.name}` })) : null)
    if (removable && item.id) {
      const drop = button('trash', `Remove ${item.name} from the Library`, () => void remove(scope, item, kind, drop))
      actions.append(drop)
    }
    const provenance = item.meta?.parentId && formatCropProvenance(item.meta, parent?.name || item.parentName)
    return make('figure', { className: `nb-tile nb-tile-${kind}`, tabIndex: -1 }, face, actions,
      make('figcaption', {}, item.name, provenance ? make('small', { title: provenance }, provenance) : null))
  }

  function draw() {
    if (!panel.open) return
    const scope = getScope()
    const library = scopes.get(scope) || {}
    tray.replaceChildren(
      ...photos(scope).filter(item => !item.removed).map(item => tile(scope, item, 'image')),
      ...(library.tables || []).map(item => tile(scope, item, 'table')))
    tray.hidden = !tray.childNodes.length
  }

  async function refresh() {
    try {
      const data = await adapter.listLibrary()
      tables = data.tableLibrary !== false
      removable = data.libraryRemoval !== false
      const next = data.questions || {}
      const before = JSON.stringify([...scopes])
      scopes.clear()
      for (const [scope, library] of Object.entries(next)) scopes.set(scope, library)
      if (JSON.stringify([...scopes]) !== before) { draw(); onChange() }
    } catch (error) { console.warn(error.message) }
  }

  sync()
  return {
    refresh, close, copy, addFile,
    /** Drawings saved from the canvas, each with the answer it is kept under. */
    drawings: () => [...scopes].flatMap(([scope, { photos: list = [] }]) => list.filter(item => item.meta?.ink && !item.removed).map(item => ({ scope, ...item }))),
    addDrawing: (scope, data, ink) => add(scope, { id: crypto.randomUUID(), kind: 'photo', name: null, data, meta: { ink } }),
    /** A drawing that a newer one has taken the place of. */
    async retire({ scope, id }) {
      scopes.set(scope, await adapter.removeMedia(scope, 'image', id, { source: getSource() }))
      draw()
    },
    redraw: draw,
    /** On a phone the button sits in the open piece's spare line, not over the text. */
    dock(line, screen = null) {
      docked = line && { line, ...screen }
      ;(line || panel).prepend(toggle)
      if (!line) panel.append(drawer)
    },
    find(path) {
      for (const { photos: list = [] } of scopes.values()) {
        const item = list.find(photo => photo.path === path)
        if (item) return { ...item, url: resolve(item.url) }
      }
      return null
    },
    /** Save buttons over a plot or table a chunk just drew. */
    saveButtons(scope, kind, data) {
      if (kind === 'table' && (!tables || data.length > CLASSROOM_TABLE_LIMIT)) return null
      const save = () => add(scope, { id: crypto.randomUUID(), kind, data })
      const act = (name, label, words, then) => {
        const trigger = iconButton(name, label, async () => {
          trigger.disabled = true
          try { await then(trigger) } finally { trigger.disabled = false }
        })
        trigger.dataset.icon = name
        // Where nothing can be pointed at, the button says what it does.
        trigger.append(element('span', { className: 'nb-words' }, words))
        return trigger
      }
      const putIn = adapter.name === 'note' ? 'Put in note' : isHomework ? 'Put in answer' : 'Put on page'
      return element('div', { className: 'nb-over nb-ui' },
        act('save', 'Save to Library', 'Save to library', async trigger => {
          const item = await save()
          if (!item) return
          notices.say(`${item.name} saved to the Library.`)
          setIcon(trigger, 'check')
          setTimeout(() => setIcon(trigger, 'save'), 1800)
        }),
        act('insert', putIn, putIn, async () => {
          const item = await save()
          if (item) addToAnswer(scope, kind === 'table' ? data : classroomImageMarkdown(item), item.name)
        }))
    },
    destroy: () => { stopWatching(); panel.remove() },
  }
}
