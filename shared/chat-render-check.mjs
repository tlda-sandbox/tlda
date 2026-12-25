import { baseMacros } from './katex-base-macros.mjs'
import { chatProposal } from './chat-proposal.mjs'
import { chatMarkdownCode, normalizeChatDisplayMathDelimiters } from './chat-math-normalize.mjs'
import { renderChatMath, replaceChatMath } from './chat-math-render.mjs'

// Shared render-validity check for fleet chat markdown surfaces. Used by
// outgoing chat() and by unquote/rechat so a markdown file gets the same
// warning whether it was shared directly or exposed later by unquote.

/**
 * `macros` is the project's macro map, or NULL when it could not be loaded.
 *
 * Those are different facts and this function must not collapse them. An empty
 * map is a measurement — the preamble defines nothing — and null is the absence
 * of one: a timeout, an unbuilt project, an unreachable server. Reporting the
 * second as the first is what told an agent "you have no project preamble set"
 * while 56 macros sat in the artifact, and what had someone set their preamble
 * twice.
 *
 * Null is the default because a caller that passes nothing has measured nothing.
 */
export function checkChatRender(message, macros = null) {
  const validity = []
  const style = []
  const macrosKnown = macros !== null && macros !== undefined
  const hasPaperMacros = macrosKnown && Object.keys(macros).length > 0
  const renderMacros = { ...baseMacros, ...(macros || {}) }
  let suggestedSetMacros = false
  if (message.includes('```proposal')) {
    message = message.replace(/```[\s\S]*?```/g, fence => {
      const proposal = chatProposal(fence)
      return proposal ? Object.values(proposal).join('\n\n') : fence
    })
  }
  // A space preserves the boundary when taking literal code out of the prose checks.
  const normalizedMathMessage = normalizeChatDisplayMathDelimiters(String(message || '').replace(chatMarkdownCode, ' '))

  const fenceCount = (String(message).match(/```/g) || []).length
  if (fenceCount % 2 !== 0) {
    validity.push('Unclosed code fence (odd number of ```) — everything after the open fence renders as a code block on Skip\'s screen. Close it, then re-chat with `amend_id` to fix it in place.')
  }
  const displayDollarCount = (normalizedMathMessage.match(/\$\$/g) || []).length
  if (displayDollarCount % 2 !== 0) {
    validity.push('Unclosed `$$` display-math block (odd number of `$$`) — the math will not render. Close the block, then re-chat with `amend_id`.')
  }

  const displayBlocks = (normalizedMathMessage.match(/\$\$[\s\S]*?\$\$/g) || [])
  if (displayBlocks.length > 1) {
    style.push(`${displayBlocks.length} separate display blocks — consider combining into one \\begin{aligned} block so all steps are visible together.`)
  }
  const proseLines = normalizedMathMessage.split(/\$\$[\s\S]*?\$\$/)
  const proseBetween = proseLines.slice(1, -1).filter(p => p.trim().length > 0)
  if (proseBetween.length > 0 && displayBlocks.length > 1) {
    style.push(`Prose narration between display equations. If these are sequential algebra steps, put them in one block without interleaved text.`)
  }
  if (/\\text\{.*(?:by|since|because|using|from|note|recall).*\}/i.test(message) && displayBlocks.length > 0) {
    const textAnnotations = (message.match(/\\text\{[^}]*\}/g) || []).length
    if (textAnnotations > 2) {
      style.push(`${textAnnotations} \\text{} annotations in display math. Show the steps and let the reader follow — don't narrate each one.`)
    }
  }
  const unrendered = replaceChatMath(normalizedMathMessage, (_math, tex, display) => {
    try {
      renderChatMath(tex, display, renderMacros)
    } catch (e) {
      const undefinedMacro = /Undefined control sequence/.test(e.message)
      if (undefinedMacro && !hasPaperMacros) {
        if (!suggestedSetMacros) {
          suggestedSetMacros = true
          validity.push(macrosKnown
            ? `Math uses macros that aren't loaded, and you have no project preamble set — so the chat renderer can't display them either. Your preamble is normally the project your working directory belongs to; if you are outside a linked checkout, point it at a document once with \`configuration({ project: "<name>" })\`, or include the macro definitions in the message. (Physics-package commands like \\norm, \\qty are always available.)`
            // Say the measured thing. We could not read the preamble, so we do
            // not know whether these macros are defined — they may well render
            // for the reader exactly as written, and telling an agent to go set a
            // preamble it already has is how this cost a person the same work twice.
            : `Math uses macros that aren't loaded here, and your project's preamble could not be read — so this may render correctly for him and this check cannot tell. Nothing to fix if the macros are defined in your paper. If you want certainty, \`configuration()\` reports the preamble it can see, or include the macro definitions in the message. (Physics-package commands like \\norm, \\qty are always available.)`)
        }
      } else {
        const snippet = tex.length > 40 ? tex.slice(0, 40) + '…' : tex
        validity.push(`LaTeX parse error in \`${display ? '$$' : '$'}${snippet}${display ? '$$' : '$'}\`: ${e.message}`)
      }
    }
    return ' '
  })
  for (const match of unrendered.matchAll(/(?<![\\$])\$(?!\$)(?:\\[^\r\n]|[^\\$\r\n])+?\$(?!\$)/g)) {
    const before = unrendered.slice(0, match.index).match(/\w+$/)?.[0]
    const after = unrendered.slice(match.index + match[0].length).match(/^\w+/)?.[0]
    if (before) {
      validity.push(`\`$\` delimiter glued to text "${before}$..." — the chat renderer leaves this math as text. Add a space before \`$\`.`)
    }
    if (after) {
      validity.push(`\`$\` delimiter glued to text "...$${after}" — the chat renderer leaves this math as text. Add a space after \`$\`.`)
    }
  }
  if (/(?<!\\)\\{1,2}[()]/.test(unrendered)) {
    validity.push('Unpaired inline math delimiter `\\(` or `\\)`. Keep both delimiters and the inline expression on the same line.')
  }
  const codeBlocks = message.match(/```[\s\S]*?```/g) || []
  for (const block of codeBlocks) {
    const language = block.slice(3).match(/^([^\s`]*)/)?.[1]?.toLowerCase()
    if (language === 'tex' || language === 'latex') continue
    const inner = block.slice(3, -3).replace(/^[a-z]*\n/, '')
    if (/\\(?:begin|end|frac|sum|int|prod|hat|bar|tilde|mathbb|mathrm|operatorname|left|right|alpha|beta|gamma|theta|lambda|mu|sigma|phi|psi|omega|infty|partial|nabla|sqrt|over|under)\b/.test(inner)) {
      validity.push(`Don't put LaTeX in a code block unless you want to show the code itself, not the rendered math. Use $$ delimiters for display math or $ for inline — the chat renderer supports KaTeX. You can fix this in place by re-chatting with amend_id after it sends.`)
    }
  }
  return { validity, style }
}
