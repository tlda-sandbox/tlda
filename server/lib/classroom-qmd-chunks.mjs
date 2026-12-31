import MarkdownIt from 'markdown-it'

const randomId = () => globalThis.crypto.randomUUID()

const markdown = new MarkdownIt()
const answerIdRe = /(?:^|[\s{])#(ans-([A-Za-z0-9_-]+))(?=[\s.}])/
const exerciseIdRe = /(?:^|[\s{])#(exr-[A-Za-z0-9_-]+)(?=[\s.}])/
const labelOption = /^\s*#\|\s*label:\s*([A-Za-z0-9_-]+)\s*$/
const setupOption = /^\s*#\|\s*setup:\s*true\s*$/
const evalFalseOption = /^\s*#\|\s*eval:\s*(?:false|!expr\b)/i
const identityOption = /^\s*#\|\s*(?:label:|autorun:\s*false\s*$)/
const placeholderLine = /^\s*\*?\(your answer here\)\*?\s*$/i

export function isWebrDocument(source) {
  const text = String(source || '')
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] || ''
  if (/\blive-html\b/.test(front)) return true
  return /^`{3,}\{webr(?:[\s,}])/m.test(text)
}

export function defaultClassroomChunkInfo(source) {
  return isWebrDocument(source) ? '{webr}' : '{r}'
}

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
      const info = token.info.trim()
      const isRunnable = /^\{(?:r|webr)(?:[\s,}])/.test(info)
      const isDisplayRInAnswer = Boolean(section?.answer) && /^r$/i.test(info)
      if (isRunnable || isDisplayRInAnswer) {
        const body = lines.slice(line + 1, end - 1)
        if (!lines[end - 1]?.trim().startsWith(token.markup)) throw new Error('An R chunk has an unclosed fence.')
        const startCode = body.findIndex(option => !/^\s*#\|/.test(option))
        const options = startCode < 0 ? body : body.slice(0, startCode)
        const code = startCode < 0 ? [] : body.slice(startCode)
        chunks.push({
          question: section?.question || null,
          answer: Boolean(section?.answer),
          webr: /^\{webr(?:[\s,}])/.test(info),
          displayStarter: isDisplayRInAnswer,
          id: options.map(option => labelOption.exec(option)).find(Boolean)?.[1],
          setup: options.some(option => setupOption.test(option)),
          evalDisabled: options.some(option => evalFalseOption.test(option)),
          start: line, end, options, source: code.join('\n'), info,
        })
      }
      line = end - 1
      continue
    }
    const trimmed = lines[line].trim()
    if (/^:{3,}\s*\{[^}]*\}/.test(trimmed)) {
      const ans = answerIdRe.exec(trimmed)
      const exr = ans ? null : exerciseIdRe.exec(trimmed)
      divisions.push({
        question: ans ? ans[2] : exr ? exr[1] : undefined,
        answer: Boolean(ans),
        start: line + 1,
      })
    } else if (/^:{3,}\s*(?:[A-Za-z0-9_-]+)?$/.test(trimmed) && !/^:{3,}\s*$/.test(trimmed)) {
      // Bare class div like `::: solution` still needs balanced closing.
      divisions.push({ question: undefined, answer: false, start: line + 1 })
    } else if (/^:{3,}\s*$/.test(trimmed)) {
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

export function readClassroomQmdChunks(source) {
  return scan(source).chunks
}

export function readClassroomQmdAnswerIds(source) {
  return [...scan(source).answers.keys()]
}

// The downloadable handout may have its own local includes, figure paths,
// and render settings. Carry only the browser's answer bodies into it.
export function fillClassroomHandout(handout, draft) {
  const target = scan(handout)
  const source = scan(draft)
  if (target.answers.size !== source.answers.size || !target.answers.size ||
      [...source.answers.keys()].some(id => !target.answers.has(id))) {
    throw new Error('The handout and browser draft have different answer boxes. The browser draft is unchanged.')
  }
  for (const [id, { start, end }] of [...target.answers].reverse()) {
    const answer = source.answers.get(id)
    target.lines.splice(start, end - start, ...source.lines.slice(answer.start, answer.end))
  }
  return target.lines.join(target.newline)
}

export function extractClassroomPreambleSetup(source) {
  return scan(source).chunks
    .filter(chunk => !chunk.question && !chunk.answer && chunk.setup && !chunk.evalDisabled && chunk.source.trim())
    .map(chunk => chunk.source)
}

/** Code outside every answer that the document runs, each with the question whose answer box comes next. */
export function classroomQmdOutsideCode(source) {
  const { chunks, answers } = scan(source)
  const boxes = [...answers].sort(([, a], [, b]) => a.start - b.start)
  return chunks
    // An interactive {webr} cell runs when the reader runs it, unless it is marked as setup.
    .filter(chunk => !chunk.answer && !chunk.evalDisabled && chunk.source.trim() && (!chunk.webr || chunk.setup))
    .map(chunk => ({ before: boxes.find(([, box]) => box.start > chunk.start)?.[0] ?? null, source: chunk.source }))
}

export function prepareClassroomQmdDraft(source) {
  const { lines, newline, chunks, answers } = scan(source)
  const targetInfo = defaultClassroomChunkInfo(source)
  const edits = new Map()
  const addEdit = (line, edit) => {
    const existing = edits.get(line)
    if (!existing) edits.set(line, edit)
    else edits.set(line, { remove: existing.remove + edit.remove, insert: [...existing.insert, ...edit.insert] })
  }
  for (const chunk of chunks) {
    if (chunk.answer && !chunk.setup) {
      if (chunk.displayStarter) {
        const promoted = {
          info: targetInfo,
          options: [
            `#| label: ${chunk.id || `cell-${randomId()}`}`,
            ...(targetInfo === '{webr}' ? ['#| autorun: false'] : []),
            ...chunk.options,
          ],
        }
        addEdit(chunk.start, { remove: chunk.end - chunk.start, insert: fenceLines(promoted, chunk.source) })
        continue
      }
      if (!chunk.id) {
        addEdit(chunk.start + 1, { remove: 0, insert: [`#| label: cell-${randomId()}`] })
      }
      continue
    }
    // Move editable {webr} chunks authored inside an exercise div (like Signals)
    // into its corresponding answer block so Positron and browser share one QMD.
    // Ordinary {r} chunks inside exercise prompts are read-only prompt figures.
    if (!chunk.answer && chunk.webr && !chunk.setup && chunk.question && answers.has(chunk.question)) {
      const answerEnd = answers.get(chunk.question).end
      const chunkLines = chunk.id
        ? lines.slice(chunk.start, chunk.end)
        : [lines[chunk.start], `#| label: cell-${randomId()}`, ...lines.slice(chunk.start + 1, chunk.end)]
      addEdit(answerEnd, { remove: 0, insert: ['', ...chunkLines, ''] })
      addEdit(chunk.start, { remove: chunk.end - chunk.start, insert: [] })
    }
  }
  for (const [line, { remove, insert }] of [...edits].sort(([a], [b]) => b - a)) {
    lines.splice(line, remove, ...insert)
  }
  return lines.join(newline)
}

export function readClassroomQmdAnswer(document, question) {
  const { lines, answers } = scan(document)
  const answer = answers.get(question)
  if (!answer) throw new Error('The assignment is missing this answer block.')
  return lines.slice(answer.start, answer.end).join('\n')
}

export function stripClassroomAnswerPlaceholders(document) {
  const { lines, newline, answers } = scan(document)
  for (const { start, end } of answers.values()) {
    for (let line = start; line < end; line++) {
      if (placeholderLine.test(lines[line])) lines[line] = ''
    }
  }
  return lines.join(newline)
}

export function replaceClassroomQmdAnswer(document, question, text) {
  const { lines, newline, answers } = scan(document)
  const answer = answers.get(question)
  if (!answer) throw new Error('The assignment is missing this answer block.')
  lines.splice(answer.start, answer.end - answer.start, ...text.split(/\r?\n/))
  const next = lines.join(newline)
  if (readClassroomQmdAnswer(next, question) !== text.replaceAll('\r\n', '\n')) {
    throw new Error('The answer contains an unclosed Markdown block.')
  }
  return next
}

export function classroomAnswerChunkRanges(text, question) {
  const wrapper = `::: {#ans-${question}}\n${text}\n:::`
  const lines = text.split('\n')
  const offsets = [0]
  for (const line of lines) offsets.push(offsets.at(-1) + line.length + 1)
  const scanned = scan(wrapper)
  const chunks = scanned.chunks.filter(chunk => chunk.answer && !chunk.setup && !chunk.displayStarter && chunk.id)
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

export function classroomImageMarkdown({ path, name }) {
  if (typeof path !== 'string' || !/^photos\/[A-Za-z0-9_-]+\.(?:png|jpg|webp|heic|heif|svg)$/.test(path)) {
    throw new Error('Choose an image from the answer’s library.')
  }
  const alt = String(name || '').replace(/[\\\[\]]/g, '\\$&').replace(/[\r\n]+/g, ' ')
  return `![${alt}](${path})`
}

export function classroomPdfMarkdown({ path }) {
  if (typeof path !== 'string' || !/^photos\/[A-Za-z0-9_-]+\.pdf$/i.test(path)) {
    throw new Error('Choose a PDF from the answer’s library.')
  }
  return `<embed src="${path}" type="application/pdf" width="100%" height="600">`
}

export function insertClassroomQmdContent(document, question, { caret, markdown: content, block }) {
  const { lines, newline, chunks, answers } = scan(document)
  const answer = answers.get(question)
  if (!answer) throw new Error('The assignment is missing this answer block.')
  const start = insertIntoAnswer(lines, answer, chunks, caret, content, block)
  return { document: lines.join(newline), caret: start + content.length }
}

export function editClassroomQmdChunk(document, question, operation) {
  const { lines, newline, chunks, answers } = scan(document)
  const answer = answers.get(question)
  if (!answer) throw new Error('The assignment is missing this answer block.')
  const editable = chunks.filter(chunk => chunk.question === question && chunk.answer && !chunk.setup && !chunk.displayStarter)
  const defaultInfo = operation.info || defaultClassroomChunkInfo(document)
  function createChunk(info = defaultInfo) {
    if (!/^[A-Za-z0-9_-]+$/.test(operation.newId || '') || chunks.some(chunk => chunk.id === operation.newId)) {
      throw new Error('A new R chunk needs a unique label.')
    }
    const options = [`#| label: ${operation.newId}`]
    if (/^\{webr(?:[\s,}])/.test(info)) options.push('#| autorun: false')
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
