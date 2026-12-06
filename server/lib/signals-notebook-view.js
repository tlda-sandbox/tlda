import { editNotebook, restoreNotebook } from './signals-notebook-document.mjs'
import { signalsNotebookR } from './signals-notebook-r'
import { openNotebookDraft } from './signals-notebook-save'

export async function mountSignalsNotebook({
  endpoint, regions, toolbar, makeEditor, setupByQuestion, addPlot, playAudio, element,
}) {
  const editors = new Map()
  const engine = signalsNotebookR(setupByQuestion)
  const status = element('output')
  status.setAttribute('aria-live', 'polite')
  const retry = button('Retry save', () => void draft.save())
  retry.hidden = true
  const download = button('Download notebook', () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(draft.document, null, 2)], { type: 'application/x-ipynb+json' }))
    const link = element('a', '', { href: url, download: 'homework-signals.ipynb' })
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  })
  const upload = element('input', '', { type: 'file', accept: '.ipynb', hidden: true })
  const restore = button('Restore notebook', () => upload.click())
  upload.addEventListener('change', async () => {
    const file = upload.files?.[0]
    upload.value = ''
    if (!file || running) return
    try {
      const notebook = restoreNotebook(JSON.parse(await file.text()), draft.document)
      if (running) return
      runCount = Math.max(runCount, ...notebook.cells.map(cell => cell.execution_count || 0))
      for (const entry of editors.values()) entry.view.destroy()
      editors.clear()
      draft.update(notebook)
      render()
    } catch (error) {
      status.value = error.message
    }
  })
  toolbar.append(download, restore, upload, retry, status)
  toolbar.append(element('p', 'Runs share one R session. After reopening the page, run cells again to rebuild R objects.'))
  download.disabled = restore.disabled = true
  const draft = await openNotebookDraft(endpoint, (message, canRetry = false) => {
    status.value = message
    retry.hidden = !canRetry
  })
  download.disabled = restore.disabled = false
  let running
  let runCount = Math.max(0, ...draft.document.cells.map(cell => cell.execution_count || 0))

  function button(label, act) {
    const control = element('button', label, { type: 'button', className: 'btn btn-sm btn-outline-secondary' })
    control.addEventListener('click', act)
    return control
  }

  function apply(question, operation, structural = false) {
    const next = editNotebook(draft.document, question, operation)
    if (next === draft.document) return
    draft.update(next)
    if (structural) render()
  }

  async function run(question, id) {
    if (running) return
    const { source } = draft.document.cells.find(cell => cell.id === id)
    running = id
    render()
    let outputs
    try {
      outputs = await engine.run(question, source, question === 'exr-signal-audio' ? playAudio : null)
    } catch (error) {
      outputs = [{ output_type: 'error', ename: 'R', evalue: error.message, traceback: [] }]
    }
    running = undefined
    apply(question, { type: 'execution', id, source, count: ++runCount, outputs }, true)
  }

  function renderOutput(question, panel, cell) {
    const rendered = cell.outputs.map(output => {
      const mime = ['image/png', 'image/jpeg'].find(type => output.data?.[type])
      if (mime) {
        const data = `data:${mime};base64,${output.data[mime]}`
        const figure = element('div')
        figure.append(element('img', '', { src: data, alt: 'R plot', className: 'img-fluid' }))
        if (mime === 'image/png') {
          figure.append(button('Save to library', async () => {
            try { await addPlot(question, await (await fetch(data)).blob()) }
            catch (error) { status.value = error.message }
          }))
        }
        return figure
      }
      const text = output.text ?? output.data?.['text/plain'] ?? output.evalue
      return text ? element('pre', text) : null
    }).filter(Boolean)
    panel.replaceChildren(...rendered)
    if (rendered.length && cell.metadata.tlda.executedSource != null && cell.metadata.tlda.executedSource !== cell.source) {
      panel.prepend(element('p', 'Output from the previous run.'))
    }
  }

  function mount(cell, question) {
    const div = element('div', '', { className: 'signals-notebook-cell' })
    const controls = element('div', '', { className: 'signals-notebook-controls' })
    const host = element('div', '', { className: 'signals-answer-editor' })
    const output = element('div')
    const runButton = button('Run', () => void run(question, cell.id))
    const view = makeEditor(host, cell.source, source => {
      apply(question, { type: 'source', id: cell.id, source })
      renderOutput(question, output, draft.document.cells.find(current => current.id === cell.id))
    }, () => void run(question, cell.id))
    const split = button('Split at cursor', () => apply(question, {
      type: 'split', id: cell.id, newId: crypto.randomUUID(), offset: view.state.selection.main.head,
    }, true))
    const up = button('Move up', () => apply(question, { type: 'move', id: cell.id, direction: -1 }, true))
    const down = button('Move down', () => apply(question, { type: 'move', id: cell.id, direction: 1 }, true))
    const remove = button('Delete cell', () => apply(question, { type: 'delete', id: cell.id }, true))
    controls.append(runButton, split, up, down, remove)
    div.append(controls, host, output)
    return { div, view, output, runButton, split, up, down, remove }
  }

  for (const [question, region] of regions) {
    region.cells = element('div')
    region.add = button('Add code cell', () => apply(question, { type: 'add', newId: crypto.randomUUID() }, true))
    region.root.append(region.cells, region.add)
  }

  function render() {
    const cells = draft.document.cells.filter(cell => cell.cell_type === 'code')
    for (const [id, entry] of editors) {
      if (cells.some(cell => cell.id === id)) continue
      entry.view.destroy()
      entry.div.remove()
      editors.delete(id)
    }
    restore.disabled = Boolean(running)
    for (const [question, region] of regions) {
      region.add.disabled = Boolean(running)
      const visible = cells.filter(cell => cell.metadata.tlda.question === question)
      visible.forEach((cell, index) => {
        if (!editors.has(cell.id)) editors.set(cell.id, mount(cell, question))
        const entry = editors.get(cell.id)
        if (region.cells.children[index] !== entry.div) {
          region.cells.insertBefore(entry.div, region.cells.children[index] || null)
        }
        entry.view.replace(cell.source)
        entry.runButton.textContent = running === cell.id ? 'Running…' : 'Run'
        entry.runButton.disabled = entry.split.disabled = entry.remove.disabled = Boolean(running)
        entry.up.disabled = Boolean(running) || index === 0
        entry.down.disabled = Boolean(running) || index === visible.length - 1
        renderOutput(question, entry.output, cell)
      })
    }
  }
  render()
}
