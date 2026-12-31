// Reads a page Quarto rendered as an ordered tree of items that blocks of the
// source can be matched to. The page's own elements are kept, never rebuilt.

import { alignBlocks, wordsOf } from '../core/blocks.mjs'

const SKIP = 'script, style, link, template, nav, noscript, #title-block-header, .quarto-title-block, #quarto-appendix, #refs, section.footnotes, .nb-ui'
const LEAVES = { P: 'paragraph', UL: 'list', OL: 'list', DL: 'list', BLOCKQUOTE: 'quote', TABLE: 'table', HR: 'rule', PRE: 'code', FIGURE: 'figure', IMG: 'figure' }

/** Text of an element with its TeX apart, whether or not KaTeX has run yet. */
function readWords(element) {
  const copy = element.cloneNode(true)
  const tex = []
  for (const drop of copy.querySelectorAll('script, style, .screen-reader-only, .theorem-title, .nb-ui, .footnote-ref')) drop.remove()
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
    const known = (element.id && sourceIds.has(element.id)) || [...element.classList].some(name => sourceClasses.has(name))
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

export function findPageBody(doc = document) {
  return doc.querySelector('main.content, #quarto-document-content') || doc.querySelector('main') || doc.body
}

/**
 * Match every block to its element on the page. A block nobody can see on the
 * page (setup, comments, conditional content) comes back without an element.
 */
export function attachPage(blocks, body, collect = () => {}) {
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
      collect(block, item)
      if (block.kind !== 'div') continue
      let children = block.children
      // Quarto lifts a callout's leading heading into its header.
      if (item.title && children[0]?.kind === 'heading') children = children.slice(1)
      attach(children, item.items)
    }
  }
  attach(blocks, items)
  return items
}
