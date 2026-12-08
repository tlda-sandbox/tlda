import { parse as parseYaml } from 'yaml'

export const QMD_EXTENSION_RE = /\.qmd$/i

export function isQmdFile(file) {
  return QMD_EXTENSION_RE.test(String(file || ''))
}

// Baseline Quarto project configuration applied when rendering a standalone
// .qmd root in a directory with no _quarto.yml of its own. Project-level
// defaults have lower precedence than a document's own YAML frontmatter, so
// any theme, format, or callout setting written in the .qmd wins automatically.
export const BASELINE_STANDALONE_QUARTO_YML = `project:
  type: default

format:
  html:
    callout-appearance: simple
    callout-icon: false
    highlight-style: haddock
    html-math-method: katex
    fig-format: svg
    df-print: paged
    code-annotations: hover
    toc: false
`

const CALLOUT_TITLES = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
}

export const STANDALONE_QMD_CSS = `
    .tlda-qmd-meta { margin: -0.25rem 0 1.25rem; color: #5b6673; font-size: 0.85em; }
    .tlda-qmd-subtitle { font-size: 1.05em; color: #47525e; margin: -0.35rem 0 0.75rem; }
    .tlda-qmd-callout { margin: 1.1em 0; padding: 0.65em 1em; border-left: 3px solid #6b7b8c; background: rgba(107, 123, 140, 0.06); border-radius: 0 4px 4px 0; }
    .tlda-qmd-callout-title { font-weight: 600; margin-bottom: 0.35em; font-size: 0.92em; color: #2c3e50; }
    .tlda-qmd-callout > :last-child { margin-bottom: 0; }
    .tlda-qmd-callout-note { border-left-color: #3b82f6; background: rgba(59, 130, 246, 0.06); }
    .tlda-qmd-callout-tip { border-left-color: #10b981; background: rgba(16, 185, 129, 0.06); }
    .tlda-qmd-callout-important { border-left-color: #8b5cf6; background: rgba(139, 92, 246, 0.06); }
    .tlda-qmd-callout-warning { border-left-color: #f59e0b; background: rgba(245, 158, 11, 0.07); }
    .tlda-qmd-callout-caution { border-left-color: #ef4444; background: rgba(239, 68, 68, 0.06); }
`

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Parse leading YAML frontmatter from a .qmd document without throwing on malformed YAML. */
export function parseQmdFrontmatter(source) {
  const text = String(source ?? '')
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return { meta: {}, body: text }
  let parsed = {}
  try {
    const raw = parseYaml(match[1])
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw
  } catch { /* malformed YAML frontmatter: render body cleanly without crashing */ }
  return { meta: parsed, body: text.slice(match[0].length) }
}

function formatAuthor(author) {
  if (!author) return ''
  if (typeof author === 'string') return author.trim()
  if (Array.isArray(author)) return author.map(formatAuthor).filter(Boolean).join(', ')
  if (typeof author === 'object' && typeof author.name === 'string') return author.name.trim()
  return ''
}

function parseCalloutOpener(line) {
  const m = line.match(/^(:{3,})\s*\{\s*\.callout-(note|tip|important|warning|caution)\b([^}]*)\}\s*$/i)
  if (!m) return null
  const fence = m[1]
  const kind = m[2].toLowerCase()
  const attrs = m[3] || ''
  const titleMatch = attrs.match(/\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
  const title = titleMatch ? (titleMatch[1] ?? titleMatch[2] ?? '') : ''
  return { fenceLen: fence.length, kind, title }
}

/**
 * Prepare a standalone `.qmd` note for fast Markdown + KaTeX rendering:
 * - surfaces YAML frontmatter title/subtitle/author/date when body has no H1
 * - normalizes Quarto executable chunk fences (```{r ...} -> ```r)
 * - turns Quarto simple callout fences (::: {.callout-note}) into clean HTML containers
 */
export function prepareStandaloneQmdForMarkdown(source, file = '') {
  const { meta, body } = parseQmdFrontmatter(source)
  const lines = body.split(/\r?\n/)
  const out = []
  let inCodeFence = null // { char, len }
  const divStack = [] // { fenceLen, isCallout }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (inCodeFence) {
      out.push(line)
      const closeRe = new RegExp(`^\\s*${inCodeFence.char}{${inCodeFence.len},}\\s*$`)
      if (closeRe.test(line)) inCodeFence = null
      continue
    }

    // Quarto executable chunk opener: ```{r label, echo=FALSE} -> ```r
    const chunkMatch = line.match(/^(\s*)(`{3,}|~{3,})\{\s*([A-Za-z0-9_-]+)(?:[^}]*)\}\s*$/)
    if (chunkMatch) {
      const [, indent, ticks, lang] = chunkMatch
      inCodeFence = { char: ticks[0], len: ticks.length }
      out.push(`${indent}${ticks}${lang.toLowerCase()}`)
      continue
    }

    // Standard fenced code opener
    const fenceMatch = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/)
    if (fenceMatch && !(fenceMatch[2][0] === '`' && fenceMatch[3].includes('`'))) {
      inCodeFence = { char: fenceMatch[2][0], len: fenceMatch[2].length }
      out.push(line)
      continue
    }

    // Quarto callout opener
    const callout = parseCalloutOpener(line)
    if (callout) {
      divStack.push({ fenceLen: callout.fenceLen, isCallout: true })
      // Support optional `## Custom Title` on the first non-blank line inside the callout
      let title = callout.title
      let nextIdx = i + 1
      while (nextIdx < lines.length && lines[nextIdx].trim() === '') nextIdx++
      if (!title && nextIdx < lines.length) {
        const heading = lines[nextIdx].match(/^#{1,6}\s+(.+?)\s*$/)
        if (heading) {
          title = heading[1].trim()
          i = nextIdx
        }
      }
      const label = title || CALLOUT_TITLES[callout.kind] || 'Note'
      out.push(`<div class="tlda-qmd-callout tlda-qmd-callout-${callout.kind}">`)
      out.push(`<div class="tlda-qmd-callout-title">${escHtml(label)}</div>`)
      out.push('')
      continue
    }

    // Other Pandoc fenced div opener (track depth so its closing ::: doesn't close an outer callout)
    const otherDiv = line.match(/^(:{3,})\s*(?:\{[^}]*\}|[A-Za-z0-9_.-]+)\s*$/)
    if (otherDiv) {
      divStack.push({ fenceLen: otherDiv[1].length, isCallout: false })
      continue
    }

    // Closing fence for callout or Pandoc div
    const divClose = line.match(/^(:{3,})\s*$/)
    if (divClose && divStack.length > 0) {
      const top = divStack.pop()
      if (top.isCallout) {
        out.push('')
        out.push('</div>')
        out.push('')
      }
      continue
    }

    out.push(line)
  }

  while (divStack.length > 0) {
    const top = divStack.pop()
    if (top.isCallout) {
      out.push('')
      out.push('</div>')
    }
  }

  const trimmedBody = out.join('\n').trimStart()
  const fmTitle = typeof meta.title === 'string' ? meta.title.trim() : ''
  const fmSubtitle = typeof meta.subtitle === 'string' ? meta.subtitle.trim() : ''
  const fmAuthor = formatAuthor(meta.author)
  const fmDate = typeof meta.date === 'string' || typeof meta.date === 'number' ? String(meta.date).trim() : ''
  const metaBits = [fmAuthor, fmDate].filter(Boolean).join(' · ')

  const headerParts = []
  if (fmTitle && !/^#\s/.test(trimmedBody)) {
    headerParts.push(`# ${fmTitle}`)
  }
  if (fmSubtitle) {
    headerParts.push(`<p class="tlda-qmd-subtitle">${escHtml(fmSubtitle)}</p>`)
  }
  if (metaBits) {
    headerParts.push(`<div class="tlda-qmd-meta">${escHtml(metaBits)}</div>`)
  }

  const markdown = headerParts.length ? `${headerParts.join('\n\n')}\n\n${trimmedBody}` : trimmedBody
  const fallbackTitle = String(file || '').split('/').pop() || 'Note'
  return {
    markdown,
    title: fmTitle || fallbackTitle,
    meta,
  }
}

export function injectStandaloneQmdCss(html) {
  if (typeof html !== 'string' || !html.includes('</style>')) return html
  return html.replace('</style>', `${STANDALONE_QMD_CSS}  </style>`)
}
