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
const FRONTMATTER_RE = /^(---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$))/
const EXECUTABLE_BRACE_RE = /^\{([A-Za-z][A-Za-z0-9_-]*)(?:[\s,}].*)?\}$/
const DOTTED_CLASS_BRACE_RE = /^\{\.([A-Za-z][A-Za-z0-9_-]*)(?:[\s,}].*)?\}$/

export function isWebrDocument(source) {
  const text = String(source || '')
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] || ''
  if (/\blive-html\b/.test(front)) return true
  return /^`{3,}\{webr(?:[\s,}])/m.test(text)
}

export function defaultClassroomChunkInfo(source) {
  return isWebrDocument(source) ? '{webr}' : '{r}'
}

/**
 * Deterministic 32-bit FNV-1a hex fingerprint of normalized source text.
 * Used to detect whether an unsupported-engine cell or its upstream code has
 * been edited since its published saved output was generated.
 */
export function fingerprintChunkSource(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim()
  let hash = 0x811c9dc5
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * Parse a fenced code block info string (e.g. `{r}`, `{webr}`, `{julia}`, `{.julia #sim-phase}`, `r`).
 */
export function parseChunkEngine(info) {
  const trimmed = String(info || '').trim()
  const execMatch = EXECUTABLE_BRACE_RE.exec(trimmed)
  if (execMatch) {
    const engine = execMatch[1].toLowerCase()
    const webr = engine === 'webr'
    const runnableInBrowser = engine === 'r' || webr
    return { engine, executable: true, runnableInBrowser, webr, dotted: false }
  }
  const dottedMatch = DOTTED_CLASS_BRACE_RE.exec(trimmed)
  if (dottedMatch) {
    const engine = dottedMatch[1].toLowerCase()
    return { engine, executable: false, runnableInBrowser: false, webr: false, dotted: true }
  }
  const bare = trimmed.split(/[\s,{]/, 1)[0].toLowerCase()
  return { engine: bare, executable: false, runnableInBrowser: false, webr: false, dotted: false }
}

function parseHeaderAttributes(info) {
  const trimmed = String(info || '').trim()
  const idMatch = /(?:^|[\s{])#([A-Za-z0-9_-]+)(?=[\s.}])/.exec(trimmed)
  const label = idMatch ? idMatch[1].replace(/^cell-/, '') : undefined
  const readAttr = names => {
    for (const name of names) {
      const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s}]+))`, 'i').exec(trimmed)
      if (m) return m[1] ?? m[2] ?? m[3] ?? ''
    }
    return ''
  }
  const savedDataRaw = readAttr(['saved-data', 'tlda-saved-data'])
  const savedData = savedDataRaw ? parseYamlInlineList(savedDataRaw) : []
  const savedOutput = readAttr(['saved-output', 'tlda-saved-output']) || null
  const savedProvenance = readAttr(['saved-provenance', 'saved-source', 'tlda-saved-provenance']) || null
  return { label, savedData, savedOutput, savedProvenance }
}

function unquoteYamlScalar(raw) {
  const s = String(raw || '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  return s
}

function parseYamlInlineList(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1).split(',').map(unquoteYamlScalar).filter(Boolean)
  }
  const single = unquoteYamlScalar(trimmed)
  return single ? [single] : []
}

/**
 * Parse Quarto `#| ...` chunk options including saved-output metadata:
 *   #| saved-data: [results/a.csv, results/b.csv]
 *   #| saved-output: figures/summary.svg
 *   #| saved-provenance: "Julia 1.13 + Balancing.jl"
 */
export function parseChunkSavedOptions(optionsLines = []) {
  const savedData = []
  let savedOutput = null
  let savedProvenance = null
  let collectingList = null

  for (const rawLine of optionsLines) {
    const stripped = String(rawLine || '').replace(/^\s*#\|\s?/, '')
    if (collectingList) {
      const itemMatch = /^\s*-\s+(.+)$/.exec(stripped)
      if (itemMatch) {
        const val = unquoteYamlScalar(itemMatch[1])
        if (val) collectingList.push(val)
        continue
      }
      collectingList = null
    }
    const kv = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(stripped)
    if (!kv) continue
    const key = kv[1].toLowerCase()
    const val = kv[2].trim()
    if (key === 'saved-data' || key === 'tlda-saved-data') {
      if (!val) {
        collectingList = savedData
      } else {
        savedData.push(...parseYamlInlineList(val))
      }
    } else if (key === 'saved-output' || key === 'tlda-saved-output') {
      savedOutput = unquoteYamlScalar(val) || null
    } else if (key === 'saved-provenance' || key === 'saved-source' || key === 'tlda-saved-provenance') {
      savedProvenance = unquoteYamlScalar(val) || null
    }
  }

  return { savedData, savedOutput, savedProvenance }
}

/**
 * Split optional YAML frontmatter from a `.qmd` document without altering
 * either part (`frontmatter + body === source`).
 */
export function splitQmdFrontmatter(source) {
  const text = String(source || '')
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const match = FRONTMATTER_RE.exec(text)
  if (!match) {
    return { frontmatter: '', body: text, newline, bodyLineOffset: 0 }
  }
  const frontmatter = match[1]
  const body = text.slice(frontmatter.length)
  const bodyLineOffset = frontmatter.split(/\r?\n/).length - 1
  return { frontmatter, body, newline, bodyLineOffset }
}

function canMerge(first, second, lines) {
  if (!first?.id || !second?.id || first.setup || second.setup ||
      !first.runnableInBrowser || !second.runnableInBrowser ||
      first.info !== second.info || first.question !== second.question) return false
  if (lines.slice(first.end, second.start).some(line => line.trim())) return false
  const retained = new Set(first.options.filter(option => !identityOption.test(option)).map(option => option.trim()))
  return second.options.every(option => identityOption.test(option) || retained.has(option.trim()))
}

function scan(source, { includeUnsupported = false } = {}) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const lines = source.split(newline)
  const fences = new Map(markdown.parse(source, {}).filter(token => token.type === 'fence')
    .map(token => [token.map[0], token]))
  const divisions = []
  const answers = new Map()
  const chunks = []
  let execIndex = 0
  for (let line = 0; line < lines.length; line++) {
    const token = fences.get(line)
    if (token) {
      const [, end] = token.map
      const section = divisions.findLast(div => div.question)
      const info = token.info.trim()
      const parsed = parseChunkEngine(info)
      const isRunnable = parsed.runnableInBrowser
      const isDisplayRInAnswer = Boolean(section?.answer) && /^r$/i.test(info)
      const bodyPreview = lines.slice(line + 1, end - 1)
      const startCodePreview = bodyPreview.findIndex(option => !/^\s*#\|/.test(option))
      const optionLinesPreview = startCodePreview < 0 ? bodyPreview : bodyPreview.slice(0, startCodePreview)
      const savedFromOpts = parseChunkSavedOptions(optionLinesPreview)
      const headerAttrs = parseHeaderAttributes(info)
      const hasSavedMeta = Boolean(
        savedFromOpts.savedData.length
        || savedFromOpts.savedOutput
        || savedFromOpts.savedProvenance
        || headerAttrs.savedData.length
        || headerAttrs.savedOutput
        || headerAttrs.savedProvenance,
      )
      // Support both `{julia}` (author-built / frozen) and knitr-safe `{.julia}` or `julia`
      // blocks declaring saved outputs/data (zero JuliaCall requirement on ordinary forks!).
      const isUnsupportedCell = includeUnsupported && !parsed.runnableInBrowser && (
        parsed.executable || (Boolean(parsed.engine) && hasSavedMeta)
      )
      if (isRunnable || isDisplayRInAnswer || isUnsupportedCell) {
        const body = bodyPreview
        if (!lines[end - 1]?.trim().startsWith(token.markup)) {
          throw new Error(`A ${parsed.engine || 'code'} chunk has an unclosed fence.`)
        }
        const options = optionLinesPreview
        const code = startCodePreview < 0 ? [] : body.slice(startCodePreview)
        const label = options.map(option => labelOption.exec(option)).find(Boolean)?.[1] || headerAttrs.label || undefined
        const savedData = [...new Set([...headerAttrs.savedData, ...savedFromOpts.savedData])]
        const savedOutput = savedFromOpts.savedOutput || headerAttrs.savedOutput
        const savedProvenance = savedFromOpts.savedProvenance || headerAttrs.savedProvenance
        const sourceText = code.join('\n')
        chunks.push({
          question: section?.question || null,
          answer: Boolean(section?.answer),
          engine: parsed.engine || (isDisplayRInAnswer ? 'r' : ''),
          executable: parsed.executable || isUnsupportedCell,
          runnableInBrowser: parsed.runnableInBrowser,
          webr: parsed.webr,
          displayStarter: isDisplayRInAnswer,
          id: label,
          virtualId: label || `chunk-${execIndex}`,
          execIndex: execIndex++,
          setup: options.some(option => setupOption.test(option)),
          evalDisabled: options.some(option => evalFalseOption.test(option)),
          savedData,
          savedOutput,
          savedProvenance,
          sourceHash: fingerprintChunkSource(sourceText),
          start: line, end, options, source: sourceText, info,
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

/**
 * Scan all executable chunks (both browser-runnable `{r}`/`{webr}` and
 * unsupported-engine chunks like `{julia}` / `{python}`) in an ordinary `.qmd`
 * document body (excluding YAML frontmatter).
 */
export function readNotebookDocumentChunks(source) {
  const { body } = splitQmdFrontmatter(source)
  return scan(body, { includeUnsupported: true }).chunks
    .filter(chunk => chunk.executable)
    .map(chunk => ({ ...chunk, id: chunk.virtualId }))
}

/**
 * Compute per-chunk upstream source hashes over ALL executable chunks (including
 * `#| setup: true` chunks) so published seeding (`seedFromPublished`) and live
 * editor decorations compute identical hashes on an untouched document.
 */
export function computeNotebookUpstreamHashes(sourceOrBody) {
  const chunks = readNotebookDocumentChunks(sourceOrBody)
  const map = new Map()
  let acc = ''
  for (const chunk of chunks) {
    map.set(chunk.id, fingerprintChunkSource(acc))
    acc += `\n[${chunk.id}:${chunk.engine || 'r'}]\n${chunk.source || ''}`
  }
  return map
}

/**
 * Locate `#| setup: true` chunks in a document body so the inline editor can
 * fold hidden setup blocks cleanly instead of exposing raw fenced markdown.
 */
export function notebookSetupChunkRanges(bodyText) {
  const normalized = String(bodyText || '').replaceAll('\r\n', '\n')
  const lines = normalized.split('\n')
  const offsets = [0]
  for (const line of lines) offsets.push(offsets.at(-1) + line.length + 1)
  const scanned = scan(normalized, { includeUnsupported: true })
  return scanned.chunks
    .filter(chunk => chunk.executable && chunk.setup)
    .map(chunk => ({
      id: chunk.virtualId,
      label: chunk.label || chunk.virtualId,
      engine: chunk.engine || 'r',
      includeFalse: chunk.options.some(option => /^\s*#\|\s*include:\s*false\b/i.test(option)),
      source: chunk.source,
      from: offsets[chunk.start],
      to: Math.max(offsets[chunk.start], offsets[chunk.end] - 1),
    }))
}

/** Read the editable body of an ordinary `.qmd` document (everything after YAML frontmatter). */
export function readNotebookDocumentBody(document) {
  return splitQmdFrontmatter(document).body.replaceAll('\r\n', '\n')
}

/** Replace the editable body of an ordinary `.qmd` document while preserving YAML frontmatter. */
export function replaceNotebookDocumentBody(document, text) {
  const { frontmatter, newline } = splitQmdFrontmatter(document)
  const normalized = String(text ?? '').replaceAll('\r\n', '\n')
  // Validate fences are balanced inside the body.
  scan(normalized, { includeUnsupported: true })
  const bodyOut = newline === '\r\n' ? normalized.replaceAll('\n', '\r\n') : normalized
  return frontmatter + bodyOut
}

/**
 * Compute CodeMirror replacement ranges for all editable executable chunks
 * (runnable `{r}`/`{webr}` and unsupported-engine `{julia}`, `{python}`, etc.)
 * inside a document body.
 */
export function notebookDocumentChunkRanges(bodyText) {
  const normalized = String(bodyText || '').replaceAll('\r\n', '\n')
  const lines = normalized.split('\n')
  const offsets = [0]
  for (const line of lines) offsets.push(offsets.at(-1) + line.length + 1)
  const scanned = scan(normalized, { includeUnsupported: true })
  const chunks = scanned.chunks
    .filter(chunk => chunk.executable && !chunk.setup)
    .map(chunk => ({ ...chunk, id: chunk.virtualId }))
  return chunks.map((chunk, index) => ({
    id: chunk.id,
    label: chunk.label || (chunk.id !== `chunk-${chunk.execIndex}` ? chunk.id : null),
    engine: chunk.engine,
    info: chunk.info,
    runnableInBrowser: chunk.runnableInBrowser,
    evalDisabled: chunk.evalDisabled,
    savedData: chunk.savedData,
    savedOutput: chunk.savedOutput,
    savedProvenance: chunk.savedProvenance,
    sourceHash: chunk.sourceHash,
    source: chunk.source,
    from: offsets[chunk.start],
    to: Math.max(offsets[chunk.start], offsets[chunk.end] - 1),
    mergeAbove: canMerge(chunks[index - 1], chunk, scanned.lines),
    mergeBelow: canMerge(chunk, chunks[index + 1], scanned.lines),
  }))
}

/** Insert Markdown into an ordinary `.qmd` document body at `caret`. */
export function insertNotebookDocumentContent(document, { caret, markdown: content, block }) {
  const { frontmatter, body, newline } = splitQmdFrontmatter(document)
  const bodyLines = body.replaceAll('\r\n', '\n').split('\n')
  const scanned = scan(bodyLines.join('\n'), { includeUnsupported: true })
  const range = { start: 0, end: bodyLines.length }
  const start = insertIntoAnswer(bodyLines, range, scanned.chunks, caret, content, block)
  const nextBody = bodyLines.join(newline)
  return { document: frontmatter + nextBody, caret: start + content.length }
}

/**
 * Edit an executable chunk (runnable or unsupported-engine) in an ordinary
 * `.qmd` document body without requiring `#ans-*` callouts.
 */
export function editNotebookDocumentChunk(document, operation) {
  const { frontmatter, body, newline } = splitQmdFrontmatter(document)
  const normalizedBody = body.replaceAll('\r\n', '\n')
  const scanned = scan(normalizedBody, { includeUnsupported: true })
  const lines = scanned.lines
  const editable = scanned.chunks
    .filter(chunk => chunk.executable && !chunk.setup)
    .map(chunk => ({ ...chunk, id: chunk.virtualId }))
  const defaultInfo = operation.info || defaultClassroomChunkInfo(document)

  function createChunk(info = defaultInfo) {
    if (!/^[A-Za-z0-9_-]+$/.test(operation.newId || '') || editable.some(chunk => chunk.id === operation.newId)) {
      throw new Error('A new R chunk needs a unique label.')
    }
    const options = [`#| label: ${operation.newId}`]
    if (/^\{webr(?:[\s,}])/.test(info)) options.push('#| autorun: false')
    return { info, options }
  }

  if (operation.type === 'add') {
    const chunk = fenceLines(createChunk(), operation.source || '')
    const text = lines.join('\n')
    const caret = operation.caret ?? text.length
    insertIntoAnswer(lines, { start: 0, end: lines.length }, scanned.chunks, caret, chunk.join('\n'), true)
    return frontmatter + lines.join(newline)
  }

  const index = editable.findIndex(chunk => chunk.id === operation.id)
  const chunk = editable[index]
  if (!chunk || !operation.id || editable.some((entry, i) => i !== index && entry.id === operation.id)) {
    throw new Error('The notebook needs exactly one chunk with this identifier.')
  }

  switch (operation.type) {
    case 'source':
      if (chunk.source === operation.source) return document
      lines.splice(chunk.start, chunk.end - chunk.start, ...fenceLines(chunk, operation.source))
      break
    case 'split':
      if (!chunk.runnableInBrowser) throw new Error('Only R chunks can be split.')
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
  return frontmatter + lines.join(newline)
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
  if (!answers.size) return source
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
  if (!answers.size) return document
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
    id: chunk.id,
    engine: chunk.engine,
    runnableInBrowser: chunk.runnableInBrowser,
    source: chunk.source,
    from: offsets[chunk.start - 1],
    to: offsets[chunk.end - 1] - 1,
    mergeAbove: canMerge(chunks[index - 1], chunk, scanned.lines),
    mergeBelow: canMerge(chunk, chunks[index + 1], scanned.lines),
  }))
}

function insertIntoAnswer(lines, answer, chunks, caret, insert, block) {
  const answerLines = lines.slice(answer.start, answer.end)
  const text = answerLines.join('\n')
  if (!Number.isSafeInteger(caret) || caret < 0 || caret > text.length) {
    throw new Error('The document changed. Place the caret again to insert here.')
  }
  const before = text.slice(0, caret)
  const after = text.slice(caret)
  const line = answer.start + before.split('\n').length - 1
  const chunk = chunks.find(chunk => line >= chunk.start && line < chunk.end)
  const column = caret - (before.lastIndexOf('\n') + 1)
  const atChunkBoundary = chunk && ((line === chunk.start && column === 0) ||
    (line === chunk.end - 1 && column === answerLines[line - answer.start].length))
  if (chunk && !atChunkBoundary) {
    throw new Error('Place the caret before or after the code chunk.')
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
    throw new Error('Choose an image from the library.')
  }
  const alt = String(name || '').replace(/[\\\[\]]/g, '\\$&').replace(/[\r\n]+/g, ' ')
  return `![${alt}](${path})`
}

export function classroomPdfMarkdown({ path }) {
  if (typeof path !== 'string' || !/^photos\/[A-Za-z0-9_-]+\.pdf$/i.test(path)) {
    throw new Error('Choose a PDF from the library.')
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
