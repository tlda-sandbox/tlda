#!/usr/bin/env node
// Standalone single-chapter / partial-book stand-in renderer for `halfass-book`.
//
// Quarto refuses to render a `type: book` project when sibling chapters listed
// in `_quarto.yml` are absent from the working copy. This script temporarily
// materializes minimal render-only stand-ins (title, numbering, output-file,
// and first H1 — never lesson bodies or executable code chunks) for absent
// sibling members, runs `quarto render` on the requested target(s), and removes
// every stand-in on exit (including errors and SIGINT/SIGTERM/SIGHUP).
//
// Zero external dependencies (Node >= 18).

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const NATIVE_METADATA_KEYS = new Set(['title', 'number-sections', 'number-offset', 'output-file', 'ready'])
const BOOK_MEMBER_EXT_RE = /\.(?:qmd|md|ipynb)$/i
const STOP_SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }

function checkedRelativePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new Error(`Invalid book member path: ${JSON.stringify(rawPath)}`)
  }
  const normalized = rawPath.replaceAll('\\', '/')
  if (
    normalized.startsWith('/')
    || normalized.includes('\0')
    || posix.normalize(normalized) !== normalized
    || normalized.split('/').includes('..')
  ) {
    throw new Error(`Invalid book member path: ${JSON.stringify(rawPath)}`)
  }
  return normalized
}

function unquoteYamlScalar(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  // Strip trailing inline YAML comment outside quotes.
  const commentIdx = trimmed.indexOf(' #')
  const value = commentIdx >= 0 ? trimmed.slice(0, commentIdx).trim() : trimmed
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value)
  return value
}

function formatYamlScalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value)
  return JSON.stringify(String(value))
}

function stripInlineComment(line) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === "'" && !inDouble) inSingle = !inSingle
    else if (ch === '"' && !inSingle && line[i - 1] !== '\\') inDouble = !inDouble
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i)
    }
  }
  return line
}

function isDocMemberPath(value) {
  if (typeof value !== 'string') return false
  const clean = value.trim()
  if (!clean || /^(?:https?:|mailto:|#)/i.test(clean)) return false
  return BOOK_MEMBER_EXT_RE.test(clean)
}

/**
 * Parse book member paths (`book.chapters` and `book.appendices`, including
 * nested `part:` + `chapters:` lists) from `_quarto.yml` without external deps.
 */
export function parseBookMembersFromConfig(yamlText) {
  const lines = String(yamlText || '').split(/\r?\n/)
  const members = []
  const seen = new Set()
  const add = raw => {
    const val = unquoteYamlScalar(raw)
    if (!isDocMemberPath(val)) return
    const checked = checkedRelativePath(val)
    if (!seen.has(checked)) {
      seen.add(checked)
      members.push(checked)
    }
  }

  let inBook = false
  let bookIndent = -1
  let inList = false
  let listIndent = -1

  for (const rawLine of lines) {
    const line = stripInlineComment(rawLine).trimEnd()
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const trimmed = line.trimStart()

    if (!inBook) {
      if (/^book\s*:\s*$/.test(trimmed)) {
        inBook = true
        bookIndent = indent
      }
      continue
    }

    if (indent <= bookIndent && !trimmed.startsWith('-')) {
      inBook = false
      inList = false
      if (/^book\s*:\s*$/.test(trimmed)) {
        inBook = true
        bookIndent = indent
      }
      continue
    }

    if (/^(?:chapters|appendices)\s*:\s*(.*)$/.test(trimmed)) {
      const rest = trimmed.replace(/^(?:chapters|appendices)\s*:\s*/, '').trim()
      if (rest.startsWith('[') && rest.endsWith(']')) {
        for (const item of rest.slice(1, -1).split(',')) add(item)
        inList = false
      } else {
        inList = true
        listIndent = indent
      }
      continue
    }

    if (inList) {
      if (indent <= listIndent && !trimmed.startsWith('-')) {
        inList = false
        continue
      }
      const partMatch = trimmed.match(/^-?\s*(?:part|file|href)\s*:\s*(.+)$/)
      if (partMatch) {
        add(partMatch[1])
        continue
      }
      const itemMatch = trimmed.match(/^-\s+(.+)$/)
      if (itemMatch) {
        const candidate = itemMatch[1].trim()
        if (!/^[a-zA-Z0-9_-]+\s*:/.test(candidate)) add(candidate)
      }
    }
  }

  return members
}

/**
 * Extract ONLY the book-index metadata (`title`, `number-sections`,
 * `number-offset`, `output-file`, `ready`, plus per-format overrides for those
 * keys) and first top-level Markdown H1 from a `.qmd` source. Never retains
 * lesson prose, executable chunks, or includes.
 */
export function extractStandInMetadata(sourceText, label = 'member') {
  const text = String(sourceText || '')
  const front = text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/)
  const metadata = {}
  const formatMeta = {}

  if (front) {
    const fmLines = front[1].split(/\r?\n/)
    let inFormat = false
    let formatIndent = -1
    let currentFormat = null
    let currentFormatIndent = -1

    for (const rawLine of fmLines) {
      const line = stripInlineComment(rawLine).trimEnd()
      if (!line.trim()) continue
      const indent = line.length - line.trimStart().length
      const trimmed = line.trimStart()

      if (inFormat && indent <= formatIndent) {
        inFormat = false
        currentFormat = null
      }

      if (!inFormat) {
        if (indent === 0 && /^format\s*:\s*(.*)$/.test(trimmed)) {
          const rest = trimmed.replace(/^format\s*:\s*/, '').trim()
          if (!rest) {
            inFormat = true
            formatIndent = indent
            currentFormat = null
          }
          continue
        }
        if (indent === 0) {
          const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/)
          if (kv && NATIVE_METADATA_KEYS.has(kv[1])) {
            metadata[kv[1]] = unquoteYamlScalar(kv[2])
          }
        }
        continue
      }

      // Inside top-level `format:` block
      if (currentFormat && indent <= currentFormatIndent) {
        currentFormat = null
      }
      if (!currentFormat) {
        const fmtHeader = trimmed.match(/^([^\s:]+)\s*:\s*(.*)$/)
        if (fmtHeader) {
          const rest = fmtHeader[2].trim()
          if (!rest || rest === 'default') {
            currentFormat = fmtHeader[1]
            currentFormatIndent = indent
            if (rest === 'default') {
              formatMeta[currentFormat] ??= {}
              currentFormat = null
            }
          }
        }
        continue
      }
      const kv = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/)
      if (kv && NATIVE_METADATA_KEYS.has(kv[1])) {
        formatMeta[currentFormat] ??= {}
        formatMeta[currentFormat][kv[1]] = unquoteYamlScalar(kv[2])
      }
    }
  }

  for (const [fmt, opts] of Object.entries(formatMeta)) {
    if (Object.keys(opts).length > 0) {
      metadata.format ??= {}
      metadata.format[fmt] = opts
    }
  }

  // Find first top-level H1 outside fenced code blocks.
  const body = front ? text.slice(front[0].length) : text
  let inCode = false
  let fence = ''
  let heading = ''
  for (const line of body.split(/\r?\n/)) {
    const codeMatch = line.match(/^[ \t]*(`{3,}|~{3,})/)
    if (codeMatch) {
      if (!inCode) {
        inCode = true
        fence = codeMatch[1]
      } else if (line.trimStart().startsWith(fence) && codeMatch[1].length >= fence.length) {
        inCode = false
        fence = ''
      }
      continue
    }
    if (!inCode && /^#[ \t]+\S/.test(line)) {
      heading = line.trimEnd()
      break
    }
  }

  const hasTitle = typeof metadata.title === 'string' && metadata.title.trim().length > 0
  const hasFormatTitle = Object.values(metadata.format || {}).some(
    opts => typeof opts?.title === 'string' && opts.title.trim().length > 0,
  )
  if (!hasTitle && !hasFormatTitle && !heading) {
    throw new Error(`${label}: source has no readable title or first H1 for book stand-in metadata`)
  }

  return { metadata, heading }
}

function serializeStandInQmd({ metadata = {}, heading = '' }) {
  const lines = ['---']
  for (const [key, value] of Object.entries(metadata)) {
    if (key === 'format' && value && typeof value === 'object') {
      lines.push('format:')
      for (const [fmt, opts] of Object.entries(value)) {
        const entries = Object.entries(opts || {})
        if (!entries.length) {
          lines.push(`  ${fmt}: default`)
        } else {
          lines.push(`  ${fmt}:`)
          for (const [k, v] of entries) {
            lines.push(`    ${k}: ${formatYamlScalar(v)}`)
          }
        }
      }
    } else if (value !== undefined) {
      lines.push(`${key}: ${formatYamlScalar(value)}`)
    }
  }
  lines.push('---')
  if (heading) lines.push('', heading)
  lines.push('')
  return lines.join('\n')
}

function resolveContained(rootDir, relPath) {
  const absRoot = resolve(rootDir)
  const absTarget = resolve(absRoot, relPath)
  const rel = relative(absRoot, absTarget)
  if (!rel || rel.startsWith('..') || rel.startsWith(sep)) {
    throw new Error(`Stand-in path escapes project directory: ${relPath}`)
  }
  return absTarget
}

/**
 * Materialize temporary render-only stand-ins for absent sibling chapters,
 * run `renderFn`, and remove every created stand-in file (plus any newly
 * created empty directories) on normal return OR thrown error.
 */
export async function withStandInChapters(projectDir, targetRoots, standIns, renderFn) {
  if (!standIns.length) return renderFn()
  const absProject = resolve(projectDir)
  const configPath = join(absProject, '_quarto.yml')
  if (!existsSync(configPath)) {
    throw new Error(`No _quarto.yml found in ${absProject}`)
  }
  const members = new Set(parseBookMembersFromConfig(readFileSync(configPath, 'utf8')))
  const targetSet = new Set(targetRoots.map(checkedRelativePath))
  const createdFiles = []
  const createdDirs = []

  const ensureDir = dir => {
    if (existsSync(dir)) return
    ensureDir(dirname(dir))
    mkdirSync(dir)
    createdDirs.push(dir)
  }

  try {
    for (const input of standIns) {
      const relPath = checkedRelativePath(input.path)
      if (!members.has(relPath) || targetSet.has(relPath)) {
        throw new Error(`${relPath}: stand-in cannot replace a target root or an undeclared book member`)
      }
      const fullPath = resolveContained(absProject, relPath)
      if (existsSync(fullPath)) {
        throw new Error(`${relPath}: refusing to overwrite existing source file with stand-in`)
      }
      ensureDir(dirname(fullPath))
      writeFileSync(fullPath, serializeStandInQmd(input), { flag: 'wx' })
      createdFiles.push(fullPath)
    }
    return await renderFn()
  } finally {
    const failures = []
    for (const file of createdFiles) {
      try {
        rmSync(file, { force: true })
      } catch (error) {
        failures.push(error)
      }
    }
    for (const dir of [...createdDirs].reverse()) {
      try {
        if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir)
      } catch {
        /* directory may now contain Quarto render outputs; leave non-empty dirs intact */
      }
    }
    if (failures.length) {
      throw new AggregateError(
        failures,
        `Failed to remove temporary stand-in files: ${failures.map(e => e.message).join('; ')}`,
      )
    }
  }
}

/**
 * Render one or more book targets inside `projectDir`, automatically generating
 * temporary stand-ins for any declared book member absent from `projectDir`.
 */
export async function renderBookSubset({
  projectDir,
  targets,
  sourcePaths = {},
  sourcesDir = '',
  standInMetadata = {},
  quartoBin = process.env.QUARTO_BIN || 'quarto',
  extraArgs = [],
  env = {},
} = {}) {
  if (!projectDir) throw new Error('renderBookSubset requires projectDir.')
  if (!Array.isArray(targets) || !targets.length) {
    throw new Error('renderBookSubset requires at least one target path.')
  }
  const absProject = resolve(projectDir)
  const configPath = join(absProject, '_quarto.yml')
  const members = parseBookMembersFromConfig(readFileSync(configPath, 'utf8'))
  const normalizedTargets = targets.map(checkedRelativePath)
  const targetSet = new Set(normalizedTargets)

  const standIns = []
  for (const member of members) {
    if (targetSet.has(member) || existsSync(join(absProject, member))) continue
    if (standInMetadata[member]) {
      standIns.push({ path: member, ...standInMetadata[member] })
      continue
    }
    const candidateSource = sourcePaths[member]
      || (sourcesDir ? join(resolve(sourcesDir), member) : '')
    if (!candidateSource || !existsSync(candidateSource)) {
      throw new Error(
        `Book member ${member} is absent from ${absProject} and no source or metadata was provided.`,
      )
    }
    const sourceText = readFileSync(candidateSource, 'utf8')
    standIns.push({ path: member, ...extractStandInMetadata(sourceText, candidateSource) })
  }

  let child = null
  let stoppedBy = null
  const handlers = new Map()
  for (const sig of Object.keys(STOP_SIGNALS)) {
    const handler = () => {
      stoppedBy ??= sig
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, sig)
        } catch {
          /* fallback when detached process group already exited */
          child.kill(sig)
        }
      }
    }
    handlers.set(sig, handler)
    process.on(sig, handler)
  }

  try {
    const output = await withStandInChapters(absProject, normalizedTargets, standIns, () => new Promise((resolvePromise, reject) => {
      const args = ['render', ...normalizedTargets, ...extraArgs]
      let stdout = ''
      let stderr = ''
      const proc = spawn(quartoBin, args, {
        cwd: absProject,
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      })
      child = proc
      if (stoppedBy) {
        try {
          process.kill(-proc.pid, stoppedBy)
        } catch {
          /* process already terminated before forwarded signal arrived */
          proc.kill(stoppedBy)
        }
      }
      proc.stdout.on('data', chunk => { stdout += chunk.toString() })
      proc.stderr.on('data', chunk => { stderr += chunk.toString() })
      proc.on('error', reject)
      proc.on('close', (code, signal) => {
        if (code === 0) return resolvePromise({ stdout, stderr })
        reject(new Error(
          `${quartoBin} ${args.join(' ')} ${signal ? `killed by ${signal}` : `exited ${code}`} `
          + `(stand-ins: ${standIns.length})\n--- stderr ---\n${stderr.slice(-4000)}\n--- stdout ---\n${stdout.slice(-4000)}`,
        ))
      })
    }))

    return {
      targets: normalizedTargets,
      standIns: standIns.map(s => s.path),
      ...output,
    }
  } finally {
    for (const [sig, handler] of handlers) {
      process.off(sig, handler)
    }
  }
}

function parseCliArgs(argv) {
  const opts = {
    projectDir: process.cwd(),
    sourcesDir: '',
    planFile: '',
    quartoBin: process.env.QUARTO_BIN || 'quarto',
    targets: [],
    extraArgs: [],
  }
  let passthrough = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (passthrough) {
      opts.extraArgs.push(arg)
      continue
    }
    if (arg === '--') {
      passthrough = true
    } else if (arg === '--project' || arg === '-p') {
      opts.projectDir = argv[++i] || process.cwd()
    } else if (arg === '--sources-dir' || arg === '-s') {
      opts.sourcesDir = argv[++i] || ''
    } else if (arg === '--plan') {
      opts.planFile = argv[++i] || ''
    } else if (arg === '--quarto') {
      opts.quartoBin = argv[++i] || 'quarto'
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node render-subset.mjs [--project <dir>] [--sources-dir <dir>] [--plan <plan.json>] <target.qmd...> [-- <quarto args>]')
      process.exit(0)
    } else if (!arg.startsWith('-')) {
      opts.targets.push(arg)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  return opts
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2))
  const plan = opts.planFile ? JSON.parse(readFileSync(opts.planFile, 'utf8')) : {}
  const result = await renderBookSubset({
    projectDir: opts.projectDir,
    targets: opts.targets,
    sourcesDir: opts.sourcesDir,
    sourcePaths: plan.sourcePaths || {},
    standInMetadata: plan.standInMetadata || {},
    quartoBin: opts.quartoBin,
    extraArgs: opts.extraArgs,
  })
  console.log(`Rendered ${result.targets.join(', ')} (${result.standIns.length} temporary stand-in(s) cleaned up)`)
}
