// A note that comes from somebody else. Markdown can have HTML in it, and a page
// in tlda can do what its reader can, so only HTML that does nothing comes in.
import MarkdownIt from 'markdown-it'
import markdownItFootnote from 'markdown-it-footnote'
import { markdownAsDrawn } from '../../shared/markdown-as-drawn.mjs'
import { mathPlugin } from '../../shared/markdown-math.mjs'
import { aroundCode } from './outgoing.mjs'
import { bareInline } from './pictures.mjs'

const TAGS = new Set('a abbr b blockquote br caption center cite code col colgroup dd del details dfn div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p picture pre q s samp small span strike strong sub summary sup table tbody td tfoot th thead tr tt u ul var'.split(' '))
const ATTRIBUTES = new Set('align alt colspan height href open rowspan span src start title valign width'.split(' '))
const ADDRESS = /^(?:https?:\/\/[^\s"<>]*|mailto:[^\s"<>&]*|#[\w.-]*|[\w./-]+)$/i
const TAG = /^<(\/?)([a-z][a-z0-9]*)((?:\s+[a-z][a-z-]*(?:\s*=\s*(?:"[^"<>]*"|'[^'<>]*'|[^\s"'<>=`]+))?)*)\s*(\/?)>/i

/** `html` with the tags that only show something, and every other one as text. */
export function plainHtml(html) {
  let made = ''
  for (let at = 0; at < html.length;) {
    if (html[at] !== '<' || !/[a-z/!?]/i.test(html[at + 1] || '')) { made += html[at++]; continue }
    const [whole, end, name, attributes, closed] = TAG.exec(html.slice(at)) || []
    if (!whole || !TAGS.has(name.toLowerCase())) { made += '&lt;'; at++; continue }
    const kept = end ? [] : [...attributes.matchAll(/([a-z][a-z-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/gi)].flatMap(([, attribute, double, single, bare]) => {
      const key = attribute.toLowerCase(), value = double ?? single ?? bare
      if (!ATTRIBUTES.has(key) || (/^(?:href|src)$/.test(key) && !ADDRESS.test(value ?? ''))) return []
      return [value === undefined ? key : `${key}="${value.replace(/"/g, '&quot;')}"`]
    })
    made += `<${end}${[name, ...kept].join(' ')}${closed ? ' /' : ''}>`
    at += whole.length
  }
  return made
}

const parser = new MarkdownIt({ html: true, linkify: true, typographer: true }).use(mathPlugin).use(markdownItFootnote)
/** The pieces of HTML that are going to be made of this Markdown and aren't plain, asked of what makes them. */
function notPlain(markdown) {
  const look = tokens => tokens.flatMap(({ type, content, children }) => [...(/^html_/.test(type) && plainHtml(content) !== content ? [content] : []), ...look(children || [])])
  return look(parser.parse(markdownAsDrawn(markdown), {}))
}

/** Somebody else's `markdown`, with nothing in it that could run but what is in `ours` already. */
export function incoming(markdown, ours = '') {
  let plain = markdown = bareInline(markdown, ours)
  // Taking one piece out can make HTML of what was something else before.
  for (let tries = 0; tries < 5; tries++) {
    const pieces = notPlain(plain).filter(piece => !ours.includes(piece))
    if (!pieces.length) return plain
    // First where it isn't code: the same words in an example are that example.
    const without = text => pieces.reduce((rest, piece) => rest.replaceAll(piece, () => plainHtml(piece)), text)
    plain = tries ? without(plain) : aroundCode(plain, without)
  }
  return notPlain(plain).some(piece => !ours.includes(piece)) ? markdown.replace(/<(?=[a-z/!?])/gi, '&lt;') : plain
}
