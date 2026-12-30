import { Annotation, EditorState, StateField, Transaction } from '@codemirror/state'
import { isolateHistory } from '@codemirror/commands'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import rLogo from './assets/r-logo.svg'
import {
  classroomAnswerChunkRanges,
  computeNotebookUpstreamHashes,
  editClassroomQmdChunk,
  editNotebookDocumentChunk,
  fingerprintChunkSource,
  insertClassroomQmdContent,
  insertNotebookDocumentContent,
  notebookDocumentChunkRanges,
  notebookSetupChunkRanges,
  readClassroomQmdAnswer,
  readNotebookDocumentBody,
  replaceClassroomQmdAnswer,
  replaceNotebookDocumentBody,
} from '../core/qmd-chunks.mjs'

const fromDraft = Annotation.define()

function mountROutput(output, parent, preview = false) {
  const panel = document.createElement('div')
  panel.className = preview ? 'classroom-nb-r-output-panel classroom-nb-r-preview-output' : 'classroom-nb-r-output-panel'
  const viewport = document.createElement('div')
  viewport.className = 'classroom-nb-r-output'
  viewport.setAttribute('role', 'region')
  viewport.setAttribute('aria-label', 'Cell output')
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

function computeUpstreamHashes(ranges) {
  const map = new Map()
  let acc = ''
  for (const chunk of ranges) {
    map.set(chunk.id, fingerprintChunkSource(acc))
    acc += `\n[${chunk.id}:${chunk.engine || 'r'}]\n${chunk.source || ''}`
  }
  return map
}

export function mountClassroomInlineQmdEditor({
  parent,
  question,
  editableScope = 'answers-only',
  read,
  change,
  makeR,
  makeCode = null,
  runR,
  runAboveR = null,
  stopR = null,
  restoreR,
  savedOutputs = null,
  onSavedOutputChange = null,
  showError,
  extensions = [],
  insertPanel,
}) {
  const isDocumentScope = editableScope === 'document'
  const mounted = new WeakMap()
  const outputs = new Map()
  const outputObservers = new WeakMap()
  const chunkControls = new Map()
  const previewObservers = []
  let lastFocusedChunkId = null

  const readText = doc => (isDocumentScope ? readNotebookDocumentBody(doc) : readClassroomQmdAnswer(doc, question))
  const replaceText = (doc, next) => (isDocumentScope ? replaceNotebookDocumentBody(doc, next) : replaceClassroomQmdAnswer(doc, question, next))
  const scanRanges = bodyText => (isDocumentScope ? notebookDocumentChunkRanges(bodyText) : classroomAnswerChunkRanges(bodyText, question))
  const editChunk = (doc, op) => (isDocumentScope ? editNotebookDocumentChunk(doc, op) : editClassroomQmdChunk(doc, question, op))
  const insertContent = (doc, payload) => (isDocumentScope ? insertNotebookDocumentContent(doc, payload) : insertClassroomQmdContent(doc, question, payload))

  function replaceAnswer(document, selection, keepHistory = false) {
    const current = view.state.doc.toString()
    const next = readText(document)
    if (next === current) return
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
      annotations: [fromDraft.of(true), Transaction.addToHistory.of(keepHistory), isolateHistory.of('full')],
    })
  }

  function edit(operation) {
    const range = operation.type === 'delete'
      ? scanRanges(view.state.doc.toString()).find(chunk => chunk.id === operation.id)
      : null
    const next = editChunk(read(), operation)
    change(next)
    const selection = range ? { anchor: Math.min(range.from, readText(next).length) } : undefined
    replaceAnswer(next, selection, operation.type !== 'source')
    if (range) view.focus()
  }

  function focusChunk(id) {
    let attempts = 0
    const focusNow = () => {
      const block = parent.querySelector(`[data-chunk="${id}"]`)
      const ed = block ? mounted.get(block) : null
      if (!block || !ed) {
        if (attempts++ < 8) requestAnimationFrame(focusNow)
        return false
      }
      if (typeof block.scrollIntoView === 'function') {
        block.scrollIntoView({ block: 'center', behavior: 'instant' })
      }
      ed.focus()
      return true
    }
    if (!focusNow()) {
      requestAnimationFrame(focusNow)
    } else {
      requestAnimationFrame(() => {
        const block = parent.querySelector(`[data-chunk="${id}"]`)
        if (block && !block.contains(document.activeElement)) {
          if (typeof block.scrollIntoView === 'function') {
            block.scrollIntoView({ block: 'center', behavior: 'instant' })
          }
          mounted.get(block)?.focus()
        }
      })
    }
  }

  function collectRunnableChunks(upToId = null) {
    const all = scanRanges(view.state.doc.toString()).filter(chunk => chunk.runnableInBrowser !== false)
    const selected = upToId
      ? (() => {
        const idx = all.findIndex(chunk => chunk.id === upToId)
        return idx >= 0 ? all.slice(0, idx + 1) : []
      })()
      : all
    return selected.map(chunk => {
      let output = outputs.get(chunk.id)
      if (!output) {
        output = document.createElement('div')
        output.className = 'classroom-nb-r-output-content'
        outputs.set(chunk.id, output)
      }
      const controls = chunkControls.get(chunk.id) || null
      const source = controls?.block ? (mounted.get(controls.block)?.source() ?? chunk.source) : chunk.source
      return {
        id: chunk.id,
        source,
        output,
        button: controls?.run || null,
        runAbove: controls?.runAbove || null,
        stop: controls?.stop || null,
        split: controls?.split || null,
        remove: controls?.remove || null,
        merges: controls?.merges || [],
        markRan: controls?.markRan || null,
      }
    })
  }

  class RChunk extends WidgetType {
    constructor({ id, source, mergeAbove, mergeBelow, hasRunAbove = false }) {
      super()
      this.id = id
      this.source = source
      this.mergeAbove = mergeAbove
      this.mergeBelow = mergeBelow
      this.hasRunAbove = hasRunAbove
    }

    eq(other) {
      return other instanceof RChunk && this.id === other.id && this.source === other.source &&
        this.mergeAbove === other.mergeAbove && this.mergeBelow === other.mergeBelow &&
        this.hasRunAbove === other.hasRunAbove
    }

    toDOM() {
      const block = document.createElement('section')
      block.className = 'classroom-nb-inline-r-chunk'
      block.dataset.chunk = this.id
      block.dataset.chunkEngine = 'r'
      const run = document.createElement('button')
      run.type = 'button'
      run.className = 'btn btn-sm btn-outline-secondary'
      run.setAttribute('aria-label', 'Run')
      run.title = 'Run'
      run.innerHTML = '<span class="bi bi-play-fill" aria-hidden="true"></span>'
      const runAbove = runAboveR ? document.createElement('button') : null
      if (runAbove) {
        runAbove.type = 'button'
        runAbove.className = 'btn btn-sm btn-outline-secondary classroom-nb-run-above-btn'
        runAbove.dataset.action = 'run-above'
        runAbove.textContent = 'Run above'
        runAbove.title = 'Run all earlier R cells and this cell'
        runAbove.setAttribute('aria-label', 'Run above and this cell')
        runAbove.hidden = !this.hasRunAbove
      }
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
            const chunks = scanRanges(view.state.doc.toString())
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
      actions.append(run, ...(runAbove ? [runAbove] : []), stop, split, ...merges, remove)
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
      const markRan = () => { ran = true }
      const execute = () => {
        ran = true
        return runR({ question, id: this.id, source: mounted.get(block).source(), output, button: run, runAbove, stop, split, remove, merges })
      }
      run.addEventListener('click', execute)
      if (runAbove) {
        runAbove.addEventListener('click', () => {
          void runAboveR({ question, chunks: collectRunnableChunks(this.id), triggerButton: runAbove })
        })
      }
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
      chunkControls.set(this.id, { block, run, runAbove, stop, split, remove, merges, markRan })
      if (!existing) void restoreR({
        question, id: this.id, source: this.source, output,
        isCurrent: () => !ran && mounted.get(block)?.source() === this.source,
      }).catch(error => showError(`This browser could not restore the R output: ${error.message}`))
      return block
    }

    updateDOM(block) {
      if (block.dataset.chunk !== this.id || block.dataset.chunkEngine !== 'r') return false
      mounted.get(block).replace(this.source)
      block.querySelector('[data-merge-direction="-1"]').hidden = !this.mergeAbove
      block.querySelector('[data-merge-direction="1"]').hidden = !this.mergeBelow
      const runAboveBtn = block.querySelector('[data-action="run-above"]')
      if (runAboveBtn) runAboveBtn.hidden = !this.hasRunAbove
      return true
    }

    destroy(block) {
      if (chunkControls.get(this.id)?.block === block) chunkControls.delete(this.id)
      outputObservers.get(block)?.()
      mounted.get(block)?.destroy()
      mounted.delete(block)
    }
  }

  class UnsupportedChunk extends WidgetType {
    constructor({ id, engine, source, upstreamHash }) {
      super()
      this.id = id
      this.engine = engine || 'code'
      this.source = source
      this.upstreamHash = upstreamHash || ''
    }

    eq(other) {
      return other instanceof UnsupportedChunk
        && this.id === other.id
        && this.engine === other.engine
        && this.source === other.source
        && this.upstreamHash === other.upstreamHash
    }

    toDOM() {
      const block = document.createElement('section')
      block.className = 'classroom-nb-inline-r-chunk classroom-nb-inline-unsupported-chunk'
      block.dataset.chunk = this.id
      block.dataset.chunkEngine = this.engine

      const actions = document.createElement('div')
      actions.className = 'classroom-nb-inline-r-actions classroom-nb-unsupported-actions'

      const engineTag = document.createElement('span')
      engineTag.className = 'classroom-nb-engine-badge'
      engineTag.textContent = `${this.engine} · saved output`

      const restoreBtn = document.createElement('button')
      restoreBtn.type = 'button'
      restoreBtn.className = 'btn btn-sm btn-outline-secondary classroom-nb-restore-saved-btn'
      restoreBtn.dataset.action = 'restore-saved-output'
      restoreBtn.textContent = 'Restore saved output'
      restoreBtn.setAttribute('aria-label', 'Restore saved output')
      restoreBtn.title = `Restore saved output from published build (browser cannot execute ${this.engine})`

      const clearBtn = document.createElement('button')
      clearBtn.type = 'button'
      clearBtn.className = 'btn btn-sm btn-outline-secondary'
      clearBtn.dataset.action = 'clear-saved-output'
      clearBtn.textContent = 'Clear output'
      clearBtn.setAttribute('aria-label', 'Clear saved output')
      clearBtn.title = 'Clear displayed saved output'

      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'btn btn-sm btn-outline-secondary'
      remove.textContent = '×'
      remove.setAttribute('aria-label', `Delete ${this.engine} chunk`)
      remove.title = `Delete ${this.engine} chunk`
      remove.addEventListener('click', () => {
        try { edit({ type: 'delete', id: this.id }) }
        catch (error) { showError(error.message) }
      })

      actions.append(engineTag, restoreBtn, clearBtn, remove)

      const editorHost = document.createElement('div')
      const existing = outputs.get(this.id)
      const output = existing || document.createElement('div')
      output.className = 'classroom-nb-r-output-content'
      outputs.set(this.id, output)

      const content = document.createElement('div')
      content.className = 'classroom-nb-inline-r-content'
      content.append(editorHost)
      outputObservers.set(block, mountROutput(output, content))
      block.append(actions, content)

      const syncDisplay = (action = 'sync') => {
        if (!savedOutputs) {
          engineTag.textContent = `${this.engine} · not runnable in browser`
          restoreBtn.hidden = true
          clearBtn.hidden = true
          return
        }
        const currentSource = mounted.get(block)?.source?.() ?? this.source
        const state = savedOutputs.renderCell({
          id: this.id,
          engine: this.engine,
          currentSource,
          upstreamHash: block.dataset.upstreamHash || this.upstreamHash,
          output,
          action,
        })
        block.dataset.savedOutputState = state.status
        if (!state.hasSaved) {
          engineTag.textContent = `${this.engine} · not runnable in browser`
          restoreBtn.disabled = true
          restoreBtn.textContent = `${this.engine} (not runnable in browser)`
          clearBtn.hidden = true
        } else {
          engineTag.textContent = state.stale
            ? `${this.engine} · stale saved output`
            : `${this.engine} · saved output`
          restoreBtn.disabled = false
          restoreBtn.textContent = 'Restore saved output'
          clearBtn.hidden = !state.visible
        }
        onSavedOutputChange?.()
      }

      block.dataset.upstreamHash = this.upstreamHash
      block._syncSavedDisplay = syncDisplay

      restoreBtn.addEventListener('click', () => syncDisplay('restore'))
      clearBtn.addEventListener('click', () => syncDisplay('clear'))

      const makeEditorFn = makeCode || makeR
      const mountedEditor = makeEditorFn(editorHost, this.source, source => {
        try {
          edit({ type: 'source', id: this.id, source })
          syncDisplay('sync')
        } catch (error) {
          showError(error.message)
        }
      }, () => {
        // Mod-Enter on an unsupported cell never pretends to execute; it restores saved output if available.
        syncDisplay('restore')
      }, { engine: this.engine })
      mounted.set(block, mountedEditor)
      syncDisplay('sync')
      return block
    }

    updateDOM(block) {
      if (block.dataset.chunk !== this.id || block.dataset.chunkEngine !== this.engine) return false
      mounted.get(block).replace(this.source)
      block.dataset.upstreamHash = this.upstreamHash
      block._syncSavedDisplay?.('sync')
      return true
    }

    destroy(block) {
      outputObservers.get(block)?.()
      mounted.get(block)?.destroy()
      mounted.delete(block)
    }
  }

  class SetupChunkFold extends WidgetType {
    constructor({ id, label, source, includeFalse }) {
      super()
      this.id = id
      this.label = label
      this.source = source
      this.includeFalse = includeFalse
    }
    eq(other) {
      return other instanceof SetupChunkFold
        && this.id === other.id
        && this.label === other.label
        && this.source === other.source
        && this.includeFalse === other.includeFalse
    }
    toDOM() {
      const details = document.createElement('details')
      details.className = 'tlda-nb-setup-fold'
      details.dataset.setupChunk = this.id
      const summary = document.createElement('summary')
      summary.textContent = this.includeFalse
        ? `Setup chunk: ${this.label} (hidden in published view)`
        : `Setup chunk: ${this.label}`
      const pre = document.createElement('pre')
      const code = document.createElement('code')
      code.textContent = this.source
      pre.append(code)
      details.append(summary, pre)
      return details
    }
    ignoreEvent() { return true }
  }

  function decorations(state) {
    const bodyText = state.doc.toString()
    let ranges
    try { ranges = scanRanges(bodyText) }
    catch { return Decoration.none }
    const upstreamHashes = isDocumentScope
      ? computeNotebookUpstreamHashes(bodyText)
      : computeUpstreamHashes(ranges)
    let seenRunnableR = false
    const items = ranges.map(chunk => {
      const isRunnable = chunk.runnableInBrowser !== false
      const widget = isRunnable
        ? new RChunk({ ...chunk, hasRunAbove: seenRunnableR })
        : new UnsupportedChunk({
          id: chunk.id,
          engine: chunk.engine,
          source: chunk.source,
          upstreamHash: upstreamHashes.get(chunk.id) || '',
        })
      if (isRunnable) seenRunnableR = true
      return Decoration.replace({ widget, block: true }).range(chunk.from, chunk.to)
    })
    if (isDocumentScope) {
      try {
        for (const setup of notebookSetupChunkRanges(bodyText)) {
          items.push(Decoration.replace({ widget: new SetupChunkFold(setup), block: true }).range(setup.from, setup.to))
        }
      } catch {
        /* ignore malformed setup chunk while user edits */
      }
    }
    items.sort((a, b) => a.from - b.from || a.to - b.to)
    return Decoration.set(items, true)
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
    doc: readText(read()),
    extensions: [
      ...extensions,
      chunks,
      EditorState.changeFilter.of(transaction => {
        if (!transaction.docChanged || transaction.annotation(fromDraft)) return true
        let before
        try { before = scanRanges(transaction.startState.doc.toString()) }
        catch { return true }
        try {
          const after = scanRanges(transaction.newDoc.toString())
          return before.length === after.length &&
            before.every((chunk, index) => chunk.id === after[index].id && chunk.source === after[index].source)
        } catch { return false }
      }),
      EditorView.updateListener.of(update => {
        if (!update.docChanged || update.transactions.every(transaction => transaction.annotation(fromDraft))) return
        try { change(replaceText(read(), update.state.doc.toString())) }
        catch (error) { showError(error.message) }
      }),
    ],
  })

  const editor = {
    view,
    outputs,
    replaceAnswer,
    selectInsert() { activate?.() },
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
    insertR(initialSource = '') {
      const id = `cell-${crypto.randomUUID()}`
      const currentRanges = scanRanges(view.state.doc.toString())
      const focusedRange = lastFocusedChunkId
        ? currentRanges.find(chunk => chunk.id === lastFocusedChunkId)
        : null
      const caret = focusedRange ? focusedRange.to : view.state.selection.main.head
      edit({ type: 'add', caret, newId: id, source: initialSource })
      insertPanel?.menu.close()
      const inserted = scanRanges(view.state.doc.toString()).find(chunk => chunk.id === id)
      if (inserted) {
        view.dispatch({
          effects: EditorView.scrollIntoView(inserted.from, { y: 'center' }),
          annotations: [fromDraft.of(true), Transaction.addToHistory.of(false)],
        })
      }
      focusChunk(id)
      return id
    },
    runAllR(triggerButton = null) {
      if (!runAboveR) return Promise.resolve()
      return runAboveR({ question, chunks: collectRunnableChunks(null), triggerButton })
    },
    insertMarkdown(markdown, block = false) {
      const result = insertContent(read(), { markdown, block, caret: view.state.selection.main.head })
      change(result.document)
      replaceAnswer(result.document, { anchor: result.caret }, true)
      insertPanel?.menu.close()
      view.focus()
    },
  }

  parent.addEventListener('focusin', event => {
    const chunkEl = event.target instanceof Element ? event.target.closest('[data-chunk]') : null
    if (chunkEl && parent.contains(chunkEl)) {
      lastFocusedChunkId = chunkEl.dataset.chunk || null
    } else if (view.contentDOM.contains(event.target)) {
      lastFocusedChunkId = null
    }
  })

  const activate = insertPanel?.menu.register(insertPanel, () => {
    try { editor.insertR() }
    catch (error) { showError(error.message) }
  })
  if (activate) parent.addEventListener('focusin', activate)
  return editor
}

export function mountClassroomInsertPanel(parent, { label = 'Insert into notebook' } = {}) {
  const doc = parent.ownerDocument
  const menu = doc.createElement('details')
  const summary = doc.createElement('summary')
  const r = doc.createElement('button')
  const actions = doc.createElement('div')
  const drawer = doc.createElement('div')
  menu.className = 'classroom-nb-insert-panel'
  menu.hidden = true
  summary.textContent = '+'
  summary.setAttribute('aria-label', label)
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
