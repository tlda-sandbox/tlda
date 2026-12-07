// Pure pre-render solution stripper for standalone Quarto homework notebooks.
// Runs BEFORE Quarto / knitr executes R so solution-only code chunks never run
// and can never write figures, files, or side effects into student outputs.
// Zero external dependencies (runs in Node >= 18 or Deno).

import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const FENCE_RE = /^(:{3,})(.*)$/
const CODE_FENCE_RE = /^[ \t]*(`{3,}|~{3,})/
const SOLUTION_ONLY_MARKER_RE = /^\s*#\s*(?:hw|tlda)-solution-only:\s*(begin|end)\s*$/i
const SOLUTION_CLASSES = new Set(['callout-solution', 'solution'])
const STARTER_CLASSES = new Set(['callout-starter', 'starter'])
const EXERCISE_CLASSES = new Set(['callout-exercise', 'exercise'])
const DISCUSSION_CLASSES = new Set(['discussion'])

const SOLUTION_PATH_RE = /(?:^|[/. _-])solutions?(?:[/. _-]|$)/i

const BUILTIN_QUARTO_FORMATS = new Set([
  'html', 'pdf', 'docx', 'epub', 'revealjs', 'beamer', 'pptx', 'typst', 'gfm', 'commonmark',
])

const BUILTIN_QUARTO_THEMES = new Set([
  'default', 'cerulean', 'cosmo', 'cyborg', 'darkly', 'flatly', 'journal',
  'litera', 'lumen', 'lux', 'materia', 'minty', 'morph', 'pulse', 'quartz',
  'sandstone', 'simplex', 'sketchy', 'slate', 'solar', 'spacelab', 'superhero',
  'united', 'vapor', 'yeti', 'zephyr', 'none', 'brand', 'pandoc',
])

const NON_PORTABLE_HTML_OPTION_KEYS = new Set(['filters'])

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

function unquoteYamlScalar(raw) {
  const s = String(raw || '').trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1)
  }
  return s
}

function isLocalThemeAsset(raw) {
  const clean = unquoteYamlScalar(raw).split('?')[0].split('#')[0].trim()
  if (!clean || /^(?:https?:|data:|mailto:|javascript:|#)/i.test(clean)) return false
  if (BUILTIN_QUARTO_THEMES.has(clean.toLowerCase())) return false
  return /\.(?:s?css)$/i.test(clean) || clean.includes('/') || clean.startsWith('.')
}

function isContainedPath(rootDir, candidatePath) {
  const rel = relative(rootDir, candidatePath)
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep)
}

/**
 * Walk upward from `startDir` looking for `_quarto.yml`, `_quarto.yaml`, or `.git`.
 */
export function findQuartoProjectRoot(startDir) {
  let cursor = resolve(startDir)
  for (;;) {
    if (
      existsSync(joinPath(cursor, '_quarto.yml'))
      || existsSync(joinPath(cursor, '_quarto.yaml'))
      || existsSync(joinPath(cursor, '.git'))
    ) {
      return cursor
    }
    const parent = dirname(cursor)
    if (parent === cursor) return resolve(startDir)
    cursor = parent
  }
}

function joinPath(dir, name) {
  return resolve(dir, name)
}

/**
 * Read sibling `_metadata.yml` or `_metadata.yaml` next to `inputPath`, if present.
 */
export function readSiblingMetadata(inputPath) {
  if (!inputPath) return ''
  const dir = dirname(resolve(inputPath))
  for (const name of ['_metadata.yml', '_metadata.yaml']) {
    const candidate = resolve(dir, name)
    if (existsSync(candidate)) {
      try {
        return readFileSync(candidate, 'utf8')
      } catch {
        /* unreadable sibling metadata falls back to empty metadata */
        return ''
      }
    }
  }
  return ''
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

function lineIndent(line) {
  return line.length - line.trimStart().length
}

/**
 * Reindent a YAML option block so its first non-blank line sits at `targetIndent`
 * spaces while preserving relative indentation of child lines.
 */
function reindentLines(lines, targetIndent) {
  const firstNonEmpty = lines.find(l => l.trim().length > 0)
  if (!firstNonEmpty) return []
  const baseIndent = lineIndent(firstNonEmpty)
  const delta = targetIndent - baseIndent
  return lines.map(l => {
    if (!l.trim()) return ''
    const nextIndent = Math.max(0, lineIndent(l) + delta)
    return `${' '.repeat(nextIndent)}${l.trimStart()}`
  })
}

/**
 * Parse a `format:` block's child format definitions into an array of
 * `{ name, inlineVal, options: [{ key, lines }] }`.
 */
function parseFormatBlock(formatChildLines) {
  const formats = []
  let formatIndent = null
  let i = 0
  while (i < formatChildLines.length) {
    const line = formatChildLines[i]
    if (!line.trim() || /^\s*#/.test(line)) {
      i++
      continue
    }
    const ind = lineIndent(line)
    if (formatIndent === null) formatIndent = ind
    if (ind !== formatIndent) {
      i++
      continue
    }
    const m = line.trimStart().match(/^([^\s:#]+)\s*:\s*(.*)$/)
    if (!m) {
      i++
      continue
    }
    const name = m[1]
    const inlineVal = m[2].trim()
    const rawChildren = []
    let j = i + 1
    while (j < formatChildLines.length) {
      const next = formatChildLines[j]
      if (next.trim() && !/^\s*#/.test(next) && lineIndent(next) <= formatIndent) break
      rawChildren.push(next)
      j++
    }
    // Split rawChildren into option entries keyed by immediate child YAML keys.
    const options = []
    let optIndent = null
    let k = 0
    while (k < rawChildren.length) {
      const optLine = rawChildren[k]
      if (!optLine.trim() || /^\s*#/.test(optLine)) {
        k++
        continue
      }
      const oInd = lineIndent(optLine)
      if (optIndent === null) optIndent = oInd
      if (oInd !== optIndent) {
        k++
        continue
      }
      const om = optLine.trimStart().match(/^([^\s:#]+)\s*:\s*(.*)$/)
      if (!om) {
        k++
        continue
      }
      const optKey = om[1]
      const optLines = [optLine]
      let p = k + 1
      while (p < rawChildren.length) {
        const sub = rawChildren[p]
        if (sub.trim() && !/^\s*#/.test(sub) && lineIndent(sub) <= optIndent) break
        if (sub.trim()) optLines.push(sub)
        p++
      }
      options.push({ key: optKey, lines: reindentLines(optLines, 4) })
      k = p
    }
    formats.push({ name, inlineVal, options })
    i = j
  }
  return formats
}

/**
 * Sanitize portable HTML format options:
 * - Strip non-portable extension-only `filters:` entries.
 * - Collapse nested `html-math-method:` with a local/relative `url:` (e.g.
 *   `../katex-assets/dist/`) to `html-math-method: <method>` so the standalone
 *   student `.qmd` uses Quarto's built-in CDN math renderer cleanly.
 */
function sanitizePortableHtmlOptions(options) {
  const out = []
  for (const opt of options) {
    const keyLower = opt.key.toLowerCase()
    if (NON_PORTABLE_HTML_OPTION_KEYS.has(keyLower)) continue
    if (keyLower === 'html-math-method' && opt.lines.length > 1) {
      let method = ''
      let url = ''
      for (const l of opt.lines.slice(1)) {
        const trimmed = l.trim()
        const mm = trimmed.match(/^method\s*:\s*(.+)$/)
        if (mm) method = unquoteYamlScalar(mm[1])
        const um = trimmed.match(/^url\s*:\s*(.+)$/)
        if (um) url = unquoteYamlScalar(um[1])
      }
      if (method && url && !/^https?:\/\//i.test(url)) {
        out.push({ key: opt.key, lines: [`    html-math-method: ${method}`] })
        continue
      }
    }
    out.push({ key: opt.key, lines: [...opt.lines] })
  }
  return out
}

function extractPortableOptionsFromMetadataYaml(metadataYamlText) {
  if (!metadataYamlText || !metadataYamlText.trim()) return []
  const lines = String(metadataYamlText).split(/\r?\n/)
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (/^format\s*:\s*$/.test(line)) {
      const children = []
      let j = i + 1
      while (j < lines.length && (/^[ \t]+/.test(lines[j]) || lines[j].trim() === '')) {
        children.push(lines[j])
        j++
      }
      const parsed = parseFormatBlock(children)
      const extFmt = parsed.find(f => /hw-notebook-html$/i.test(f.name) && f.options.length > 0)
        || parsed.find(f => !BUILTIN_QUARTO_FORMATS.has(f.name.toLowerCase()) && f.options.length > 0)
      const htmlFmt = parsed.find(f => f.name.toLowerCase() === 'html' && f.options.length > 0)
      const merged = mergeHtmlOptions(
        sanitizePortableHtmlOptions(extFmt?.options || []),
        sanitizePortableHtmlOptions(htmlFmt?.options || []),
      )
      return merged
    }
    i++
  }
  return []
}

function mergeHtmlOptions(primaryOptions, fallbackOptions) {
  const merged = []
  const seen = new Set()
  for (const opt of primaryOptions) {
    const keyLower = opt.key.toLowerCase()
    if (seen.has(keyLower)) continue
    seen.add(keyLower)
    merged.push(opt)
  }
  for (const opt of fallbackOptions) {
    const keyLower = opt.key.toLowerCase()
    if (seen.has(keyLower)) continue
    seen.add(keyLower)
    merged.push(opt)
  }
  return merged
}

function renderHtmlFormatBlock(options, extraFormats = []) {
  const lines = ['format:']
  if (options.length > 0) {
    lines.push('  html:')
    for (const opt of options) lines.push(...opt.lines)
  } else if (extraFormats.length > 0) {
    lines.push('  html: default')
  } else {
    return ['format: html']
  }
  for (const fmt of extraFormats) {
    if (fmt.options.length > 0) {
      lines.push(`  ${fmt.name}:`)
      for (const opt of fmt.options) lines.push(...opt.lines)
    } else {
      lines.push(`  ${fmt.name}: ${fmt.inlineVal || 'default'}`)
    }
  }
  return lines
}

/**
 * Normalize extension-specific top-level `format:` declarations (such as
 * `format: live-html` or `format: hw-notebook-html`) to portable `format: html`
 * while preserving portable HTML options (`theme`, `include-in-header`, `css`,
 * `html-math-method`, etc.), stripping extension-only `filters:`, and merging
 * inherited portable HTML options from sibling `_metadata.yml` when present.
 */
export function normalizeStudentFrontMatterFormat(text, { siblingMetadata = '' } = {}) {
  const fmMatch = String(text || '').match(/^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/)
  if (!fmMatch) return text
  const [, open, body, close] = fmMatch
  const lines = body.split(/\r?\n/)
  const siblingOptions = extractPortableOptionsFromMetadataYaml(siblingMetadata)
  const out = []
  let i = 0
  let changed = false
  let sawFormat = false

  while (i < lines.length) {
    const line = lines[i]
    const formatLine = line.match(/^format\s*:\s*(.*)$/)
    if (!formatLine) {
      out.push(line)
      i++
      continue
    }
    sawFormat = true
    const inlineVal = unquoteYamlScalar(formatLine[1])
    if (inlineVal) {
      if (!BUILTIN_QUARTO_FORMATS.has(inlineVal.toLowerCase())) {
        out.push(...renderHtmlFormatBlock(siblingOptions))
        changed = true
      } else if (inlineVal.toLowerCase() === 'html' && siblingOptions.length > 0) {
        out.push(...renderHtmlFormatBlock(siblingOptions))
        changed = true
      } else {
        out.push(line)
      }
      i++
      continue
    }

    // Multi-line `format:` block: collect indented children.
    const blockChildren = []
    let j = i + 1
    while (j < lines.length && (/^[ \t]+/.test(lines[j]) || lines[j].trim() === '')) {
      blockChildren.push(lines[j])
      j++
    }
    const parsedFormats = parseFormatBlock(blockChildren)
    const hasExtensionFormat = parsedFormats.some(f => !BUILTIN_QUARTO_FORMATS.has(f.name.toLowerCase()))

    if (hasExtensionFormat) {
      const extHtml = parsedFormats.find(f => /hw-notebook-html$/i.test(f.name))
        || parsedFormats.find(f => !BUILTIN_QUARTO_FORMATS.has(f.name.toLowerCase()))
      const existingHtml = parsedFormats.find(f => f.name.toLowerCase() === 'html')
      const extraBuiltins = parsedFormats.filter(
        f => BUILTIN_QUARTO_FORMATS.has(f.name.toLowerCase()) && f.name.toLowerCase() !== 'html',
      )
      const combinedOptions = mergeHtmlOptions(
        sanitizePortableHtmlOptions(extHtml?.options || []),
        mergeHtmlOptions(
          sanitizePortableHtmlOptions(existingHtml?.options || []),
          siblingOptions,
        ),
      )
      out.push(...renderHtmlFormatBlock(combinedOptions, extraBuiltins))
      changed = true
    } else if (siblingOptions.length > 0 && parsedFormats.some(f => f.name.toLowerCase() === 'html')) {
      const existingHtml = parsedFormats.find(f => f.name.toLowerCase() === 'html')
      const extraBuiltins = parsedFormats.filter(f => f.name.toLowerCase() !== 'html')
      const combinedOptions = mergeHtmlOptions(
        sanitizePortableHtmlOptions(existingHtml.options),
        siblingOptions,
      )
      out.push(...renderHtmlFormatBlock(combinedOptions, extraBuiltins))
      changed = true
    } else {
      out.push(line, ...blockChildren)
    }
    i = j
  }

  if (!sawFormat && siblingOptions.length > 0) {
    out.push(...renderHtmlFormatBlock(siblingOptions))
    changed = true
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
export function stripHomeworkSolutions(sourceText, { preserveFormat = false, siblingMetadata = '' } = {}) {
  const withoutComments = stripSolutionOnlyRegions(stripAuthoringComments(sourceText))
  const cleaned = preserveFormat
    ? withoutComments
    : normalizeStudentFrontMatterFormat(withoutComments, { siblingMetadata })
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
 * stylesheets, `theme` SCSS/CSS files, Lua filters, YAML `resources` /
 * `webr.resources`, and `include-in-header` strings or `- file: ...` mappings).
 *
 * By default (`allowParentRelative: false`), paths with `..` traversal segments
 * are omitted. Callers that enforce `projectRoot` containment via `realpath`
 * (such as `resolveContainedParentAssets` and `render-handout.mjs`) pass
 * `{ allowParentRelative: true }` to resolve and stage contained parent assets.
 */
export function collectStudentAssetRefs(qmdText, { allowParentRelative = false } = {}) {
  const refs = new Set()
  const addRef = (raw, { allowRootRelative = false, isTheme = false } = {}) => {
    const clean = unquoteYamlScalar(raw).split('?')[0].split('#')[0].trim()
    if (!clean || /^(?:https?:|data:|mailto:|javascript:|#)/i.test(clean)) return
    if (isTheme && !isLocalThemeAsset(clean)) return
    if (clean.startsWith('/') && !allowRootRelative) return
    const segments = clean.replace(/^\/+/, '').split('/')
    if (!allowParentRelative && segments.some(seg => seg === '..')) return
    refs.add(clean)
  }

  // Front matter resources / webr.resources / filters / css / theme / bibliography / csl / include-*
  const fm = String(qmdText || '').match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)
  if (fm) {
    const lines = fm[1].split(/\r?\n/)
    let listKey = null
    let listKeyIndent = null
    let inTextBlockIndent = null
    for (const line of lines) {
      if (!line.trim() || /^\s*#/.test(line)) continue
      const indent = lineIndent(line)
      const trimmed = line.trimStart()

      if (inTextBlockIndent !== null) {
        if (indent > inTextBlockIndent) continue
        inTextBlockIndent = null
      }

      const keyMatch = trimmed.match(/^(resources|filters|css|theme|bibliography|csl|include-in-header|include-before-body|include-after-body)\s*:\s*(.*)$/)
      if (keyMatch) {
        const key = keyMatch[1].toLowerCase()
        const isTheme = key === 'theme'
        const rest = keyMatch[2].trim()
        if (!rest) {
          listKey = key
          listKeyIndent = indent
        } else {
          listKey = null
          listKeyIndent = null
          if (rest.startsWith('[') && rest.endsWith(']')) {
            for (const item of rest.slice(1, -1).split(',')) addRef(item, { isTheme })
          } else {
            addRef(rest, { isTheme })
          }
        }
        continue
      }

      if (listKey !== null) {
        if (indent <= listKeyIndent) {
          listKey = null
          listKeyIndent = null
          continue
        }
        const isTheme = listKey === 'theme'
        const isIncludeKey = listKey.startsWith('include-')

        // Handle `- file: <path>` or `file: <path>` mapping entries under include-*
        if (isIncludeKey) {
          const textStart = trimmed.match(/^(?:-\s+)?text\s*:\s*(.*)$/)
          if (textStart) {
            if (!textStart[1] || /^[|>][-+]?$/.test(textStart[1].trim())) {
              inTextBlockIndent = indent
            }
            continue
          }
          const fileEntry = trimmed.match(/^(?:-\s+)?file\s*:\s*(.+)$/)
          if (fileEntry) {
            addRef(fileEntry[1])
            continue
          }
          if (trimmed === '-') continue
        }

        if (isTheme) {
          const schemeMatch = trimmed.match(/^(?:light|dark)\s*:\s*(.+)$/)
          if (schemeMatch) {
            const val = schemeMatch[1].trim()
            if (val.startsWith('[') && val.endsWith(']')) {
              for (const item of val.slice(1, -1).split(',')) addRef(item, { isTheme: true })
            } else {
              addRef(val, { isTheme: true })
            }
            continue
          }
        }

        if (/^-\s+(.+)$/.test(trimmed)) {
          const item = trimmed.replace(/^-\s+/, '').trim()
          if (!item.includes(':') && !item.startsWith('{')) {
            addRef(item, { isTheme })
          }
          continue
        }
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

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Resolve any parent-relative (`..`) student asset references in `qmdText`
 * against `sourceDir`, enforce fail-closed containment inside `projectRoot`
 * (via both lexical normalization and `realpathSync`), reject solution files,
 * map contained assets to archive-local `_assets/<rel-from-project-root>` paths,
 * and rewrite the references in `qmdText`.
 */
export function resolveContainedParentAssets({
  qmdText,
  sourceDir,
  projectRoot,
  masterPath = '',
}) {
  const absSourceDir = resolve(sourceDir)
  const absProjectRoot = resolve(projectRoot)
  const realProjectRoot = realpathSync(absProjectRoot)
  const realMasterPath = masterPath && existsSync(resolve(masterPath))
    ? realpathSync(resolve(masterPath))
    : ''

  const parentRefs = collectStudentAssetRefs(qmdText, { allowParentRelative: true })
    .filter(ref => !ref.startsWith('/') && ref.split('/').includes('..'))

  const stagedAssets = []
  const rewrites = new Map()

  for (const ref of parentRefs) {
    const absCandidate = resolve(absSourceDir, ref)
    if (!isContainedPath(absProjectRoot, absCandidate)) {
      throw new Error(`Student dependency escapes project root: ${ref}`)
    }
    if (!existsSync(absCandidate)) continue

    const realSrc = realpathSync(absCandidate)
    if (!isContainedPath(realProjectRoot, realSrc)) {
      throw new Error(`Student dependency escapes project root: ${ref}`)
    }
    if (realMasterPath && realSrc === realMasterPath) {
      throw new Error(`Refusing to stage authored master QMD as a student dependency: ${ref}`)
    }
    const info = statSync(realSrc)
    if (!info.isFile()) continue

    const relFromRoot = relative(realProjectRoot, realSrc).replaceAll('\\', '/')
    if (SOLUTION_PATH_RE.test(relFromRoot)) {
      throw new Error(`Refusing to stage solution-named dependency in student bundle: ${ref}`)
    }
    if (/\.(?:qmd|md|rmd|html?)$/i.test(relFromRoot)) {
      const text = readFileSync(realSrc, 'utf8')
      if (/(?:^:{3,}\s*\{[^}]*(?:\.(?:callout-solution|solution)\b|#sol-)|\bclass\s*=\s*["'][^"']*\b(?:callout-solution|solution-header)\b)/mi.test(text)) {
        throw new Error(`Refusing to stage dependency containing solution blocks: ${ref}`)
      }
    }

    const archiveRelPath = `_assets/${relFromRoot}`
    rewrites.set(ref, archiveRelPath)
    stagedAssets.push({ originalRef: ref, realSrc, archiveRelPath })
  }

  let rewrittenQmd = String(qmdText || '')
  // Replace longer refs first so a shorter prefix cannot partially match a longer path.
  const ordered = [...rewrites.entries()].sort((a, b) => b[0].length - a[0].length)
  for (const [originalRef, archiveRelPath] of ordered) {
    const pattern = new RegExp(`(?<=[\\s"'(\\[,:=])${escapeRegExp(originalRef)}(?=[\\s"')\\],;#]|$)`, 'g')
    rewrittenQmd = rewrittenQmd.replace(pattern, archiveRelPath)
  }

  return { qmdText: rewrittenQmd, stagedAssets }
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
  let projectRootArg = ''
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--web') webMode = true
    else if (arg === '--project-root') projectRootArg = args[++i] || ''
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node strip-solutions.mjs [--web] [--project-root <dir>] <master.qmd> <output.qmd>')
      process.exit(0)
    } else if (!arg.startsWith('-')) {
      positional.push(arg)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  const [inputPath, outputPath] = positional
  if (!inputPath || !outputPath) {
    throw new Error('Usage: node strip-solutions.mjs [--web] [--project-root <dir>] <master.qmd> <output.qmd>')
  }
  const absInput = resolve(inputPath)
  const dest = resolve(outputPath)
  const master = readFileSync(absInput, 'utf8')
  const siblingMetadata = webMode ? '' : readSiblingMetadata(absInput)
  const stripped = stripHomeworkSolutions(master, { preserveFormat: webMode, siblingMetadata })

  let finalQmd = stripped.studentQmd
  mkdirSync(dirname(dest), { recursive: true })
  if (!webMode) {
    const projectRoot = projectRootArg ? resolve(projectRootArg) : findQuartoProjectRoot(dirname(absInput))
    const resolved = resolveContainedParentAssets({
      qmdText: finalQmd,
      sourceDir: dirname(absInput),
      projectRoot,
      masterPath: absInput,
    })
    finalQmd = resolved.qmdText
    for (const asset of resolved.stagedAssets) {
      const target = resolve(dirname(dest), asset.archiveRelPath)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(asset.realSrc, target)
    }
  }
  writeFileSync(dest, finalQmd, 'utf8')
}
