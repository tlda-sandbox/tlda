import MarkdownIt from 'markdown-it'

const markdown = new MarkdownIt()
const sectionId = /^:{3,}\s*\{#(ans-)?(exr-[A-Za-z0-9_-]+)(?=[\s.}])/
const labelOption = /^\s*#\|\s*label:\s*([A-Za-z0-9_-]+)\s*$/
const setupOption = /^\s*#\|\s*setup:\s*true\s*$/
const identityOption = /^\s*#\|\s*(?:label:|autorun:\s*false\s*$)/

function canMerge(first, second, lines) {
  if (!first?.id || !second?.id || first.setup || second.setup ||
      first.info !== second.info || first.question !== second.question) return false
  if (lines.slice(first.end, second.start).some(line => line.trim())) return false
  const retained = new Set(first.options.filter(option => !identityOption.test(option)).map(option => option.trim()))
  return second.options.every(option => identityOption.test(option) || retained.has(option.trim()))
}

function scan(source) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source.split(newline)
  const fences = new Map(markdown.parse(source, {}).filter(token => token.type === 'fence')
    .map(token => [token.map[0], token]))
  const divisions = []
  const answers = new Map()
  const chunks = []
  for (let line = 0; line < lines.length; line++) {
    const token = fences.get(line)
    if (token) {
      const [, end] = token.map
      const section = divisions.findLast(div => div.question)
      if (section && /^\{(?:r|webr)(?:[\s,}])/.test(token.info.trim())) {
        const body = lines.slice(line + 1, end - 1)
        if (!lines[end - 1]?.trim().startsWith(token.markup)) throw new Error('An R chunk has an unclosed fence.')
        const startCode = body.findIndex(option => !/^\s*#\|/.test(option))
        const options = startCode < 0 ? body : body.slice(0, startCode)
        const code = startCode < 0 ? [] : body.slice(startCode)
        chunks.push({
          question: section.question, answer: section.answer,
          id: options.map(option => labelOption.exec(option)).find(Boolean)?.[1],
          setup: options.some(option => setupOption.test(option)),
          start: line, end, options, source: code.join('\n'), info: token.info.trim(),
        })
      }
      line = end - 1
      continue
    }
    if (/^\s*:{3,}\s*\{[^}]*\}/.test(lines[line])) {
      const match = sectionId.exec(lines[line].trim())
      divisions.push({ question: match?.[2], answer: Boolean(match?.[1]), start: line + 1 })
    } else if (/^\s*:{3,}\s*$/.test(lines[line])) {
      const section = divisions.pop()
      if (section?.answer && section.question) answers.set(section.question, { start: section.start, end: line })
    }
  }
  return { lines, newline, chunks, answers }
}

function fenceLines(chunk, source) {
  const code = source.split(/\r?\n/)
  const width = Math.max(3, ...code.map(line => (line.match(/^\s*(`+)/)?.[1].length || 0) + 1))
  const fence = '`'.repeat(width)
  return [fence + chunk.info, ...chunk.options, ...code, fence]
}

export function readSignalsQmdChunks(source) {
  return scan(source).chunks
}

export function prepareSignalsQmdDraft(source) {
  const { lines, newline, chunks, answers } = scan(source)
  const edits = new Map()
  for (const chunk of chunks) {
    if (chunk.answer && !chunk.setup && !chunk.id) {
      edits.set(chunk.start + 1, { remove: 0, insert: [`#| label: cell-${crypto.randomUUID()}`] })
      continue
    }
    if (chunk.answer || chunk.setup || !chunk.id || !answers.has(chunk.question)) continue
    const answerEnd = answers.get(chunk.question).end
    if (!edits.has(answerEnd)) edits.set(answerEnd, { remove: 0, insert: [] })
    edits.get(answerEnd).insert.push('', ...lines.slice(chunk.start, chunk.end), '')
    edits.set(chunk.start, { remove: chunk.end - chunk.start, insert: [] })
  }
  for (const [line, { remove, insert }] of [...edits].sort(([a], [b]) => b - a)) {
    lines.splice(line, remove, ...insert)
  }
  return lines.join(newline)
}

export function readSignalsQmdAnswer(document, question) {
  const { lines, answers } = scan(document)
  const answer = answers.get(question)
  if (!answer) throw new Error('The assignment is missing this answer block.')
  return lines.slice(answer.start, answer.end).join('\n')
}

export function stripSignalsAnswerPlaceholders(document) {
  const { lines, newline, answers } = scan(document)
  for (const { start, end } of answers.values()) {
    for (let line = start; line < end; line++) {
      if (lines[line].trim() === '*(your answer here)*') lines[line] = ''
    }
  }
  return lines.join(newline)
}

export function replaceSignalsQmdAnswer(document, question, text) {
  const { lines, newline, answers } = scan(document)
  const answer = answers.get(question)
  if (!answer) throw new Error('The assignment is missing this answer block.')
  lines.splice(answer.start, answer.end - answer.start, ...text.split(/\r?\n/))
  const next = lines.join(newline)
  if (readSignalsQmdAnswer(next, question) !== text.replaceAll('\r\n', '\n')) {
    throw new Error('The answer contains an unclosed Markdown block.')
  }
  return next
}

export function signalsAnswerChunkRanges(text, question) {
  const wrapper = `::: {#ans-${question}}\n${text}\n:::`
  const lines = text.split('\n')
  const offsets = [0]
  for (const line of lines) offsets.push(offsets.at(-1) + line.length + 1)
  const scanned = scan(wrapper)
  const chunks = scanned.chunks.filter(chunk => chunk.answer && !chunk.setup && chunk.id)
  return chunks.map((chunk, index) => ({
    id: chunk.id, source: chunk.source,
    from: offsets[chunk.start - 1], to: offsets[chunk.end - 1] - 1,
    mergeAbove: canMerge(chunks[index - 1], chunk, scanned.lines),
    mergeBelow: canMerge(chunk, chunks[index + 1], scanned.lines),
  }))
}

function insertIntoAnswer(lines, answer, chunks, caret, insert, block) {
  const answerLines = lines.slice(answer.start, answer.end)
  const text = answerLines.join('\n')
  if (!Number.isSafeInteger(caret) || caret < 0 || caret > text.length) {
    throw new Error('The answer changed. Place the caret again to insert here.')
  }
  const before = text.slice(0, caret)
  const after = text.slice(caret)
  const line = answer.start + before.split('\n').length - 1
  const chunk = chunks.find(chunk => line >= chunk.start && line < chunk.end)
  const column = caret - (before.lastIndexOf('\n') + 1)
  const atChunkBoundary = chunk && ((line === chunk.start && column === 0) ||
    (line === chunk.end - 1 && column === answerLines[line - answer.start].length))
  if (chunk && !atChunkBoundary) {
    throw new Error('Place the answer caret before or after the R chunk.')
  }
  block ||= Boolean(atChunkBoundary)
  const leading = block && !before.endsWith('\n\n') ? (before.endsWith('\n') ? '\n' : '\n\n') : ''
  const trailing = block && !after.startsWith('\n\n') ? (after.startsWith('\n') ? '\n' : '\n\n') : ''
  const position = caret + leading.length
  lines.splice(answer.start, answer.end - answer.start, ...(before + leading + insert + trailing + after).split('\n'))
  return position
}

export function signalsImageMarkdown({ path, name }) {
  if (typeof path !== 'string' || !/^photos\/[A-Za-z0-9_-]+\.(?:png|jpg|webp|heic|heif)$/.test(path)) {
    throw new Error('Choose an image from the answer’s library.')
  }
  const alt = String(name || '').replace(/[\\\[\]]/g, '\\$&').replace(/[\r\n]+/g, ' ')
  return `![${alt}](${path})`
}

export function insertSignalsQmdContent(document, question, { caret, markdown, block }) {
  const { lines, newline, chunks, answers } = scan(document)
  const answer = answers.get(question)
  if (!answer) throw new Error('The assignment is missing this answer block.')
  const start = insertIntoAnswer(lines, answer, chunks, caret, markdown, block)
  return { document: lines.join(newline), caret: start + markdown.length }
}

export function editSignalsQmdChunk(document, question, operation) {
  const { lines, newline, chunks, answers } = scan(document)
  const answer = answers.get(question)
  if (!answer) throw new Error('The assignment is missing this answer block.')
  const editable = chunks.filter(chunk => chunk.question === question && chunk.answer && !chunk.setup)
  function createChunk(info = '{webr}') {
    if (!/^[A-Za-z0-9_-]+$/.test(operation.newId || '') || chunks.some(chunk => chunk.id === operation.newId)) {
      throw new Error('A new R chunk needs a unique label.')
    }
    const options = [`#| label: ${operation.newId}`, '#| autorun: false']
    return { info, options }
  }
  if (operation.type === 'add') {
    const chunk = fenceLines(createChunk(), '')
    const caret = operation.caret ?? lines.slice(answer.start, answer.end).join('\n').length
    insertIntoAnswer(lines, answer, chunks, caret, chunk.join('\n'), true)
    return lines.join(newline)
  }
  const index = editable.findIndex(chunk => chunk.id === operation.id)
  const chunk = editable[index]
  if (!chunk || !operation.id || editable.some((entry, i) => i !== index && entry.id === operation.id)) {
    throw new Error('The answer block needs exactly one editable chunk with this label.')
  }
  switch (operation.type) {
    case 'source':
      if (chunk.source === operation.source) return document
      lines.splice(chunk.start, chunk.end - chunk.start, ...fenceLines(chunk, operation.source))
      break
    case 'split':
      lines.splice(chunk.start, chunk.end - chunk.start,
        ...fenceLines(chunk, chunk.source.slice(0, operation.offset)), '',
        ...fenceLines(createChunk(chunk.info), chunk.source.slice(operation.offset)))
      break
    case 'delete':
      lines.splice(chunk.start, chunk.end - chunk.start)
      break
    case 'merge': {
      if (![-1, 1].includes(operation.direction)) throw new Error('Choose a chunk above or below.')
      const first = editable[index + Math.min(0, operation.direction)]
      const second = editable[index + Math.max(0, operation.direction)]
      if (!canMerge(first, second, lines)) throw new Error('These R chunks cannot be merged without changing the text or their options.')
      const separator = first.source && second.source && !first.source.endsWith('\n') && !second.source.startsWith('\n') ? '\n' : ''
      lines.splice(first.start, second.end - first.start, ...fenceLines(first, first.source + separator + second.source))
      break
    }
    case 'move': {
      const other = editable[index + operation.direction]
      if (!other || ![-1, 1].includes(operation.direction)) return document
      const [first, second] = [chunk, other].sort((a, b) => a.start - b.start)
      const firstLines = lines.slice(first.start, first.end)
      const secondLines = lines.slice(second.start, second.end)
      lines.splice(second.start, second.end - second.start, ...firstLines)
      lines.splice(first.start, first.end - first.start, ...secondLines)
      break
    }
    default:
      throw new Error('Unknown Quarto chunk edit.')
  }
  return lines.join(newline)
}
