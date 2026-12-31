/**
 * How long a web page (a Quarto chapter, a homework) is to read. It has no
 * printed pages, so this counts what a reader goes through: words of prose,
 * and separately the displayed equations, figures and lines of code.
 */
import { parse } from 'parse5'

export const WORDS_PER_MINUTE = 200
const SKIPPED = new Set(['script', 'style', 'nav', 'template', 'head', 'button', 'noscript', 'mjx-container', 'annotation'])
const attribute = (node, name) => node.attrs?.find(attr => attr.name === name)?.value ?? ''
const classes = node => attribute(node, 'class').split(/\s+/)

function find(node, test) {
  if (test(node)) return node
  for (const child of node.childNodes ?? []) {
    const found = find(child, test)
    if (found) return found
  }
  return null
}

function plain(node) {
  if (node.nodeName === '#text') return node.value
  if (SKIPPED.has(node.tagName) || classes(node).includes('anchorjs-link')) return ''
  return (node.childNodes ?? []).map(plain).join('')
}

const empty = () => ({ words: 0, equations: 0, figures: 0, codeLines: 0 })

export function webPageLength(html) {
  const document = parse(html)
  const main = find(document, node => node.tagName === 'main') ?? find(document, node => node.tagName === 'body')
  const sections = []
  const total = empty()
  let open = []
  const add = (kind, count) => {
    total[kind] += count
    for (const section of open) section[kind] += count
  }
  // A run of text ends at a block, so "one</p><p>two" is two words and "on<em>e</em>" is one.
  let run = ''
  const flush = () => { add('words', run.match(/[\p{L}\p{N}][^\s]*/gu)?.length ?? 0); run = '' }
  const inline = new Set(['a', 'abbr', 'b', 'cite', 'code', 'em', 'i', 'kbd', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'u'])
  const visit = node => {
    if (node.nodeName === '#text') { run += node.value; return }
    if (SKIPPED.has(node.tagName)) return
    const named = classes(node)
    if (named.includes('math')) {
      // A formula in a sentence reads as a word; a display is counted as one display.
      if (named.includes('display')) { flush(); add('equations', 1) } else run += ' x '
      return
    }
    if (node.tagName === 'pre') { flush(); add('codeLines', plain(node).split('\n').filter(line => line.trim()).length); return }
    if (node.tagName === 'img' || node.tagName === 'svg') { flush(); add('figures', 1); return }
    const level = /^h([1-6])$/.exec(node.tagName ?? '')?.[1]
    if (level && !named.includes('title')) {
      flush()
      const section = { title: plain(node).replace(/\s+/g, ' ').trim(), level: Number(level), ...empty() }
      open = [...open.filter(held => held.level < section.level), section]
      sections.push(section)
    }
    const block = node.tagName && !inline.has(node.tagName)
    if (block) flush()
    for (const child of node.childNodes ?? []) visit(child)
    if (block) flush()
  }
  if (main) visit(main)
  flush()
  return { ...total, sections }
}

const minutes = words => words < WORDS_PER_MINUTE / 2 ? '<1' : String(Math.round(words / WORDS_PER_MINUTE))

export function webPageLengthMarkdown({ project, file, length }) {
  const counted = [[length.equations, 'displayed equation'], [length.figures, 'figure'], [length.codeLines, 'line of code', 'lines of code']]
    .filter(([count]) => count).map(([count, one, many = `${one}s`]) => `${count} ${count === 1 ? one : many}`)
  const lines = [
    `Length: ${project} (${file})`, '',
    `${length.words} words, about ${minutes(length.words)} min to read${counted.length ? `; ${counted.join(', ')}` : ''}. It is a web page, so it has no printed pages.`,
    `Minutes are words at ${WORDS_PER_MINUTE} a minute. Equations, figures, code and exercises take longer and are not in them. Folded callouts and every tab are counted.`,
  ]
  if (length.sections.length) {
    const top = Math.min(...length.sections.map(section => section.level))
    lines.push('', 'A section includes its subsections.', '', '| Section | Words | Min | Equations | Figures | Code lines |', '| --- | --- | --- | --- | --- | --- |')
    for (const s of length.sections) lines.push(`| ${'\u2003'.repeat(s.level - top)}${s.title.replace(/\|/g, '\\|')} | ${s.words} | ${minutes(s.words)} | ${s.equations || ''} | ${s.figures || ''} | ${s.codeLines || ''} |`)
  }
  return lines.join('\n')
}
