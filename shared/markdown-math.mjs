// Math in Markdown, for every renderer that has to show a note the same way: the
// server's pages and the note files people open without tlda.
import katex from 'katex'

/** What a document's own preamble blocks define: \\newcommand and \\DeclareMathOperator inside $$…$$. */
export function macrosIn(source) {
  const macros = {}
  const preambleRe = /\$\$([\s\S]*?)\$\$/g
  let m
  while ((m = preambleRe.exec(source)) !== null) {
    const block = m[1]
    if (!block.includes('\\newcommand') && !block.includes('\\DeclareMathOperator')) continue
    // \newcommand{\name}[nargs]{body}
    for (const cm of block.matchAll(/\\newcommand\{(\\[a-zA-Z]+)\}(?:\[(\d+)\])?\{/g)) {
      const name = cm[1]
      const nargs = parseInt(cm[2] || '0')
      // Find the matching closing brace
      let depth = 1, i = cm.index + cm[0].length
      while (i < block.length && depth > 0) {
        if (block[i] === '{') depth++
        if (block[i] === '}') depth--
        i++
      }
      const body = block.slice(cm.index + cm[0].length, i - 1)
      // Double '#' that aren't argument refs (#1, #2..) — KaTeX uses # for args
      macros[name] = body.replace(/#(?![1-9])/g, '##')
    }
    // \DeclareMathOperator{\name}{text}
    for (const cm of block.matchAll(/\\DeclareMathOperator\*?\{(\\[a-zA-Z]+)\}\{([^}]*)\}/g)) {
      macros[cm[1]] = `\\operatorname{${cm[2]}}`
    }
  }
  return macros
}

/** $…$ and $$…$$ in markdown-it, drawn by KaTeX with `macros`. */
export function mathPlugin(md, { macros = {}, output = 'htmlAndMathml' } = {}) {
  // Display math: $$...$$
  md.block.ruler.before('fence', 'math_block', (state, startLine, endLine, silent) => {
    let pos = state.bMarks[startLine] + state.tShift[startLine]
    let max = state.eMarks[startLine]
    const src = state.src

    if (src.charCodeAt(pos) !== 0x24 || src.charCodeAt(pos + 1) !== 0x24) return false

    pos += 2
    let firstLine = src.slice(pos, max)

    if (silent) return true

    // Find closing $$
    let nextLine = startLine
    let found = false
    let lastContent = firstLine

    if (firstLine.trimEnd().endsWith('$$')) {
      found = true
      lastContent = firstLine.slice(0, firstLine.lastIndexOf('$$'))
    } else {
      nextLine++
      while (nextLine < endLine) {
        pos = state.bMarks[nextLine] + state.tShift[nextLine]
        max = state.eMarks[nextLine]
        const line = src.slice(pos, max)
        if (line.trimEnd().endsWith('$$')) {
          lastContent = line.slice(0, line.lastIndexOf('$$'))
          found = true
          break
        }
        nextLine++
      }
    }

    if (!found) return false

    // Collect math content
    let mathContent
    if (nextLine === startLine) {
      mathContent = lastContent.trim()
    } else {
      const lines = []
      for (let i = startLine; i <= nextLine; i++) {
        const lp = state.bMarks[i] + state.tShift[i]
        const lm = state.eMarks[i]
        let line = src.slice(lp, lm)
        if (i === startLine) line = line.slice(2)
        if (i === nextLine) line = lastContent
        lines.push(line)
      }
      mathContent = lines.join('\n').trim()
    }

    state.line = nextLine + 1

    const token = state.push('math_block', 'math', 0)
    token.block = true
    token.content = mathContent
    token.map = [startLine, state.line]
    token.markup = '$$'
    return true
  }, { alt: ['paragraph', 'reference', 'blockquote', 'list'] })

  // Inline math: $...$
  md.inline.ruler.after('escape', 'math_inline', (state, silent) => {
    const src = state.src
    const pos = state.pos
    if (src[pos] !== '$') return false
    if (src[pos + 1] === '$') return false  // not display math start

    // Find closing $
    let end = pos + 1
    while (end < src.length) {
      if (src[end] === '\\') { end += 2; continue }
      if (src[end] === '$') break
      end++
    }
    if (end >= src.length) return false

    const content = src.slice(pos + 1, end)
    if (!content.trim()) return false
    if (!silent) {
      const token = state.push('math_inline', '', 0)
      token.markup = '$'
      token.content = content
    }
    state.pos = end + 1
    return true
  })

  // Render tokens
  md.renderer.rules.math_inline = (tokens, idx) => {
    try {
      return katex.renderToString(tokens[idx].content, { throwOnError: false, strict: false, displayMode: false, output, macros: { ...macros } })
    } catch (e) {
      return `<span class="math-error">${md.utils.escapeHtml(tokens[idx].content)}</span>`
    }
  }

  md.renderer.rules.math_block = (tokens, idx) => {
    const content = tokens[idx].content
    // Skip preamble-only blocks (just \newcommand/\DeclareMathOperator definitions)
    if (/^[\s\\]*(newcommand|DeclareMathOperator|def\b)/.test(content.trim()) && !content.includes('=')) {
      return '' // suppress preamble block from output
    }
    // Same line anchor every other block gets (see installLineAnchorPlugin):
    // without it a formula reads back unanchored and the highlight cannot point.
    const mapLine = tokens[idx].map?.[0]
    const anchor = mapLine != null ? ` id="line-${mapLine + 1}"` : ''
    try {
      return `<p${anchor}>` + katex.renderToString(content, { throwOnError: false, strict: false, displayMode: true, output, macros: { ...macros } }) + '</p>\n'
    } catch (e) {
      return `<p${anchor} class="math-error">${md.utils.escapeHtml(tokens[idx].content)}</p>\n`
    }
  }
}
