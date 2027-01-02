export function classroomImageAttributes(suffix) {
  const attributes = /^\{((?:[^{}\n"']|"(?:\\.|[^"\n])*"|'(?:\\.|[^'\n])*')*)\}/.exec(suffix)
  if (!attributes) return null
  const body = attributes[1]
  const fields = /\s*(?:([\w-]+)\s*=\s*("(?:\\.|[^"\n])*"|'(?:\\.|[^'\n])*'|[^\s{}"']+)|[.#][\w-]+)/gy
  let width
  let length = 0
  for (let field; (field = fields.exec(body));) {
    length = fields.lastIndex
    if (field[1] !== 'width') continue
    if (width) return null
    width = { from: length - field[2].length + 1, to: length + 1, value: field[2].replace(/^["']|["']$/g, '') }
  }
  if (body.slice(length).trim() || !length) return null
  return { text: attributes[0], width }
}

export function classroomImageCssWidth(value) {
  const size = /^(\d+(?:\.\d+)?)(%|px|in|cm|mm|pt|em)?$/.exec(value || '')
  if (!size || Number(size[1]) <= 0) return ''
  return size[1] + (size[2] || 'px')
}
