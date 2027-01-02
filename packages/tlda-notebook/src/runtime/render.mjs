// Draws an edited piece the way Quarto drew the page around it. Only pieces
// that changed come through here; everything else is still Quarto's own HTML.

import MarkdownIt from 'markdown-it'
import { classroomImageAttributes, classroomImageCssWidth } from '../core/image-width.mjs'
import { parseAttributes, parseBlocks } from '../core/blocks.mjs'
import { highlightHtml } from '../core/highlight.mjs'

const KATEX_CDN = 'https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/'

/** The page's own KaTeX when it has one; loaded once otherwise. */
export function loadKatex(win = window) {
  if (win.katex) return Promise.resolve(win.katex)
  win.__nbKatex ??= new Promise(resolve => {
    const doc = win.document
    const existing = [...doc.scripts].find(script => /katex(?:\.min)?\.js/.test(script.src))
    const script = existing || doc.createElement('script')
    const settle = () => resolve(win.katex || null)
    script.addEventListener('load', settle, { once: true })
    script.addEventListener('error', settle, { once: true })
    if (!existing) {
      const style = doc.createElement('link')
      style.rel = 'stylesheet'
      style.href = `${KATEX_CDN}katex.min.css`
      script.src = `${KATEX_CDN}katex.min.js`
      doc.head.append(style, script)
    } else if (doc.readyState === 'complete') settle()
  })
  return win.__nbKatex
}

/** Cross-reference, citation and footnote text Quarto already worked out. */
function readReferences(body) {
  const references = new Map()
  for (const link of body.querySelectorAll('a.quarto-xref[href*="#"]')) {
    const id = decodeURIComponent(link.getAttribute('href').split('#').pop())
    if (!references.has(id)) references.set(id, link.outerHTML)
  }
  const citations = new Map()
  for (const cite of body.querySelectorAll('span.citation[data-cites]')) {
    if (!citations.has(cite.dataset.cites)) citations.set(cite.dataset.cites, cite.outerHTML)
  }
  return { references, citations }
}

function pandocInline(md, state, html) {
  const escape = md.utils.escapeHtml
  const texRule = (current, silent) => {
    const { src, pos } = current
    if (src[pos] !== '$' || src[pos - 1] === '\\') return false
    const display = src[pos + 1] === '$'
    const from = pos + (display ? 2 : 1)
    if (!display && /\s/.test(src[from] || ' ')) return false
    let to = from
    for (;;) {
      to = src.indexOf(display ? '$$' : '$', to)
      if (to < 0) return false
      if (src[to - 1] === '\\') { to++; continue }
      if (!display && (/\s/.test(src[to - 1]) || /\d/.test(src[to + 1] || ''))) { to++; continue }
      break
    }
    if (to === from) return false
    if (!silent) {
      const token = current.push(display ? 'tex_display' : 'tex_inline', '', 0)
      token.content = src.slice(from, to)
    }
    current.pos = to + (display ? 2 : 1)
    if (display) current.pos += /^\s*\{#[^}]*\}/.exec(src.slice(current.pos))?.[0].length || 0
    return true
  }
  md.inline.ruler.before('escape', 'tex', texRule)
  const drawTex = (tex, displayMode) => {
    if (!state.katex) return `<span class="math ${displayMode ? 'display' : 'inline'}">${escape(displayMode ? `\\[${tex}\\]` : `\\(${tex}\\)`)}</span>`
    try {
      const html = state.katex.renderToString(tex.trim(), { displayMode, throwOnError: true, macros: { ...state.macros() } })
      return `<span class="math ${displayMode ? 'display' : 'inline'}">${html}</span>`
    } catch (error) {
      return `<span class="nb-tex-error" title="${escape(error.message)}">${escape(displayMode ? `$$${tex}$$` : `$${tex}$`)}</span>`
    }
  }
  md.renderer.rules.tex_inline = (tokens, index) => drawTex(tokens[index].content, false)
  md.renderer.rules.tex_display = (tokens, index) => drawTex(tokens[index].content, true)

  // Everything Pandoc reads that Markdown-it does not: inline R, references,
  // attributes after an image, link, span or code, notes, sub and superscripts.
  md.inline.ruler.before('backticks', 'inline_r', (current, silent) => {
    const match = /^`(?:r|\{r\})\s+([^`]+)`/.exec(current.src.slice(current.pos))
    if (!match) return false
    if (!silent) current.push('inline_r', '', 0).content = match[1].trim()
    current.pos += match[0].length
    return true
  })
  md.renderer.rules.inline_r = (tokens, index) => {
    const value = state.inlineValue(tokens[index].content)
    return value === null ? `<code class="nb-inline-r" title="Shown when the page is rendered again">${escape(tokens[index].content)}</code>` : escape(value)
  }
  // `[words]{#id .class}`, with anything inside that a paragraph can have.
  md.inline.ruler.before('link', 'bracketed', (current, silent) => {
    if (current.src[current.pos] !== '[') return false
    const from = current.pos, to = md.helpers.parseLinkLabel(current, from, false)
    const attributes = to < 0 ? null : /^\{[^{}\n]*[#.=][^{}\n]*\}/.exec(current.src.slice(to + 1))?.[0]
    if (!attributes) return false
    if (!silent) {
      const { id, classes, attributes: { style } } = parseAttributes(attributes)
      const tag = classes.includes('underline') || classes.includes('ul') ? 'u' : classes.includes('mark') ? 'mark' : 'span'
      const open = current.push('bracketed_open', tag, 1)
      // In a homework, an answer can't take the name of something on the page.
      if (html && id) open.attrSet('id', id)
      if (classes.length) open.attrSet('class', classes.join(' '))
      if (html && style) open.attrSet('style', style)
      const end = current.posMax
      current.pos = from + 1
      current.posMax = to
      current.md.inline.tokenize(current)
      current.push('bracketed_close', tag, -1)
      current.posMax = end
    }
    current.pos = to + 1 + attributes.length
    return true
  })
  md.inline.ruler.before('link', 'reference', (current, silent) => {
    const rest = current.src.slice(current.pos)
    if (rest[0] === '[') {
      const note = /^\[\^([^\]]+)\]/.exec(rest)
      if (note) {
        if (!silent) current.push('note_reference', '', 0).content = note[1]
        current.pos += note[0].length
        return true
      }
      const cite = /^\[([^\][]*-?@[^\][]+)\](?!\()/.exec(rest)
      if (!cite) return false
      if (!silent) Object.assign(current.push('citation', '', 0), { content: cite[1], markup: cite[0] })
      current.pos += cite[0].length
      return true
    }
    const bare = /^@([\w][\w:.#$%&+?<>~/-]*[\w])/.exec(rest)
    if (!bare || /\w/.test(current.src[current.pos - 1] || '')) return false
    if (!silent) Object.assign(current.push('citation', '', 0), { content: `@${bare[1]}`, markup: bare[0] })
    current.pos += bare[0].length
    return true
  })
  md.renderer.rules.citation = (tokens, index) => {
    const keys = [...tokens[index].content.matchAll(/-?@([\w][\w:.#$%&+?<>~/-]*[\w])/g)].map(match => match[1])
    const found = keys.map(key => state.pageReferences.references.get(key)).filter(Boolean)
    if (found.length === keys.length && found.length) return found.join(', ')
    const cited = state.pageReferences.citations.get(keys.join(' '))
    return cited || `<span class="nb-reference">${escape(tokens[index].markup)}</span>`
  }
  md.renderer.rules.note_reference = (tokens, index) => {
    const number = state.noteNumber(tokens[index].content)
    return `<a href="#fn${number}" class="footnote-ref" role="doc-noteref"><sup>${number}</sup></a>`
  }
  md.inline.ruler.push('attributes', (current, silent) => {
    if (current.src[current.pos] !== '{' || current.pending) return false
    const match = /^\{[^{}\n]*\}/.exec(current.src.slice(current.pos))
    const target = current.tokens.at(-1)
    if (!match || !target || !['image', 'link_close', 'code_inline'].includes(target.type)) return false
    if (silent) return true
    if (target.type === 'image') {
      const width = classroomImageCssWidth(classroomImageAttributes(match[0])?.width?.value)
      if (width) target.attrSet('style', `width:${width}`)
    }
    current.pos += match[0].length
    return true
  })
  md.inline.ruler.push('scripts', (current, silent) => {
    const match = /^([~^])([^\s~^]+)\1(?![~^])/.exec(current.src.slice(current.pos))
    if (!match) return false
    if (!silent) {
      const tag = match[1] === '~' ? 'sub' : 'sup'
      current.push('html_inline', '', 0).content = `<${tag}>${escape(match[2])}</${tag}>`
    }
    current.pos += match[0].length
    return true
  })
}

export function createRenderer({ body, html = true, macros = () => ({}), resolveImage = path => path, katex = null }) {
  const state = {
    katex, macros, pageReferences: readReferences(body), inlineValues: new Map(), notes: [],
    inlineValue: expression => state.inlineValues.get(expression) ?? null,
    noteNumber(label) {
      if (!state.notes.includes(label)) state.notes.push(label)
      return state.notes.indexOf(label) + 1
    },
  }
  const md = new MarkdownIt({ html, typographer: true, linkify: false })
  pandocInline(md, state, html)
  md.renderer.rules.table_open = () => '<div class="nb-table"><table class="table">\n'
  md.renderer.rules.table_close = () => '</table></div>\n'
  md.renderer.rules.fence = (tokens, index) => {
    const language = tokens[index].info.trim().replace(/^\{?\.?/, '').split(/[\s,}]/)[0]
    return `<div class="nb-code"><pre><code>${highlightHtml(tokens[index].content.replace(/\n$/, ''), language)}</code></pre></div>\n`
  }
  const image = md.renderer.rules.image
  md.renderer.rules.image = (tokens, index, options, env, self) => {
    const token = tokens[index]
    const path = token.attrGet('src')
    token.attrSet('src', resolveImage(path) || path)
    token.attrJoin('class', 'img-fluid')
    token.attrSet('data-nb-image', path)
    return image(tokens, index, options, env, self)
  }

  const markdown = text => {
    // Notes for `#<1>` markers in the chunk above are written the same way.
    const lines = text.split('\n')
    if (lines.every(line => /^\s*#\s*<\d+>\s+\S/.test(line))) text = lines.map(line => line.replace(/^\s*#\s*<(\d+)>\s+/, '$1. ')).join('\n')
    const pdf = /^<embed\b[^>]*\bsrc\s*=\s*["']((?!\w+:|\/)[^"']+\.pdf)["'][^>]*>\s*$/i.exec(text.trim())
    if (pdf) {
      const url = md.utils.escapeHtml(resolveImage(pdf[1]) || pdf[1])
      // A phone shows a page of it at most, and some browsers none: the link is always there.
      const view = navigator.pdfViewerEnabled === false ? '' : `<object data="${url}" type="application/pdf" aria-label="PDF"></object>`
      return `<div class="nb-pdf" data-nb-pdf="${md.utils.escapeHtml(pdf[1])}">${view}<a href="${url}" target="_blank" rel="noopener">Open the PDF</a></div>`
    }
    return md.render(text)
  }

  function drawBlocks(blocks) {
    return blocks.map(block => {
      if (['comment', 'definition', 'front', 'shortcode'].includes(block.kind)) return ''
      if (block.kind === 'footnote') return ''
      if (block.kind === 'heading') {
        const { level } = block
        const text = block.raw.replace(/^#+\s*/, '').replace(/\s*\{[^{}]*\}\s*$/, '')
        return `<h${level}>${md.renderInline(text)}</h${level}>`
      }
      if (block.kind === 'table') {
        const caption = /\n\s*\n?\s*(?::|Table:)\s+([^\n]+)\s*$/.exec(block.raw)
        const drawn = markdown(caption ? block.raw.slice(0, caption.index) : block.raw)
        return caption ? drawn.replace('<thead>', `<caption>${md.renderInline(caption[1].replace(/\s*\{[^{}]*\}\s*$/, ''))}</caption><thead>`) : drawn
      }
      if (block.kind === 'cell') return `<div class="nb-code"><pre><code>${highlightHtml(block.code, block.engine)}</code></pre></div>`
      if (block.kind !== 'div') {
        if (block.kind === 'math') return `<p>${md.renderInline(block.raw.trim())}</p>`
        const figure = /^!\[([\s\S]*)\]\([^)]*\)(?:\{[^}]*\})?$/.exec(block.raw.trim())
        if (figure?.[1] && !/\]\(/.test(figure[1]) && !/^(?:Photo|Plot) \d+$/.test(figure[1])) {
          return `<figure class="figure nb-figure">${md.renderInline(block.raw.trim())}<figcaption class="figure-caption">${md.renderInline(figure[1])}</figcaption></figure>`
        }
        // A line of TeX can begin like a list or a heading.
        if (block.kind === 'paragraph' && block.raw.includes('$$')) return `<p>${md.renderInline(block.raw.trim())}</p>`
        return markdown(block.raw)
      }
      const callout = block.classes.find(name => name.startsWith('callout-'))
      const inner = [...block.children]
      if (!callout) return `<div class="${md.utils.escapeHtml(block.classes.join(' '))}">${drawBlocks(inner)}</div>`
      const kind = callout.slice(8)
      let title = block.attributes.title || kind[0].toUpperCase() + kind.slice(1)
      if (inner[0]?.kind === 'heading') title = inner.shift().raw.replace(/^#+\s*/, '').replace(/\s*\{[^{}]*\}\s*$/, '')
      return `<div class="callout callout-style-simple ${callout} no-icon callout-titled"><div class="callout-header d-flex align-content-center">`
        + `<div class="callout-title-container flex-fill">${md.renderInline(title)}</div></div><div class="callout-body-container callout-body">${drawBlocks(inner)}</div></div>`
    }).join('')
  }

  /** What Quarto numbered keeps its number, its ID and its frame: only what was changed in it is drawn again. */
  function asNumbered(block, node, previous) {
    const { id } = parseAttributes(/\{[^{}]*\}\s*$/.exec(block.raw)?.[0] || '')
    if (block.kind === 'math') {
      if (!id || ![...previous.querySelectorAll('[id]')].some(own => own.id === id)) return node
      const words = new DOMParser().parseFromString(state.pageReferences.references.get(id) || '', 'text/html').body.textContent
      const number = /\\tag\{([^{}]+)\}/.exec(previous.textContent)?.[1] || /(\S+)$/.exec(words)?.[1]
      const tex = block.raw.trim().replace(/^\$\$/, '').replace(/\$\$\s*\{#[^{}]*\}$/, '').trimEnd()
      const own = previous.ownerDocument.createElement('span')
      own.id = id
      own.innerHTML = md.renderInline(`$$${tex}${number ? `\n\\tag{${number}}` : ''}\n$$`)
      node.replaceChildren(own)
      return node
    }
    // "Figure 2:" and "(a)" are Quarto's, and the rest of a caption is the source's.
    const caption = (own, html) => {
      const label = /^\s*(?:\p{L}+\u00a0[\w.]+(?::|(?=\s*$))|\(\w+\)(?=\s|$))/u.exec(own.textContent)?.[0].trim() || ''
      own.innerHTML = `${md.utils.escapeHtml(label)}${label && html ? ' ' : ''}${html}`
    }
    const copy = previous.cloneNode(true)
    copy.querySelectorAll('.nb-ui').forEach(extra => extra.replaceWith())
    copy.querySelectorAll('.nb-image').forEach(frame => frame.replaceWith(...frame.childNodes))
    if (previous.tagName === 'FIGCAPTION' && block.kind === 'paragraph') {
      caption(copy, md.renderInline(block.raw.trim()))
      return copy
    }
    if (!previous.matches('.quarto-float, .quarto-figure') || (id || '') !== previous.id) return node
    const [was, now] = [copy, node].map(place => place.matches('img, table') ? place : place.querySelector('img, table'))
    if (!was || !now || was.tagName !== now.tagName) return node
    const text = copy.querySelector('figcaption')
    if (text) caption(text, (now.tagName === 'IMG' ? node.querySelector('figcaption') : now.querySelector('caption'))?.innerHTML || '')
    now.querySelector('caption')?.replaceWith()
    if (now.tagName === 'IMG') now.classList.add(...was.classList)
    was.replaceWith(now)
    return copy
  }

  return {
    state,
    inline: text => md.renderInline(text),
    /** One element for a block. `previous` lends what Quarto added: number, theorem title, class. */
    draw(block, previous = null) {
      const doc = body.ownerDocument
      const holder = doc.createElement('div')
      holder.innerHTML = drawBlocks([block])
      let node = holder
      if (holder.children.length === 1) node = holder.children[0]
      else holder.className = 'nb-group'
      if (previous) {
        node = asNumbered(block, node, previous)
        const kept = previous.querySelector(':scope > .theorem-title')
        if (kept) (node.matches('p, div') ? node : node.querySelector('p') || node).prepend(kept.cloneNode(true), ' ')
        const number = previous.querySelector(':scope > .header-section-number, :scope > .chapter-number')
        if (number && /^H\d$/.test(node.tagName)) node.prepend(number.cloneNode(true), ' ')
        if (previous.tagName === node.tagName && /^H\d$/.test(node.tagName) && previous.id) node.id = previous.id
      }
      if (block.kind === 'heading') {
        const { id } = parseAttributes(/\{[^{}]*\}\s*$/.exec(block.raw)?.[0] || '')
        if (id && !doc.getElementById(id)) node.id = id
      }
      return node
    },
    drawText: text => drawBlocks(parseBlocks(text, { first: 1 }).children),
  }
}

/** Values Quarto printed for inline R, read back from the sentence around them. */
export function readInlineValues(raw, text) {
  const values = new Map()
  const parts = String(raw).split(/`(?:r|\{r\})\s+([^`]+)`/)
  if (parts.length < 3) return values
  const plain = part => part.replace(/\$[^$]*\$/g, ' ').replace(/\]\([^)]*\)|[*_`[\]\\]/g, '').replace(/\s+/g, ' ')
  const page = String(text).replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ')
  for (let i = 1; i < parts.length; i += 2) {
    if (/\$[^$]*$/.test(parts.slice(0, i).filter((_part, at) => at % 2 === 0).join('').replace(/\$[^$]*\$/g, ''))) continue
    const before = plain(parts[i - 1]).slice(-24)
    const after = plain(parts[i + 1]).slice(0, 24)
    const from = before.trim() ? page.indexOf(before) : 0
    if (from < 0) continue
    const start = from + (before.trim() ? before.length : 0)
    const end = after.trim() ? page.indexOf(after, start) : page.length
    if (end > start && end - start < 80) values.set(parts[i].trim(), page.slice(start, end).trim())
  }
  return values
}
