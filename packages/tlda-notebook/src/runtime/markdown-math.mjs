import katex from 'katex'

/**
 * Standalone KaTeX + Markdown renderer with optional host-supplied macro map
 * (zero dependency on tlda's app macro store).
 */
export function renderMarkdownMathWith(text, showErrors, md, { macros = null } = {}) {
  const katexOptions = {
    ...(macros && typeof macros === 'object' ? { macros: { ...macros } } : {}),
    throwOnError: true,
  }
  const placeholders = []

  const renderMath = (content, displayMode) => {
    try {
      return katex.renderToString(content.trim(), { ...katexOptions, displayMode })
    } catch (e) {
      if (!showErrors) return ''
      const msg = String(e?.message || e || 'parse error').replace(/</g, '&lt;')
      return displayMode
        ? `<div style="color:#b91c1c;font-size:11px;margin:4px 0">${msg}</div>`
        : `<span style="color:#b91c1c;font-size:11px">${msg}</span>`
    }
  }

  const makeToken = html => {
    const idx = placeholders.length
    placeholders.push(html)
    // Alphanumeric token survives markdown-it untouched.
    return `MATHPLACEHOLDERZZZ${idx}ZZZ`
  }

  let processed = String(text || '').replace(/\$\$([\s\S]+?)\$\$/g, (m, content, offset) => {
    const token = makeToken(renderMath(content, true))
    const before = text.slice(Math.max(0, offset - 1), offset)
    const afterEnd = offset + m.length
    const after = text.slice(afterEnd, afterEnd + 1)
    const standalone = (offset === 0 || before === '\n') && (afterEnd >= text.length || after === '\n')
    return standalone ? `\n\n${token}\n\n` : token
  })
  processed = processed.replace(/\$([^$\n]+)\$/g, (_m, content) => makeToken(renderMath(content, false)))

  let html = md.render(processed)
  html = html.replace(/<p>\s*(MATHPLACEHOLDERZZZ\d+ZZZ)\s*<\/p>/g, '$1')
  html = html.replace(/MATHPLACEHOLDERZZZ(\d+)ZZZ/g, (_m, idx) => placeholders[Number(idx)] || '')
  return html
}
