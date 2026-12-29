import { parse, stringify } from 'yaml'

const format = 'tlda-tex-outline-v1'

const relative = file => typeof file === 'string' && !/[\\\0\r\n]/.test(file) && !/^[a-z]:\//i.test(file) && !file.split('/').some(p => !p || p === '..' || p === '.')

export function isScratchOutline(file) {
  return relative(file) && file.startsWith('scratch/') && /\.(?:tex|md|markdown|qmd)$/i.test(file)
}

// The extension selects the parser even when the outline is read-only.
export function outlineSourceFormat(file) {
  if (relative(file)) {
    if (/\.tex$/i.test(file)) return 'tex'
    if (/\.(?:md|qmd)$/i.test(file) || isScratchOutline(file)) return 'markdown'
  }
  throw new Error('Expected a project-relative .tex, .md or .qmd file')
}

// Markdown files (.md/.markdown) are commonly outlines themselves, so opening
// them at depth 4 shows every heading and nested bullet without clause-splitting.
// Whole TeX and Quarto prose files default to 3 (headings + paragraph leads) and
// 4 when scoped to a section.
/** @param {string} file @param {string | null} [section] */
export function defaultOutlineDepth(file, section = null) {
  if (section) return 4
  return typeof file === 'string' && /\.(?:md|markdown)$/i.test(file) ? 4 : 3
}

export function validateTexPath(file) {
  if (isScratchOutline(file)) throw new Error('The outline of ' + file + ' is read-only. Scratch drafts cannot be previewed or committed.')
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
  if (meta.readOnly === true) throw new Error('The outline of ' + meta.file + ' is read-only.')
  if (typeof meta.expectedRevision !== 'string' || !/^[a-f0-9]{40}$/i.test(meta.expectedRevision)) throw new Error('Expected the 40-character source revision from outline open')
  if (meta.section !== null && typeof meta.section !== 'string') throw new Error('Expected a section selector or null')
  if (!Number.isInteger(meta.depth) || meta.depth < 1 || meta.depth > 5) throw new Error('Expected depth 1 through 5')
  if (!['none', 'moves'].includes(meta.lock)) throw new Error('Expected lock moves or none')
  return { meta, markdown: text.slice(header[0].length) }
}
