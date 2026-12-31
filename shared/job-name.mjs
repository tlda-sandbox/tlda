// Agent names made from words: a task description (`jobName`) or a claude.ai
// session title (`nameFromTitle`). Both give a name every filter can address:
// no whitespace and none of & | ! ( ).
const FILLER = new Set(['a', 'an', 'and', 'the', 'to', 'of', 'in', 'on', 'for', 'with', 'from', 'at', 'by', 'or', 'is', 'are', 'it', 'its',
  'this', 'that', 'these', 'those', 'so', 'when', 'please', 'can', 'could', 'you', 'we', 'i', 'my', 'our', 'your', 'me', 'us',
  'fix', 'build', 'make', 'add', 'write', 'create', 'implement', 'update', 'change', 'check', 'find', 'look', 'help', 'let', 'get', 'do'])
const MAX_LENGTH = 40

const wordsOf = text => String(text ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[a-z0-9]+/g) || []

function join(words) {
  let name = ''
  for (const word of words) {
    const next = name ? `${name}-${word}` : word.slice(0, MAX_LENGTH)
    if (next.length > MAX_LENGTH) break
    name = next
  }
  return name || null
}

export function jobName(description) {
  const words = wordsOf(description)
  const telling = words.filter(word => !FILLER.has(word))
  return join((telling.length ? telling : words).slice(0, 3))
}

export function nameFromTitle(title) {
  const text = String(title ?? '').trim()
  if (text.length <= MAX_LENGTH && /^[a-z0-9][a-z0-9:._-]*$/.test(text)) return text
  return join(wordsOf(text).slice(0, 5))
}
