import { StreamLanguage, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { Decoration, ViewPlugin, lineNumbers } from '@codemirror/view'
import { r } from '@codemirror/legacy-modes/mode/r'
import { classHighlighter, highlightTree } from '@lezer/highlight'

const language = StreamLanguage.define(r)
const annotation = /^#\s*<(\d+)>\s*$/

function callAt(after) {
  return /^\s*\(/.test(after)
}

const annotatedComments = ViewPlugin.fromClass(class {
  constructor(view) {
    this.decorations = this.highlight(view)
  }
  update(update) {
    if (update.docChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.decorations = this.highlight(update.view)
    }
  }
  highlight(view) {
    const decorations = []
    syntaxTree(view.state).iterate({
      enter(node) {
        if (node.name === 'comment' && annotation.test(view.state.sliceDoc(node.from, node.to))) {
          decorations.push(Decoration.mark({ class: 'signals-r-note-comment' }).range(node.from, node.to))
        }
        if (node.name === 'variableName' && callAt(view.state.sliceDoc(node.to, view.state.doc.lineAt(node.to).to))) {
          decorations.push(Decoration.mark({ class: 'signals-r-call' }).range(node.from, node.to))
        }
      },
    })
    return Decoration.set(decorations)
  }
}, { decorations: plugin => plugin.decorations })

export const signalsRPresentation = [language, syntaxHighlighting(classHighlighter), lineNumbers(), annotatedComments]

export function signalsRAnnotationMarkdown(source, parser) {
  const tokens = parser.parse(source, {})
  const lines = source.split('\n')
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i]
    const next = tokens[i + 1]
    if (token.type !== 'fence' || !/^\{?(?:r|webr)(?:[\s,}]|$)/.test(token.info.trim()) ||
        next.type !== 'paragraph_open') continue
    for (let line = next.map[0]; line < next.map[1]; line++) {
      const marker = /^(\s*)#\s*<(\d+)>[ \t]+/.exec(lines[line])
      if (!marker) continue
      lines[line] = `${marker[1]}${marker[2]}. ${lines[line].slice(marker[0].length)}`
    }
  }
  return lines.join('\n')
}

export function signalsRPreview(token, escape) {
  const label = /^\s*#\|\s*label:\s*([A-Za-z0-9_-]+)\s*$/m.exec(token.content)?.[1]
  const source = token.content.replace(/^(?:\s*#\|[^\n]*\n)+/, '').replace(/^\n|\n$/g, '')
  const ranges = []
  highlightTree(language.parser.parse(source), classHighlighter, (from, to, classes) => {
    ranges.push({ from, to, classes })
  })
  let offset = 0
  let rangeStart = 0
  const lines = source.split('\n').map((line, index) => {
    const end = offset + line.length
    let rendered = ''
    let note
    let cursor = offset
    while (ranges[rangeStart]?.to <= offset) rangeStart++
    for (let i = rangeStart; i < ranges.length && ranges[i].from < end; i++) {
      const range = ranges[i]
      const from = Math.max(range.from, offset)
      const to = Math.min(range.to, end)
      if (from > cursor) rendered += escape(source.slice(cursor, from))
      const content = source.slice(from, to)
      const mark = range.classes.split(' ').includes('tok-comment') && annotation.exec(content)
      if (mark) {
        note = mark[1]
      } else {
        const call = range.classes === 'tok-variableName' && callAt(source.slice(range.to, end))
        rendered += `<span class="${range.classes}${call ? ' signals-r-call' : ''}">${escape(content)}</span>`
      }
      cursor = to
    }
    rendered += escape(source.slice(cursor, end))
    offset = end + 1
    const marker = note ? `<span class="signals-r-note-marker" aria-hidden="true">${note}</span>` : ''
    return `<span class="signals-r-preview-line"${note ? ` data-code-note="${note}"` : ''}><span class="signals-r-preview-number" aria-hidden="true">${index + 1}</span><span class="signals-r-preview-source">${rendered || ' '}</span>${marker}</span>`
  })
  return `<div class="signals-r-preview"${label ? ` data-chunk-output="${label}"` : ''}><pre><code>${lines.join('')}</code></pre></div>\n`
}

export function connectSignalsRNotes(preview) {
  for (const block of preview.querySelectorAll('.signals-r-preview')) {
    const lines = [...block.querySelectorAll('[data-code-note]')]
    const notes = block.nextElementSibling
    if (!lines.length || notes?.tagName !== 'OL') continue
    notes.classList.add('signals-r-preview-notes')
    let active
    const controls = []
    function select(note) {
      active = active === note ? null : note
      for (const line of lines) line.classList.toggle('signals-r-preview-selected', line.dataset.codeNote === active)
      for (const [number, control] of controls) control.setAttribute('aria-pressed', String(number === active))
    }
    let number = Number(notes.getAttribute('start') || 1)
    for (const item of notes.children) {
      const note = String(number++)
      if (!lines.some(line => line.dataset.codeNote === note)) continue
      const button = preview.ownerDocument.createElement('button')
      button.type = 'button'
      button.className = 'signals-r-note-marker'
      button.textContent = note
      button.setAttribute('aria-label', `Highlight code annotation ${note}`)
      button.setAttribute('aria-pressed', 'false')
      button.addEventListener('click', () => select(note))
      item.prepend(button)
      controls.push([note, button])
    }
  }
}
