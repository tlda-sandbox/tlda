// What is drawn of a Markdown file: the steps between its source and the parser,
// for the server's renderer and for whatever has to know what that will make.
import { normalizeChatDisplayMathDelimiters } from './chat-math-normalize.mjs'
import { stripVolatileMarkdownMarkersForRender } from './markdown-volatile.mjs'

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
