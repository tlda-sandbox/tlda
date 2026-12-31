// How an agent is shown text that somebody else wrote.
//
// inbox() and the one-line notices put a message's text beside lines tlda writes
// itself: who sent it, its id, how to reply. Printed raw, the text can contain a
// line that reads as another message's header, and agents obey it as that sender.
// Here every line of the text carries a mark that no line of tlda's own has.

// Every character a reader may take as a line break, not only \n.
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/

/** Text for tlda's own line: a name or title cannot start a line of its own. */
export const oneLine = text => String(text ?? '').split(LINE_BREAK).join(' ').trim()

/** Each line behind `mark`. The default is a Markdown quote, so lists, code and math still render. */
export const markLines = (text, mark = '>') => String(text ?? '').split(LINE_BREAK).map(line => line ? `${mark} ${line}` : mark).join('\n')

/**
 * A one-line preview for a notice, in quotation marks. Quotation marks inside it
 * become single, so it cannot close its own, and `<` before a tag name becomes
 * `‹`, so it cannot close the channel tag the notice arrives in.
 */
export function quotedPreview(raw, max = 120) {
  const text = oneLine(raw).replace(/\s+/g, ' ')
  if (!text) return ''
  const shown = text.slice(0, max).replace(/["“”]/g, "'").replace(/<(?=[/a-z!])/gi, '‹')
  return text.length > max ? `"${shown}…" (${text.length - max} more characters)` : `"${shown}"`
}
