// What is drawn of a Markdown file: the steps between its source and the parser,
// for the server's renderer and for whatever has to know what that will make.
import { normalizeChatDisplayMathDelimiters } from './chat-math-normalize.mjs'
import { parsePandocAttrs } from './markdown-selector.mjs'

export const CODE_FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})(.*)$/

/** A volatile block without the marks that say it is one. */
export function stripVolatileMarkdownMarkersForRender(content) {
  const lines = String(content ?? '').split('\n')
  const divStack = []
  let inCodeFence = false
  let codeFenceMarker = null
  let codeFenceWidth = 0
  return lines.map(line => {
    const fence = line.match(CODE_FENCE_OPEN_RE)
    if (fence) {
      if (!inCodeFence) {
        inCodeFence = true
        codeFenceMarker = fence[2][0]
        codeFenceWidth = fence[2].length
        const attrs = parsePandocAttrs(fence[3])
        if (attrs.classes.includes('volatile')) {
          return `${fence[1]}${fence[2]}${fence[3].slice(0, -attrs.raw.length).trimEnd()}`
        }
      } else if (
        fence[2][0] === codeFenceMarker &&
        fence[2].length >= codeFenceWidth &&
        !fence[3].trim()
      ) {
        inCodeFence = false
      }
      return line
    }
    if (inCodeFence) return line

    const divOpen = line.match(/^\s*:::\s*(\{[^}]*\})\s*$/)
    if (divOpen) {
      const isVolatile = parsePandocAttrs(divOpen[1]).classes.includes('volatile')
      divStack.push(isVolatile)
      return isVolatile ? '' : line
    }
    if (/^\s*:::\s*$/.test(line) && divStack.length) {
      return divStack.pop() ? '' : line
    }
    if (/^#{1,6}\s+/.test(line)) {
      const attrs = parsePandocAttrs(line)
      if (attrs.classes.includes('volatile')) return line.slice(0, -attrs.raw.length).trimEnd()
    }
    return line
  }).join('\n')
}

export const FRONTMATTER_RE = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/

export function stripMarkdownFrontmatter(source, { preserveLineNumbers = true } = {}) {
  const text = String(source ?? '')
  const match = text.match(FRONTMATTER_RE)
  if (!match) return text
  if (!preserveLineNumbers) return text.slice(match[0].length)
  return match[0].replace(/[^\r\n]/g, '') + text.slice(match[0].length)
}

/** Without the marks that say something about a block or a heading and aren't read. */
export const withoutMarkersForRender = source => stripVolatileMarkdownMarkersForRender(source)
  .replace(/(^#{1,6}[^\n]*?)\s*\{#[\w-]+\}/gm, '$1')

export const markdownAsDrawn = source => withoutMarkersForRender(normalizeChatDisplayMathDelimiters(stripMarkdownFrontmatter(source)))
