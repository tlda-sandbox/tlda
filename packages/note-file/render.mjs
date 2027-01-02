// A note as a page, from its Markdown alone. The same code makes the page that
// goes out in a note file and makes it again in the browser of whoever changed
// the words, so the two cannot differ.
import MarkdownIt from 'markdown-it'
import markdownItAnchor from 'markdown-it-anchor'
import markdownItFootnote from 'markdown-it-footnote'
import { baseMacros } from '../../shared/katex-base-macros.mjs'
import { normalizeChatDisplayMathDelimiters } from '../../shared/chat-math-normalize.mjs'
import { headingId } from '../../shared/markdown-section.mjs'
import { macrosIn, mathPlugin } from '../../shared/markdown-math.mjs'

export const FRONTMATTER = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/
const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * `{ title, html }` for a note. `pictures` gives the address to show a picture
 * at for its name in the Markdown, and `diagrams` the drawing of a Mermaid
 * block for its source; one without a drawing is shown as it is written.
 */
export function renderNote(markdown, { pictures = new Map(), diagrams = new Map(), mathFonts = true } = {}) {
  const frontmatter = FRONTMATTER.exec(markdown)?.[0] || ''
  const source = normalizeChatDisplayMathDelimiters(markdown.slice(frontmatter.length))
  const md = new MarkdownIt({ html: true, linkify: true, typographer: true })
    .use(mathPlugin, { macros: { ...baseMacros, ...macrosIn(source) }, output: mathFonts ? 'htmlAndMathml' : 'mathml' })
    .use(markdownItFootnote)
    .use(markdownItAnchor, { slugify: headingId })
  // A bare `notes.md` is a file's name, and not a website in Moldova.
  md.linkify.tlds('md', false)
  // `## Heading {#id}`: the name is for links, not for reading.
  md.core.ruler.after('inline', 'heading-names', state => {
    state.tokens.forEach((token, index) => {
      const last = token.type === 'inline' && state.tokens[index - 1]?.type === 'heading_open' && token.children.at(-1)
      const named = last?.type === 'text' && /\s*\{#([\w-]+)\}\s*$/.exec(last.content)
      if (!named) return
      last.content = last.content.slice(0, named.index)
      state.tokens[index - 1].attrSet('id', named[1])
    })
  })
  md.renderer.rules.footnote_caption = (tokens, index) => String(Number(tokens[index].meta.id + 1)) + (tokens[index].meta.subId > 0 ? `:${tokens[index].meta.subId}` : '')
  const fence = md.renderer.rules.fence
  md.renderer.rules.fence = (tokens, index, options, env, self) => {
    const { info, content } = tokens[index]
    // Code that could run, which the notebook knows by this.
    if (/^\{[a-z]/i.test(info.trim())) return `<div class="cell"><div class="sourceCode cell-code"><pre><code>${escapeHtml(content)}</code></pre></div></div>\n`
    const drawing = /^mermaid\b/i.test(info.trim()) && diagrams.get(content.trim())
    return drawing ? `<div class="diagram" data-source="${escapeHtml(content.trim())}">${drawing}</div>\n` : fence(tokens, index, options, env, self)
  }
  const picture = (attributes, name) => pictures.has(name) ? `${attributes} data-name="${escapeHtml(name)}" src="${pictures.get(name)}"` : `${attributes} src="${escapeHtml(name)}"`
  const image = md.renderer.rules.image
  md.renderer.rules.image = (tokens, index, options, env, self) => {
    const name = decode(tokens[index].attrGet('src'))
    const html = image(tokens, index, options, env, self)
    return pictures.has(name) ? html.replace(/ src="[^"]*"/, () => picture('', name)) : html
  }
  const body = md.render(source)
    .replace(/(<img\b[^>]*?) src=(["'])([^"']*)\2/gi, (all, attributes, _quote, name) => / data-name=/.test(attributes) ? all : pictures.has(decode(name)) ? picture(attributes, decode(name)) : all)
    .replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, '')
  const named = /^title:[ \t]*(.+?)[ \t]*$/m.exec(frontmatter)?.[1].replace(/^(["'])(.*)\1$/, '$2')
  const heading = /^#{1,6}[ \t]+(.+?)(?:\s*\{#[\w-]+\})?[ \t]*$/m.exec(source)?.[1].replace(/[*_`]/g, '')
  return { title: named || heading || 'Note', html: body }
}

function decode(text) { try { return decodeURI(text || '') } catch { return text || '' } }
