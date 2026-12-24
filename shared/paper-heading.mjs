import { crefDisplay } from './cref-display.mjs'
import { readTexArgument } from './tex-outline-parser.mjs'

const referenceCommands = new Set(['ref', 'getrefnumber', 'eqref', 'cref', 'Cref', 'autoref'])
const textCommands = new Set(['emph', 'textbf', 'textit', 'textnormal', 'textrm', 'texttt', 'textsf', 'textsc', 'mbox'])
const letters = { o: 'ø', O: 'Ø', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', ss: 'ß', l: 'ł', L: 'Ł' }
const accents = { "'": '\u0301', '"': '\u0308', '\u0060': '\u0300', '^': '\u0302', '~': '\u0303', '=': '\u0304', c: '\u0327', v: '\u030c' }

function headingReference(command, label, findLabel) {
  const record = findLabel(label)
  const number = record?.number
  if (!number) return '[unresolved reference]'
  if (command === 'ref' || command === 'getrefnumber') return number
  if (command === 'eqref') return '(' + number + ')'
  return crefDisplay({ type: record.cref, name: record.crefName, number })
    || (record.envName ? record.envName + ' ' + number : number)
}

/** Render the text commands a paper title uses, leaving delimited math intact. */
export function paperHeading(text, { findLabel = () => null, pdfText = false } = {}) {
  const format = part => paperHeading(part, { findLabel, pdfText })
  const token = /\$[^$]+\$|\\\([\s\S]*?\\\)|\\([a-zA-Z@]+\*?|[^\r\n])|[{}~]/g
  let title = '', end = 0
  for (const match of text.matchAll(token)) {
    const [raw, name] = match
    const start = match.index
    if (start < end) continue
    title += text.slice(end, start)
    end = start + raw.length
    if (!name) {
      if (raw.startsWith('$')) title += raw
      else if (raw.startsWith('\\(')) title += '$' + raw.slice(2, -2) + '$'
      else if (raw === '~') title += ' '
      continue
    }
    const command = name.replace(/\*$/, '')
    const arg = readTexArgument(text, end, '{', '}')
    if (arg && (command === 'texorpdfstring' || command === 'textcolor')) {
      const second = readTexArgument(text, arg.end, '{', '}')
      if (second) {
        title += format(command === 'textcolor' || pdfText ? second.text : arg.text)
        end = second.end
        continue
      }
    }
    if (arg && (textCommands.has(command) || referenceCommands.has(command) || command === 'label')) {
      if (textCommands.has(command)) title += format(arg.text)
      else if (referenceCommands.has(command)) title += headingReference(command, arg.text.trim(), findLabel)
      end = arg.end
    } else if (/^cite(?:alt|alp|p|t|author|year(?:par)?)?$/.test(command)) {
      let at = end
      const locator = []
      for (let i = 0; i < 2; i++) {
        const option = readTexArgument(text, at, '[', ']')
        if (!option) break
        locator.push(format(option.text))
        at = option.end
      }
      const key = readTexArgument(text, at, '{', '}')
      if (key) {
        title += '[' + [format(key.text), ...locator].filter(Boolean).join(', ') + ']'
        end = key.end
      } else title += raw
    } else if (Object.hasOwn(letters, command)) {
      title += letters[command]
      // TeX writes a delimiter space after a control word in the aux file.
      if (arg?.text === '') end = arg.end
      else end += /^\s*/.exec(text.slice(end))[0].length
    } else if (Object.hasOwn(accents, command)) {
      const letter = arg?.text ?? text[end]
      if (letter && /^\p{L}$/u.test(letter)) {
        title += (letter + accents[command]).normalize('NFC')
        end = arg?.end ?? end + 1
      } else title += raw
    } else if (/^[%&#_$]$/.test(command)) {
      title += command === '$' ? raw : command
    } else if (command !== 'protect' && command !== 'relax') {
      title += raw
    }
  }
  return (title + text.slice(end)).replace(/\s+/gu, ' ').trim()
}
