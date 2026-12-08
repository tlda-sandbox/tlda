import { parse, stringify } from 'yaml'

const format = 'tlda-tex-outline-v1'

const relative = file => typeof file === 'string' && !file.includes('\\') && !file.split('/').some(p => !p || p === '..' || p === '.')

// Which parser reads `file`. TeX outlines are editable; Markdown and Quarto
// outlines are a way to read the file.
export function outlineSourceFormat(file) {
  const format = !relative(file) ? null : /\.tex$/i.test(file) ? 'tex' : /\.(?:md|qmd)$/i.test(file) ? 'markdown' : null
  if (!format) throw new Error('Expected a project-relative .tex, .md or .qmd file')
  return format
}

export function validateTexPath(file) {
  if (relative(file) && /\.(?:md|qmd)$/i.test(file)) throw new Error('The outline of ' + file + ' is read-only: Markdown and Quarto outlines cannot be previewed or committed, so edit ' + file + ' itself')
  if (!relative(file) || !/\.tex$/i.test(file)) throw new Error('Expected a project-relative TeX file')
}

export function formatTexOutlineFile(metadata, markdown) {
  return '---\n' + stringify({ format, ...metadata }) + '---\n' + markdown
}

export function readTexOutlineFile(text) {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  if (!header) throw new Error('Missing TeX outline frontmatter')
  const meta = parse(header[1])
  if (meta?.format !== format) throw new Error('Expected outline format ' + format)
  if (typeof meta.project !== 'string' || !meta.project) throw new Error('Missing outline project')
  validateTexPath(meta.file)
  if (typeof meta.expectedRevision !== 'string' || !/^[a-f0-9]{40}$/i.test(meta.expectedRevision)) throw new Error('Expected the 40-character source revision from outline open')
  if (meta.section !== null && typeof meta.section !== 'string') throw new Error('Expected a section selector or null')
  if (!Number.isInteger(meta.depth) || meta.depth < 1 || meta.depth > 5) throw new Error('Expected depth 1 through 5')
  if (!['none', 'moves'].includes(meta.lock)) throw new Error('Expected lock moves or none')
  return { meta, markdown: text.slice(header[0].length) }
}
