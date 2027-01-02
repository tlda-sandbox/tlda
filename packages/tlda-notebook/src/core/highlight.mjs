// A small tokenizer shared by a chunk at rest and the same chunk being edited,
// so opening one changes nothing about how its code looks.

const words = text => new Set(text.split(' '))
const KEYWORDS = {
  r: words('if else for while repeat function return break next in library require TRUE FALSE NULL NA NaN Inf NA_real_ NA_integer_ NA_character_'),
  julia: words('begin end if else elseif for while function return break continue in struct mutable using import export module const let do try catch finally macro quote true false nothing missing'),
  python: words('and as assert async await break class continue def del elif else except finally for from global if import in is lambda None nonlocal not or pass raise return True False try while with yield'),
}
const ATOMS = words('TRUE FALSE NULL NA NaN Inf NA_real_ NA_integer_ NA_character_ true false nothing missing None True False')

const TOKEN = /(#[^\n]*)|("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\\n])*'?)|(`[^`\n]*`)|((?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[Li]?\b)|([A-Za-z.\u0080-\uffff][\w.\u0080-\uffff]*!?)|(<<?-|->>?|\|>|%[^%\s]*%|[=<>!~+\-*/^|&$@:?]+)/g

export const CODE_NOTE = /^#\s*<(\d+)>\s*$/

export function highlightRanges(code, language = 'r') {
  const keywords = KEYWORDS[language === 'webr' ? 'r' : language] || KEYWORDS.r
  const ranges = []
  for (const match of String(code).matchAll(TOKEN)) {
    const from = match.index
    const to = from + match[0].length
    let style = null
    if (match[1]) style = CODE_NOTE.test(match[1]) ? 'note' : 'comment'
    else if (match[2]) style = 'string'
    else if (match[4]) style = 'number'
    else if (match[5]) {
      if (ATOMS.has(match[5])) style = 'number'
      else if (keywords.has(match[5])) style = 'keyword'
      else if (/^\s*\(/.test(code.slice(to, to + 8))) style = 'call'
    } else if (match[6]) style = 'operator'
    if (style) ranges.push({ from, to, style })
  }
  return ranges
}

const escape = text => text.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])

/** Numbered, highlighted lines. A trailing `#<1>` becomes a marker at the right edge. */
export function highlightHtml(code, language = 'r') {
  const text = String(code)
  const ranges = highlightRanges(text, language)
  let offset = 0
  let next = 0
  return text.split('\n').map((line, index) => {
    const end = offset + line.length
    let html = ''
    let note = null
    let cursor = offset
    while (next < ranges.length && ranges[next].to <= offset) next++
    for (let i = next; i < ranges.length && ranges[i].from < end; i++) {
      const from = Math.max(ranges[i].from, offset)
      const to = Math.min(ranges[i].to, end)
      html += escape(text.slice(cursor, from))
      if (ranges[i].style === 'note') note = CODE_NOTE.exec(text.slice(from, to))?.[1]
      else html += `<span class="nb-tok-${ranges[i].style}">${escape(text.slice(from, to))}</span>`
      cursor = to
    }
    html += escape(text.slice(cursor, end))
    offset = end + 1
    const marker = note ? `<span class="nb-note" aria-hidden="true">${note}</span>` : ''
    return `<span class="nb-line"${note ? ` data-code-note="${note}"` : ''}><span class="nb-line-number" aria-hidden="true">${index + 1}</span><span class="nb-line-code">${html || '\u200b'}</span>${marker}</span>`
  }).join('')
}
