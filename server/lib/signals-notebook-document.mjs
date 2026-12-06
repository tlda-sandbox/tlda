const cellId = /^[A-Za-z0-9_-]{1,64}$/

export function createNotebook(assignment, templateRevision, questions) {
  return {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {
      kernelspec: { name: 'ir', display_name: 'R', language: 'R' },
      language_info: { name: 'R' },
      tlda: { assignment, templateRevision },
    },
    cells: questions.flatMap(({ id, title, source }) => [
      { id, cell_type: 'markdown', source: `## ${title}`, metadata: { tlda: { question: id } } },
      codeCell(`${id}-starter`, id, source),
    ]),
  }
}

function codeCell(id, question, source = '') {
  return { id, cell_type: 'code', source, metadata: { tlda: { question } }, execution_count: null, outputs: [] }
}

export function editNotebook(notebook, question, operation) {
  const cells = notebook.cells.slice()
  const section = cells.findIndex(cell => cell.id === question && cell.cell_type === 'markdown')
  if (section < 0) throw new Error('Unknown homework question.')
  const nextSection = cells.findIndex((cell, index) => index > section && cell.cell_type === 'markdown')
  const end = nextSection === -1 ? cells.length : nextSection
  if (operation.type === 'add') {
    cells.splice(end, 0, codeCell(operation.newId, question))
    return { ...notebook, cells }
  }
  const index = cells.findIndex((cell, position) => position > section && position < end && cell.id === operation.id)
  if (index < 0) throw new Error('Unknown code cell for this question.')
  const cell = cells[index]
  switch (operation.type) {
    case 'source':
      cells[index] = { ...cell, source: operation.source }
      break
    case 'execution':
      cells[index] = {
        ...cell,
        execution_count: operation.count,
        metadata: { tlda: { question, executedSource: operation.source } },
        outputs: operation.outputs,
      }
      break
    case 'split':
      cells.splice(index, 1,
        { ...cell, source: cell.source.slice(0, operation.offset) },
        codeCell(operation.newId, question, cell.source.slice(operation.offset)))
      break
    case 'delete':
      cells.splice(index, 1)
      break
    case 'move': {
      const target = index + operation.direction
      if (![-1, 1].includes(operation.direction) || target <= section || target >= end) return notebook
      cells[index] = cells[target]
      cells[target] = cell
      break
    }
    default:
      throw new Error('Unknown notebook edit.')
  }
  return { ...notebook, cells }
}

function text(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.every(line => typeof line === 'string')) return value.join('')
  throw new Error('Notebook text must be a string or a list of lines.')
}

function restoreOutput(output) {
  if (output?.output_type === 'stream' && ['stdout', 'stderr'].includes(output.name)) {
    return { output_type: 'stream', name: output.name, text: text(output.text) }
  }
  if (output?.output_type === 'display_data' || output?.output_type === 'execute_result') {
    if (!output.data || typeof output.data !== 'object' || Array.isArray(output.data) ||
        !output.metadata || typeof output.metadata !== 'object' || Array.isArray(output.metadata)) {
      throw new Error('A saved output has invalid display data.')
    }
    const data = { ...output.data }
    for (const type of ['image/png', 'image/jpeg', 'text/plain']) {
      if (Object.hasOwn(data, type)) data[type] = text(data[type])
    }
    for (const type of ['image/png', 'image/jpeg']) {
      if (Object.hasOwn(data, type) && !/^[A-Za-z0-9+/]+={0,2}$/.test(data[type])) {
        throw new Error('A saved plot has invalid image data.')
      }
    }
    if (output.output_type === 'display_data') return { output_type: output.output_type, data, metadata: output.metadata }
    if (Number.isSafeInteger(output.execution_count) && output.execution_count >= 1) {
      return { output_type: output.output_type, data, metadata: output.metadata, execution_count: output.execution_count }
    }
  }
  if (output?.output_type === 'error' && typeof output.ename === 'string' && typeof output.evalue === 'string' &&
      Array.isArray(output.traceback) && output.traceback.every(line => typeof line === 'string')) {
    return { output_type: 'error', ename: output.ename, evalue: output.evalue, traceback: output.traceback }
  }
  throw new Error('This notebook contains an unsupported output.')
}

export function restoreNotebook(imported, template) {
  const expected = template.metadata.tlda
  const identity = imported?.metadata?.tlda
  if (imported?.nbformat !== 4 || identity?.assignment !== expected.assignment ||
      identity?.templateRevision !== expected.templateRevision || !Array.isArray(imported.cells)) {
    throw new Error('Choose a notebook exported from this assignment revision.')
  }
  const questions = template.cells.filter(cell => cell.cell_type === 'markdown')
  const ids = new Set(questions.map(cell => cell.id))
  let nextQuestion = 0
  let question
  const cells = imported.cells.map(cell => {
    if (cell?.cell_type === 'markdown' && cell.id === questions[nextQuestion]?.id) {
      question = questions[nextQuestion++]
      return question
    }
    const membership = cell?.metadata?.tlda
    if (!question || cell?.cell_type !== 'code' || (membership?.question && membership.question !== question.id) ||
        typeof cell.id !== 'string' || !cellId.test(cell.id) || ids.has(cell.id) || !Array.isArray(cell.outputs)) {
      throw new Error('The notebook has an invalid cell ID, type, or question association.')
    }
    if (cell.execution_count !== null && (!Number.isSafeInteger(cell.execution_count) || cell.execution_count < 1)) {
      throw new Error('The notebook has an invalid execution count.')
    }
    ids.add(cell.id)
    const restored = codeCell(cell.id, question.id, text(cell.source))
    if (typeof membership?.executedSource === 'string') restored.metadata.tlda.executedSource = membership.executedSource
    restored.execution_count = cell.execution_count
    restored.outputs = cell.outputs.map(restoreOutput)
    return restored
  })
  if (nextQuestion !== questions.length) throw new Error('The notebook is missing a homework question.')
  return { ...template, cells }
}
