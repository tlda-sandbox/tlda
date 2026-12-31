import { Annotation, EditorState, StateField, Transaction } from '@codemirror/state'
import { isolateHistory } from '@codemirror/commands'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import rLogo from '../../assets/r-logo.svg'
import {
  classroomAnswerChunkRanges,
  editClassroomQmdChunk,
  insertClassroomQmdContent,
  readClassroomQmdAnswer,
  replaceClassroomQmdAnswer,
} from '../../../server/lib/classroom-qmd-chunks.mjs'

const fromDraft = Annotation.define()

function mountROutput(output, parent, preview = false) {
  const panel = document.createElement('div')
  panel.className = preview ? 'classroom-nb-r-output-panel classroom-nb-r-preview-output' : 'classroom-nb-r-output-panel'
  const viewport = document.createElement('div')
  viewport.className = 'classroom-nb-r-output'
  viewport.setAttribute('role', 'region')
  viewport.setAttribute('aria-label', 'R output')
  const more = document.createElement('button')
  more.type = 'button'
  more.className = 'btn btn-sm btn-outline-secondary classroom-nb-r-more-output'
  const scrollLabel = document.createElement('span')
  const arrow = document.createElement('span')
  arrow.setAttribute('aria-hidden', 'true')
  more.append(scrollLabel, arrow)
  viewport.append(output)
  panel.append(viewport, more)
  parent.append(panel)

  function update() {
    const end = viewport.scrollHeight - viewport.clientHeight
    const overflowing = viewport.clientHeight > 0 && end > 2
    const atBottom = end - viewport.scrollTop <= 2
    viewport.tabIndex = overflowing ? 0 : -1
    if (!overflowing && document.activeElement === more) viewport.focus({ preventScroll: true })
    more.hidden = !overflowing
    const label = atBottom ? 'Scroll to top' : 'Scroll to bottom'
    if (scrollLabel.textContent !== label) {
      scrollLabel.textContent = label
      arrow.className = atBottom ? 'bi bi-chevron-up' : 'bi bi-chevron-down'
    }
  }
  more.addEventListener('click', () => {
    const atBottom = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 2
    viewport.scrollTo({ top: atBottom ? 0 : viewport.scrollHeight, behavior: 'instant' })
  })
  viewport.addEventListener('scroll', update)
  const sizes = new ResizeObserver(update)
  sizes.observe(viewport)
  sizes.observe(output)
  update()
  return () => sizes.disconnect()
}

export function mountClassroomInlineQmdEditor({
  parent, question, read, change, makeR, runR, stopR = null, restoreR, showError, extensions = [], insertPanel,
}) {
  const mounted = new WeakMap()
  const outputs = new Map()
  const outputObservers = new WeakMap()
  const previewObservers = []

  function replaceAnswer(document, selection, keepHistory = false) {
    const current = view.state.doc.toString()
    const next = readClassroomQmdAnswer(document, question)
    if (next === current) return
    const annotations = [fromDraft.of(true), Transaction.addToHistory.of(keepHistory), isolateHistory.of('full')]
    // Text from another device goes in around what is written here, so the
    // caret stays in the words it was in.
    const start = current.length - current.trimStart().length
    const end = current.trimEnd().length
    const at = end > start && !selection ? next.indexOf(current.slice(start, end)) : -1
    if (at >= 0) {
      view.dispatch({
        changes: [
          { from: 0, to: start, insert: next.slice(0, at) },
          { from: end, to: current.length, insert: next.slice(at + end - start) },
        ],
        annotations,
      })
      return
    }
    let from = 0
    while (from < current.length && from < next.length && current[from] === next[from]) from++
    let currentEnd = current.length
    let nextEnd = next.length
    while (currentEnd > from && nextEnd > from && current[currentEnd - 1] === next[nextEnd - 1]) {
      currentEnd--
      nextEnd--
    }
    view.dispatch({
      changes: { from, to: currentEnd, insert: next.slice(from, nextEnd) },
      selection,
      annotations,
    })
  }

  function edit(operation) {
    const range = operation.type === 'delete'
      ? classroomAnswerChunkRanges(view.state.doc.toString(), question).find(chunk => chunk.id === operation.id)
      : null
    const next = editClassroomQmdChunk(read(), question, operation)
    change(next)
    const selection = range ? { anchor: Math.min(range.from, readClassroomQmdAnswer(next, question).length) } : undefined
    replaceAnswer(next, selection, operation.type !== 'source')
    if (range) view.focus()
  }

  function focusChunk(id) {
    const focusNow = () => {
      const block = parent.querySelector(`[data-chunk="${id}"]`)
      if (!block) return false
      mounted.get(block)?.focus()
      return true
    }
    if (!focusNow()) requestAnimationFrame(focusNow)
  }

  class RChunk extends WidgetType {
    constructor({ id, source, mergeAbove, mergeBelow }) {
      super()
      this.id = id
      this.source = source
      this.mergeAbove = mergeAbove
      this.mergeBelow = mergeBelow
    }

    eq(other) {
      return this.id === other.id && this.source === other.source &&
        this.mergeAbove === other.mergeAbove && this.mergeBelow === other.mergeBelow
    }

    toDOM() {
      const block = document.createElement('section')
      block.className = 'classroom-nb-inline-r-chunk'
      block.dataset.chunk = this.id
      const run = document.createElement('button')
      run.type = 'button'
      run.className = 'btn btn-sm btn-outline-secondary'
      run.setAttribute('aria-label', 'Run')
      run.title = 'Run'
      run.innerHTML = '<span class="bi bi-play-fill" aria-hidden="true"></span>'
      const split = document.createElement('button')
      split.type = 'button'
      split.className = run.className
      split.setAttribute('aria-label', 'Split R chunk at cursor')
      split.title = 'Split R chunk at cursor'
      split.innerHTML = '<span class="bi bi-scissors" aria-hidden="true"></span>'
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = run.className
      remove.textContent = '×'
      remove.setAttribute('aria-label', 'Delete R chunk')
      remove.title = 'Delete R chunk'
      remove.addEventListener('click', () => {
        try { edit({ type: 'delete', id: this.id }) }
        catch (error) { showError(error.message) }
      })
      const actions = document.createElement('div')
      actions.className = 'classroom-nb-inline-r-actions'
      const merges = [-1, 1].map(direction => {
        const merge = document.createElement('button')
        const label = direction === -1 ? 'Merge with R chunk above' : 'Merge with R chunk below'
        merge.type = 'button'
        merge.className = run.className
        merge.title = label
        merge.setAttribute('aria-label', label)
        merge.dataset.mergeDirection = String(direction)
        merge.hidden = !(direction === -1 ? this.mergeAbove : this.mergeBelow)
        const icon = document.createElement('span')
        icon.className = direction === -1 ? 'bi bi-arrow-up' : 'bi bi-arrow-down'
        icon.setAttribute('aria-hidden', 'true')
        merge.append(icon)
        merge.addEventListener('click', () => {
          try {
            const chunks = classroomAnswerChunkRanges(view.state.doc.toString(), question)
            const index = chunks.findIndex(chunk => chunk.id === this.id)
            const id = direction === -1 ? chunks[index - 1]?.id : this.id
            edit({ type: 'merge', id: this.id, direction })
            if (id) focusChunk(id)
          } catch (error) { showError(error.message) }
        })
        return merge
      })
      const stop = document.createElement('button')
      stop.type = 'button'
      stop.className = 'btn btn-sm btn-outline-danger'
      stop.title = 'Stop R execution'
      stop.setAttribute('aria-label', 'Stop')
      stop.hidden = true
      const stopIcon = document.createElement('span')
      stopIcon.className = 'bi bi-stop-fill'
      stopIcon.setAttribute('aria-hidden', 'true')
      stop.append(stopIcon)
      stop.addEventListener('click', () => stopR?.())
      actions.append(run, stop, split, ...merges, remove)
      const editor = document.createElement('div')
      const existing = outputs.get(this.id)
      const output = existing || document.createElement('div')
      output.className = 'classroom-nb-r-output-content'
      outputs.set(this.id, output)
      const content = document.createElement('div')
      content.className = 'classroom-nb-inline-r-content'
      content.append(editor)
      outputObservers.set(block, mountROutput(output, content))
      block.append(actions, content)
      let ran = false
      const execute = () => {
        ran = true
        return runR({ question, id: this.id, source: mounted.get(block).source(), output, button: run, stop, split, remove, merges })
      }
      run.addEventListener('click', execute)
      split.addEventListener('click', () => {
        try {
          const id = `cell-${crypto.randomUUID()}`
          edit({ type: 'split', id: this.id, offset: mounted.get(block).state.selection.main.head, newId: id })
          focusChunk(id)
        } catch (error) { showError(error.message) }
      })
      const mountedEditor = makeR(editor, this.source, source => {
        try { edit({ type: 'source', id: this.id, source }) }
        catch (error) { showError(error.message) }
      }, execute)
      mounted.set(block, mountedEditor)
      if (!existing) this.restore(output, () => !ran && mounted.get(block)?.source() === this.source)
      return block
    }

    restore(output, isCurrent) {
      void restoreR({ question, id: this.id, source: this.source, output, isCurrent })
        .catch(error => showError(`This browser could not restore the R output: ${error.message}`))
    }

    updateDOM(block) {
      if (block.dataset.chunk !== this.id) return false
      // Code that changed somewhere else: its old output goes, and a run of the new code comes with it.
      const changed = mounted.get(block).source() !== this.source
      mounted.get(block).replace(this.source)
      if (changed) {
        const output = outputs.get(this.id)
        output.replaceChildren()
        this.restore(output, () => mounted.get(block)?.source() === this.source && !output.childNodes.length)
      }
      block.querySelector('[data-merge-direction="-1"]').hidden = !this.mergeAbove
      block.querySelector('[data-merge-direction="1"]').hidden = !this.mergeBelow
      return true
    }

    destroy(block) {
      outputObservers.get(block)?.()
      mounted.get(block)?.destroy()
      mounted.delete(block)
    }
  }

  function decorations(state) {
    let ranges
    try { ranges = classroomAnswerChunkRanges(state.doc.toString(), question) }
    catch { return Decoration.none }
    return Decoration.set(ranges.map(chunk => Decoration.replace({
      widget: new RChunk(chunk),
      block: true,
    }).range(chunk.from, chunk.to)), true)
  }

  const chunks = StateField.define({
    create: decorations,
    update(current, transaction) {
      return transaction.docChanged ? decorations(transaction.state) : current
    },
    provide: field => [
      EditorView.decorations.from(field),
      EditorView.atomicRanges.of(editor => editor.state.field(field)),
    ],
  })

  const view = new EditorView({
    parent,
    doc: readClassroomQmdAnswer(read(), question),
    extensions: [
      ...extensions,
      chunks,
      EditorState.changeFilter.of(transaction => {
        if (!transaction.docChanged || transaction.annotation(fromDraft)) return true
        let before
        try { before = classroomAnswerChunkRanges(transaction.startState.doc.toString(), question) }
        catch { return true }
        try {
          const after = classroomAnswerChunkRanges(transaction.newDoc.toString(), question)
          return before.length === after.length &&
            before.every((chunk, index) => chunk.id === after[index].id && chunk.source === after[index].source)
        } catch { return false }
      }),
      EditorView.updateListener.of(update => {
        if (!update.docChanged || update.transactions.every(transaction => transaction.annotation(fromDraft))) return
        try { change(replaceClassroomQmdAnswer(read(), question, update.state.doc.toString())) }
        catch (error) { showError(error.message) }
      }),
    ],
  })

  const editor = {
    view,
    replaceAnswer,
    selectInsert() { activate?.() },
    /** The cells on the page that say they have no result, by id. */
    waiting() {
      return [...parent.querySelectorAll('.classroom-nb-inline-r-chunk')].filter(block => block.querySelector('.classroom-nb-not-run')).map(block => block.dataset.chunk)
    },
    /** Look again for a result of this cell's code as it is now. */
    lookAgain(id) {
      const block = parent.querySelector(`[data-chunk="${id}"]`)
      const source = mounted.get(block)?.source()
      if (source === undefined) return
      const output = outputs.get(id)
      void restoreR({ question, id, source, output, isCurrent: () => mounted.get(block)?.source() === source && Boolean(output.querySelector('.classroom-nb-not-run')) })
        .catch(error => showError(`This browser could not restore the R output: ${error.message}`))
    },
    renderOutputs(preview) {
      for (const disconnect of previewObservers.splice(0)) disconnect()
      for (const block of preview.querySelectorAll('[data-chunk-output]')) {
        const output = outputs.get(block.dataset.chunkOutput)
        if (!output?.childNodes.length) continue
        const copy = output.cloneNode(true)
        copy.querySelectorAll('button').forEach(button => button.remove())
        previewObservers.push(mountROutput(copy, block, true))
      }
    },
    insertR() {
      const id = `cell-${crypto.randomUUID()}`
      edit({ type: 'add', caret: view.state.selection.main.head, newId: id })
      insertPanel?.menu.close()
      focusChunk(id)
    },
    insertMarkdown(markdown, block = false) {
      const result = insertClassroomQmdContent(read(), question, { markdown, block, caret: view.state.selection.main.head })
      change(result.document)
      replaceAnswer(result.document, { anchor: result.caret }, true)
      insertPanel?.menu.close()
      view.focus()
    },
  }

  const activate = insertPanel?.menu.register(insertPanel, () => {
    try { editor.insertR() }
    catch (error) { showError(error.message) }
  })
  if (activate) parent.addEventListener('focusin', activate)
  return editor
}

export function mountClassroomInsertPanel(parent) {
  const doc = parent.ownerDocument
  const menu = doc.createElement('details')
  const summary = doc.createElement('summary')
  const r = doc.createElement('button')
  const actions = doc.createElement('div')
  const drawer = doc.createElement('div')
  menu.className = 'classroom-nb-insert-panel'
  menu.hidden = true
  summary.textContent = '+'
  summary.setAttribute('aria-label', 'Insert into answer')
  r.type = 'button'
  r.className = 'btn classroom-nb-photo-action'
  r.setAttribute('aria-label', 'R chunk')
  r.title = 'Insert R chunk'
  const icon = doc.createElement('img')
  icon.className = 'classroom-nb-r-insert-logo'
  icon.src = rLogo
  icon.alt = ''
  r.append(icon)
  actions.className = 'classroom-nb-insert-actions'
  drawer.className = 'classroom-nb-insert-drawer'
  drawer.append(actions)
  menu.append(summary, drawer)
  menu.addEventListener('pointerdown', event => event.stopPropagation())
  menu.addEventListener('wheel', event => event.stopPropagation())
  parent.append(menu)
  let active
  r.addEventListener('click', () => active?.insertR())
  return {
    close() { menu.open = false },
    destroy() { menu.remove() },
    register({ photoActions, photoTray }, insertR) {
      const entry = { insertR }
      function activate() {
        if (active === entry) return
        active = entry
        actions.replaceChildren(r, photoActions)
        drawer.replaceChildren(actions, photoTray)
        menu.hidden = false
      }
      if (!active) activate()
      return activate
    },
  }
}
