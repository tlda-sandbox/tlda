export const chatMarkdownCode = /```[\s\S]*?```|(?<![`\\])(?<ticks>`+)(?!`)(?:(?!\r?\n[ \t]*\r?\n)[\s\S])*?(?<!`)\k<ticks>(?!`)/g

function maskMarkdownCode(text) {
  const masks = []
  const token = (i) => `\uE000CHATMATH${i}\uE001`
  const masked = text.replace(chatMarkdownCode, match => token(masks.push(match) - 1))

  return {
    masked,
    restore: (value) => value.replace(/\uE000CHATMATH(\d+)\uE001/g, (_, id) => masks[Number(id)]),
  }
}

function looksLikeDisplayMath(tex) {
  return /\\[A-Za-z]+|[_^{}=<>]|[+\-*/]|(?:^|\s)(?:sum|prod|lim|min|max|argmin|argmax)(?:\s|$)/.test(tex)
}

export function normalizeChatDisplayMathDelimiters(text = '') {
  const { masked, restore } = maskMarkdownCode(String(text))
  const normalized = masked
    .replace(/\\{1,2}\[([\s\S]*?)\\{1,2}\]/g, (_, tex) => `$$${tex}$$`)
    // Ordinary parentheses belong to the TeX. Another explicit opener starts a new span.
    .replace(/(?<!\\)\\{1,2}\(((?:(?!\\{1,2}[()])[^\r\n])*)\\{1,2}\)/g, (_, tex) => `$${tex}$`)
    .replace(/(^|\n)([ \t]*)\[[ \t]*\n([\s\S]*?)\n[ \t]*\][ \t]*(?=\n|$)/g, (match, prefix, indent, tex) => {
      return looksLikeDisplayMath(tex) ? `${prefix}${indent}$$${tex}$$` : match
    })

  return restore(normalized)
}
