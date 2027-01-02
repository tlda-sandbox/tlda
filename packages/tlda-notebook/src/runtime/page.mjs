// Reads a page Quarto rendered as an ordered tree of items that blocks of the
// source can be matched to. The page's own elements are kept, never rebuilt.

import { alignBlocks, wordsOf } from '../core/blocks.mjs'

const SKIP = 'script, style, link, template, nav, noscript, #title-block-header, .quarto-title-block, #quarto-appendix, #refs, section.footnotes, .nb-ui'
const LEAVES = { P: 'paragraph', UL: 'list', OL: 'list', DL: 'list', BLOCKQUOTE: 'quote', TABLE: 'table', HR: 'rule', PRE: 'code', FIGURE: 'figure', IMG: 'figure' }

/** Text of an element with its TeX apart, whether or not KaTeX has run yet. */
function readWords(element) {
  const copy = element.cloneNode(true)
  const tex = []
  for (const drop of copy.querySelectorAll('script, style, .screen-reader-only, .theorem-title, .nb-ui, .footnote-ref, a.quarto-xref, .citation')) drop.remove()
  for (const math of copy.querySelectorAll('.math, .katex, mjx-container')) {
    if (!math.isConnected && math.parentNode === null) continue
    tex.push(math.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? math.textContent)
    math.replaceWith(' ')
  }
  return { words: wordsOf(copy.textContent), tex: wordsOf(tex.join(' ')) }
}

/** Every name Quarto may have left on a chunk, down to its figure files. */
function cellLabels(element) {
  const names = [element.dataset.label, element.dataset.tldaSavedCell, element.id.replace(/^cell-/, '')]
  for (const node of element.querySelectorAll('[id^="fig-"], [id^="tbl-"]')) names.push(node.id)
  for (const image of element.querySelectorAll('img[src]')) {
    if (!/^data:/.test(image.getAttribute('src'))) names.push(image.getAttribute('src').split(/[?#]/)[0].split('/').pop().replace(/-\d+\.\w+$/, ''))
  }
  return names.filter(Boolean)
}

function readItems(parent, { sourceIds, sourceClasses }, items = []) {
  for (const element of parent.children) {
    if (element.matches(SKIP)) continue
    // In a box with an ID, and around figures side by side, the caption is a paragraph of the source.
    if (element.tagName === 'FIGURE' && (element.querySelector('.quarto-layout-row') || sourceIds.has(element.parentElement?.id))) {
      readItems(element, { sourceIds, sourceClasses }, items)
      const caption = element.querySelector(':scope > figcaption')
      if (caption) items.push({ kind: 'paragraph', element: caption, ...readWords(caption) })
      continue
    }
    if (/^H[1-6]$/.test(element.tagName)) { items.push({ kind: 'heading', element, ...readWords(element) }); continue }
    if (element.classList.contains('cell')) {
      const code = [...element.querySelectorAll('.cell-code')].map(node => node.textContent).join('\n')
      items.push({ kind: 'cell', element, labels: cellLabels(element), words: wordsOf(code), tex: [] })
      continue
    }
    if (element.matches('div.sourceCode, .code-copy-outer-scaffold, .code-with-filename')) {
      items.push({ kind: 'code', element, words: wordsOf(element.textContent), tex: [] })
      continue
    }
    // A note's page has a picture that stands by itself in a paragraph, and its caption as what it shows.
    const alone = element.tagName === 'P' && !element.textContent.trim() && element.children.length === 1 && element.querySelector(':scope > img[data-name]')
    if (alone) { items.push({ kind: 'figure', element, words: wordsOf(alone.alt), tex: [] }); continue }
    const kind = LEAVES[element.tagName]
    if (kind) { items.push({ kind, element, ...readWords(element) }); continue }
    if (element.classList.contains('callout')) {
      const body = element.querySelector('.callout-body') || element
      const classes = [...element.classList].filter(name => name.startsWith('callout-'))
      items.push({
        kind: 'container', element, body, id: element.id || null, classes,
        title: element.querySelector('.callout-title-container'),
        items: readItems(innerBody(body, classes), { sourceIds, sourceClasses }),
      })
      continue
    }
    const known = element.classList.contains('quarto-layout-panel') || (element.id && sourceIds.has(element.id)) || [...element.classList].some(name => sourceClasses.has(name))
    if (known) {
      items.push({
        kind: 'container', element, body: element, id: element.id || null, classes: [...element.classList],
        items: readItems(element, { sourceIds, sourceClasses }),
      })
      continue
    }
    if (element.matches('.quarto-figure, .quarto-float')) { items.push({ kind: 'figure', element, ...readWords(element) }); continue }
    readItems(element, { sourceIds, sourceClasses }, items)
  }
  return items
}

/** Course pages draw an exercise as a callout around a div of the same class. */
function innerBody(body, classes) {
  const [only, ...rest] = body.children
  return only && !rest.length && only.tagName === 'DIV' && classes.some(name => only.classList.contains(name)) ? only : body
}

/** Give each equation and each stretch of text in a paragraph an element of its own. */
function splitParagraph(paragraph, parts) {
  // One with a number has its ID around it.
  const equations = [...paragraph.children].filter(node => node.matches('.math.display')
    || (node.id && node.children.length === 1 && node.firstElementChild.matches('.math.display') && node.textContent.trim() === node.firstElementChild.textContent.trim()))
  if (equations.length !== parts.filter(part => part.kind === 'math').length) return null
  const nodes = []
  let text = null
  for (const node of [...paragraph.childNodes]) {
    if (equations.includes(node)) {
      const own = paragraph.ownerDocument.createElement('p')
      own.append(node)
      nodes.push(own)
      text = null
    } else {
      if (!text && node.nodeType === 3 && !node.data.trim()) continue
      if (!text) { text = paragraph.ownerDocument.createElement('p'); nodes.push(text) }
      text.append(node)
    }
  }
  const root = paragraph.ownerDocument.createElement('div')
  root.className = `${paragraph.className} nb-run`.trim()
  if (nodes.length !== parts.length || nodes.some((node, index) => Boolean(node.querySelector('.math.display')) !== (parts[index].kind === 'math'))) {
    paragraph.append(...nodes.flatMap(node => [...node.childNodes]))
    return null
  }
  root.append(...nodes)
  paragraph.replaceWith(root)
  return { root, nodes }
}

/**
 * Fade the edge of anything wider than the page where there is more to slide
 * to. Phones draw no scrollbar, so a cut-off equation looks like a whole one.
 */
export function markWide(body, selector) {
  const mark = node => {
    const hidden = node.scrollWidth - node.clientWidth
    const wide = hidden > 1
    if (!wide && !node.classList.contains('nb-wide')) return
    node.classList.toggle('nb-wide', wide)
    node.style.setProperty('--nb-more-left', `${Math.min(28, Math.max(0, node.scrollLeft))}px`)
    node.style.setProperty('--nb-more-right', `${Math.min(28, Math.max(0, hidden - node.scrollLeft))}px`)
  }
  let waiting = 0
  const all = () => {
    waiting ||= requestAnimationFrame(() => {
      waiting = 0
      body.querySelectorAll(selector).forEach(mark)
    })
  }
  body.addEventListener('scroll', event => { if (event.target.matches?.(selector)) mark(event.target) }, { capture: true, passive: true })
  new MutationObserver(changes => {
    if (changes.some(({ target }) => !(target.nodeType === 1 ? target : target.parentElement)?.closest('.cm-editor'))) all()
  }).observe(body, { childList: true, subtree: true })
  new ResizeObserver(all).observe(body)
  void document.fonts?.ready.then(all)
}

export function findPageBody(doc = document) {
  return doc.querySelector('main.content, #quarto-document-content') || doc.querySelector('main') || doc.body
}

/**
 * Match every block to its element on the page. A block nobody can see on the
 * page (setup, comments, conditional content) comes back without an element.
 * `skip` names the blocks whose contents the page does not have.
 */
export function attachPage(blocks, body, collect = () => {}, { skip = () => false } = {}) {
  const ids = new Set()
  const classes = new Set()
  const gather = list => list.forEach(block => {
    if (block.kind !== 'div') return
    if (block.id) ids.add(block.id)
    block.classes.forEach(name => classes.add(name))
    gather(block.children)
  })
  gather(blocks)
  const items = readItems(body, { sourceIds: ids, sourceClasses: classes })
  const attach = (list, pageItems) => {
    for (const [block, item] of alignBlocks(list, pageItems)) {
      if (block.kind === 'run') {
        const parts = splitParagraph(item.element, block.children)
        if (parts) {
          collect(block, { kind: 'container', element: parts.root, body: parts.root })
          block.children.forEach((child, index) => collect(child, { kind: child.kind, element: parts.nodes[index] }))
        } else collect(block, item)
        continue
      }
      collect(block, item)
      if (block.kind !== 'div' || skip(block)) continue
      let children = block.children
      // Quarto lifts a callout's leading heading into its header.
      if (item.title && children[0]?.kind === 'heading') children = children.slice(1)
      attach(children, item.items)
    }
  }
  attach(blocks, items)
  return items
}
