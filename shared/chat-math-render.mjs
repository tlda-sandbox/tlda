import katex from 'katex'
import { chatMarkdownCode } from './chat-math-normalize.mjs'

const mathOrCode = new RegExp([
  chatMarkdownCode.source,
  String.raw`\$\$(?<block>[\s\S]*?)\$\$`,
  String.raw`(?<![\\$\w])\$(?!\$)(?<inline>(?:\\[^\r\n]|[^\\$\r\n])+?)\$(?![\\$\w])`,
].join('|'), 'g')

export function replaceChatMath(text, replace) {
  return text.replace(mathOrCode, (match, _ticks, block, inline, offset, source) =>
    block == null && inline == null ? match : replace(match, block ?? inline, block != null, offset, source),
  )
}

export function renderChatMath(tex, displayMode, macros) {
  return katex.renderToString(tex.trim(), { displayMode, throwOnError: true, strict: false, macros: { ...macros } })
}
