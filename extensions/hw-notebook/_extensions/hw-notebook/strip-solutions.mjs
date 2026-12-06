// Pure pre-render solution stripper for standalone Quarto homework notebooks.
// Runs BEFORE Quarto / knitr executes R so solution-only code chunks never run
// and can never write figures, files, or side effects into student outputs.
// Zero external dependencies (runs in Node >= 18 or Deno).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const FENCE_RE = /^(:{3,})(.*)$/
const CODE_FENCE_RE = /^[ \t]*(`{3,}|~{3,})/
const SOLUTION_ONLY_MARKER_RE = /^\s*#\s*(?:hw|tlda)-solution-only:\s*(begin|end)\s*$/i
const SOLUTION_CLASSES = new Set(['callout-solution', 'solution'])
const STARTER_CLASSES = new Set(['callout-starter', 'starter'])
const EXERCISE_CLASSES = new Set(['callout-exercise', 'exercise'])
const DISCUSSION_CLASSES = new Set(['discussion'])

function parseDivAttrs(rest) {
  let text = String(rest || '').trim()
  if (text.startsWith('{') && text.endsWith('}')) {
    text = text.slice(1, -1).trim()
  }
  const classes = new Set()
  let id = null
  for (const token of text.split(/\s+/).filter(Boolean)) {
    if (token.startsWith('#')) id = token.slice(1)
    else if (token.startsWith('.')) classes.add(token.slice(1))
    else if (!token.includes('=')) classes.add(token)
  }
  return { classes, id }
}

/**
 * Remove HTML authoring comments (`<!-- ... -->`) outside fenced code blocks,
 * inline backticks, and `<script>` / `<style>` elements.
 */
function stripAuthoringComments(text) {
  const pattern = /(^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]{0,3}\2[ \t]*$|(`+)(?:(?!\3)[\s\S])*?\3|<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>)|<!--[\s\S]*?-->/gim
  return String(text || '').replace(pattern, (match, literal) => literal || '')
}

/**
 * Omit `# hw-solution-only: begin` ... `# hw-solution-only: end` (and
 * `# tlda-solution-only: ...`) regions inside executable R chunks.
 */
function stripSolutionOnlyRegions(text) {
  const lines = String(text || '').split(/\r?\n/)
  const out = []
  let inRChunk = false
  let fence = ''
  let suppress = false

  for (const line of lines) {
    const trimmed = line.trim()
    const codeMatch = !inRChunk && line.match(/^[ \t]*(`{3,}|~{3,})\{\s*(?:r|webr)(?:[\s,}]|$)/i)
    if (codeMatch) {
      inRChunk = true
      fence = codeMatch[1]
    } else if (inRChunk && trimmed.startsWith(fence) && new RegExp(`^${fence[0]}{${fence.length},}$`).test(trimmed)) {
      if (suppress) throw new Error('Unterminated solution-only region inside R chunk.')
      inRChunk = false
      fence = ''
    }

    const marker = inRChunk ? line.match(SOLUTION_ONLY_MARKER_RE) : null
    if (marker) {
      const begin = marker[1].toLowerCase() === 'begin'
      if (begin === suppress) throw new Error('Nested or unmatched solution-only region marker.')
      suppress = begin
      continue
    }
    if (!suppress) out.push(line)
  }
  if (suppress) throw new Error('Unterminated solution-only region.')
  return out.join('\n')
}

const BUILTIN_QUARTO_FORMATS = new Set([
  'html', 'pdf', 'docx', 'epub', 'revealjs', 'beamer', 'pptx', 'typst', 'gfm', 'commonmark',
])

/**
 * Replace an extension-specific top-level `format:` declaration (such as
 * `format: live-html` or `format: hw-notebook-html`) with portable
 * `format: html` so the emitted student `.qmd` renders both under
 * `quarto render --to hw-notebook-html` and locally in an empty folder with
 * standard Quarto + R/knitr (without requiring unbundled format extensions).
 */
function normalizeStudentFrontMatterFormat(text) {
  const fmMatch = String(text || '').match(/^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/)
  if (!fmMatch) return text
  const [, open, body, close] = fmMatch
  const lines = body.split(/\r?\n/)
  const out = []
  let i = 0
  let changed = false

  while (i < lines.length) {
    const line = lines[i]
    const formatLine = line.match(/^format\s*:\s*(.*)$/)
    if (!formatLine) {
      out.push(line)
      i++
      continue
    }
    const inlineVal = formatLine[1].trim().replace(/^["']|["']$/g, '')
    if (inlineVal) {
      if (!BUILTIN_QUARTO_FORMATS.has(inlineVal.toLowerCase())) {
        out.push('format: html')
        changed = true
      } else {
        out.push(line)
      }
      i++
      continue
    }
    // Multi-line `format:` block: collect indented children
    const block = [line]
    let j = i + 1
    let hasExtensionFormat = false
    while (j < lines.length && (/^[ \t]+/.test(lines[j]) || lines[j].trim() === '')) {
      const child = lines[j]
      const childKey = child.match(/^[ \t]{1,4}([^\s:#]+)\s*:/)
      if (childKey && !BUILTIN_QUARTO_FORMATS.has(childKey[1].toLowerCase())) {
        hasExtensionFormat = true
      }
      block.push(child)
      j++
    }
    if (hasExtensionFormat) {
      out.push('format: html')
      changed = true
    } else {
      out.push(...block)
    }
    i = j
  }

  if (!changed) return text
  return `${open}${out.join('\n')}${close}${text.slice(fmMatch[0].length)}`
}

/**
 * Strip all `.callout-solution` / `.solution` / `#sol-...` blocks (and
 * `.discussion` blocks) from a master homework `.qmd` BEFORE Quarto runs knitr,
 * replacing each solution with a `#ans-<id>` `.callout-answer` div seeded with
 * any preceding `.callout-starter` content (or `*(your answer here)*`).
 */
export function stripHomeworkSolutions(sourceText, { preserveFormat = false } = {}) {
  const withoutComments = stripSolutionOnlyRegions(stripAuthoringComments(sourceText))
  const cleaned = preserveFormat ? withoutComments : normalizeStudentFrontMatterFormat(withoutComments)
  const lines = cleaned.split(/\r?\n/)
  const out = []
  const stack = []

  let inCode = false
  let codeFence = ''
  let suppressDepth = null
  let discussionDepth = null
  let starterDepth = null
  let starterLines = null
  let starterInsertIndex = null
  let starterExerciseId = null
  let lastExerciseId = null
  let fallbackCounter = 0

  const answerIds = []
  const usedIds = new Set()
  const warnings = []

  function allocateAnswerId(exerciseId) {
    let base = exerciseId ? `ans-${exerciseId}` : `ans-q${++fallbackCounter}`
    if (!usedIds.has(base)) {
      usedIds.add(base)
      return base
    }
    let suffix = 2
    while (usedIds.has(`${base}-${suffix}`)) suffix++
    const unique = `${base}-${suffix}`
    usedIds.add(unique)
    return unique
  }

  function makeAnswerBlock(answerId, bodyLines) {
    const body = bodyLines && bodyLines.some(l => l.trim().length > 0)
      ? bodyLines
      : ['*(your answer here)*']
    return [
      `::: {#${answerId} .callout-answer .callout-note title="Answer"}`,
      '',
      ...body,
      '',
      ':::',
    ]
  }

  function flushPendingStarter() {
    if (starterLines === null) return
    const answerId = allocateAnswerId(starterExerciseId || lastExerciseId)
    answerIds.push(answerId)
    const block = makeAnswerBlock(answerId, starterLines)
    out.splice(starterInsertIndex, 0, ...block)
    starterLines = null
    starterInsertIndex = null
    starterExerciseId = null
    lastExerciseId = null
  }

  for (const line of lines) {
    const codeMatch = line.match(CODE_FENCE_RE)
    if (codeMatch) {
      const marker = codeMatch[1]
      if (!inCode) {
        inCode = true
        codeFence = marker
      } else if (line.trimStart().startsWith(codeFence) && marker.length >= codeFence.length) {
        inCode = false
        codeFence = ''
      }
      if (suppressDepth !== null || discussionDepth !== null) continue
      if (starterDepth !== null) {
        starterLines.push(line)
        continue
      }
      out.push(line)
      continue
    }

    if (inCode) {
      if (suppressDepth !== null || discussionDepth !== null) continue
      if (starterDepth !== null) {
        starterLines.push(line)
        continue
      }
      out.push(line)
      continue
    }

    const fenceMatch = line.trimStart().match(FENCE_RE)
    if (fenceMatch) {
      const rest = fenceMatch[2].trim()
      const isClose = rest === '' || /^:+$/.test(rest)

      if (!isClose) {
        const { classes, id } = parseDivAttrs(rest)
        const depth = stack.length + 1
        stack.push({ depth, classes, id })

        if (suppressDepth !== null || discussionDepth !== null) continue
        if (starterDepth !== null) {
          starterLines.push(line)
          continue
        }

        const isDiscussion = [...classes].some(c => DISCUSSION_CLASSES.has(c))
        if (isDiscussion) {
          discussionDepth = depth
          continue
        }

        const isExercise = [...classes].some(c => EXERCISE_CLASSES.has(c)) || (id && id.startsWith('exr-'))
        if (isExercise) {
          flushPendingStarter()
          lastExerciseId = id || null
          out.push(line)
          continue
        }

        const isStarter = [...classes].some(c => STARTER_CLASSES.has(c))
        if (isStarter) {
          flushPendingStarter()
          starterDepth = depth
          starterLines = []
          starterExerciseId = lastExerciseId
          continue
        }

        const isSolution = [...classes].some(c => SOLUTION_CLASSES.has(c)) || (id && id.startsWith('sol-'))
        if (isSolution) {
          suppressDepth = depth
          continue
        }

        out.push(line)
        continue
      }

      // Closing fence `:::`
      const popped = stack.pop()
      const closedDepth = popped ? popped.depth : 0

      if (discussionDepth !== null) {
        if (closedDepth === discussionDepth) discussionDepth = null
        continue
      }

      if (suppressDepth !== null) {
        if (closedDepth === suppressDepth) {
          suppressDepth = null
          const govId = starterExerciseId || lastExerciseId
          const answerId = allocateAnswerId(govId)
          if (!govId) warnings.push(`Solution replaced with generated id #${answerId} (no governing #exr-... exercise id).`)
          answerIds.push(answerId)
          const block = makeAnswerBlock(answerId, starterLines)
          out.push(...block)
          starterLines = null
          starterInsertIndex = null
          starterExerciseId = null
          lastExerciseId = null
        }
        continue
      }

      if (starterDepth !== null) {
        if (closedDepth === starterDepth) {
          starterDepth = null
          starterInsertIndex = out.length
        } else {
          starterLines.push(line)
        }
        continue
      }

      out.push(line)
      continue
    }

    if (suppressDepth !== null || discussionDepth !== null) continue
    if (starterDepth !== null) {
      starterLines.push(line)
      continue
    }

    out.push(line)
  }

  flushPendingStarter()
  const studentQmd = `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`

  // Fail-closed sanity check: zero solution divs may remain in the student QMD.
  if (/^:{3,}\s*\{[^}]*(?:\.(?:callout-solution|solution)\b|#sol-)/m.test(studentQmd)) {
    throw new Error('Solution block remained after pre-render stripping; refusing to emit student handout.')
  }

  return {
    studentQmd,
    answerCount: answerIds.length,
    answerIds,
    warnings,
  }
}

/**
 * Extract local asset paths referenced by a stripped student QMD (images,
 * includes — both relative and project-root `/...` — audio/data files,
 * stylesheets, Lua filters, YAML `resources` / `webr.resources`).
 * Ignores remote URLs, data URIs, and paths with `..` traversal segments.
 */
export function collectStudentAssetRefs(qmdText) {
  const refs = new Set()
  const addRef = (raw, { allowRootRelative = false } = {}) => {
    const clean = String(raw || '').trim().replace(/^["']|["']$/g, '').split('?')[0].split('#')[0].trim()
    if (!clean || /^(?:https?:|data:|mailto:|javascript:|#)/i.test(clean)) return
    if (clean.startsWith('/') && !allowRootRelative) return
    const segments = clean.replace(/^\/+/, '').split('/')
    if (segments.some(seg => seg === '..')) return
    refs.add(clean)
  }

  // Front matter resources / webr.resources / filters / css / bibliography / csl / include-in-header
  const fm = String(qmdText || '').match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)
  if (fm) {
    const lines = fm[1].split(/\r?\n/)
    let listKeyIndent = null
    for (const line of lines) {
      if (!line.trim() || /^\s*#/.test(line)) continue
      const indent = line.length - line.trimStart().length
      const trimmed = line.trimStart()
      const keyMatch = trimmed.match(/^(resources|filters|css|bibliography|csl|include-in-header)\s*:\s*(.*)$/)
      if (keyMatch) {
        const rest = keyMatch[2].trim()
        if (!rest) {
          listKeyIndent = indent
        } else {
          listKeyIndent = null
          if (rest.startsWith('[') && rest.endsWith(']')) {
            for (const item of rest.slice(1, -1).split(',')) addRef(item)
          } else {
            addRef(rest)
          }
        }
        continue
      }
      if (listKeyIndent !== null) {
        if (indent > listKeyIndent && /^-\s+(.+)$/.test(trimmed)) {
          const item = trimmed.replace(/^-\s+/, '').trim()
          if (!item.includes(':') && !item.startsWith('{')) addRef(item)
          continue
        }
        if (indent <= listKeyIndent) listKeyIndent = null
      }
    }
  }

  // Markdown images, local media/data links, Quarto includes, HTML src/href
  for (const m of String(qmdText || '').matchAll(/!\[[^\]]*\]\(\s*<?([^)>\s]+)>?/g)) addRef(m[1])
  for (const m of String(qmdText || '').matchAll(/(?<!!)\[[^\]]*\]\(\s*<?([^)>\s]+)>?/g)) {
    if (/\.(?:wav|mp3|ogg|csv|tsv|rds|rdata|json|txt|png|jpe?g|webp|svg|pdf|qmd|r)$/i.test(m[1])) {
      addRef(m[1])
    }
  }
  for (const m of String(qmdText || '').matchAll(/\{\{<\s*include\s+(?:"([^"]+)"|'([^']+)'|([^\s>]+))\s*>\}\}/g)) {
    addRef(m[1] || m[2] || m[3], { allowRootRelative: true })
  }
  for (const m of String(qmdText || '').matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/gi)) addRef(m[1])

  // Common R data/media reads inside remaining (non-solution!) chunks
  for (const m of String(qmdText || '').matchAll(/\b(?:read\.csv|read_csv|readRDS|readLines|source|readBin|load|file\.size|include_graphics)\s*\(\s*["']([^"']+)["']/g)) {
    addRef(m[1])
  }

  return [...refs]
}

/**
 * Safely escape a QMD document for embedding inside a
 * `<script type="application/x-quarto-qmd" data-hw-notebook-source>` element.
 */
export function escapeScriptTagContent(text) {
  return String(text || '').replace(/<\/(script)/gi, '<\\/$1')
}

// CLI compatibility (`node strip-solutions.mjs [--web] <master.qmd> <output.qmd>`)
// so tlda's Classroom handout derivation and course pipelines can invoke this
// stripper directly as `--handout-generator` / `handoutFilter` without Python.
if (
  typeof process !== 'undefined'
  && Array.isArray(process.argv)
  && process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2)
  let webMode = false
  const positional = []
  for (const arg of args) {
    if (arg === '--web') webMode = true
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node strip-solutions.mjs [--web] <master.qmd> <output.qmd>')
      process.exit(0)
    } else if (!arg.startsWith('-')) {
      positional.push(arg)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  const [inputPath, outputPath] = positional
  if (!inputPath || !outputPath) {
    throw new Error('Usage: node strip-solutions.mjs [--web] <master.qmd> <output.qmd>')
  }
  const master = readFileSync(resolve(inputPath), 'utf8')
  const { studentQmd } = stripHomeworkSolutions(master, { preserveFormat: webMode })
  const dest = resolve(outputPath)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, studentQmd, 'utf8')
}
