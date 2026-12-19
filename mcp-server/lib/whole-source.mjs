import { createHash } from 'node:crypto'
import { posix as path } from 'node:path'
import { maskTexComments } from '../../shared/symbolic-reading.mjs'

const maxBytes = 4 * 1024 * 1024

// A source-order reading copy, not a TeX interpreter. Preserve original text
// (including comments), replacing only literal inclusion commands.
export async function readWholeSource(args, file, serverFetch, readableFiles) {
  const { project, sourceRevision, whole } = args
  if (!['file', 'paper'].includes(whole) || !args.file || !/^[a-f0-9]{40}$/i.test(sourceRevision || '')
      || ['version', 'ref', 'before', 'lines', 'startLine', 'endLine', 'include', 'target'].some(k => args[k] !== undefined)) {
    throw new Error('Whole reads require whole=file or whole=paper, file and a full 40-digit sourceRevision without a window or label')
  }
  if (whole === 'paper' && !/\.tex$/i.test(file)) throw new Error('A paper reading copy requires a TeX root')
  const base = '/api/projects/' + encodeURIComponent(project)
  const allowed = new Set(readableFiles ?? (await serverFetch(base + '/source-files')).files)
  const sources = new Map()
  const parts = []
  let bytes = 0
  let visits = 0
  function append(text) {
    bytes += Buffer.byteLength(text)
    if (bytes > maxBytes) throw new Error('Reading copy exceeds 4 MiB. No partial text returned.')
    parts.push(text)
  }
  async function visit(name, parents) {
    if (++visits > 1024) throw new Error('Reading copy exceeds 1024 file inclusions')
    if (parents.includes(name) || parents.length >= 32) throw new Error('Circular or overly deep TeX input at ' + name)
    if (!allowed.has(name)) throw new Error('Outside the readable project source files: ' + name)
    if (!sources.has(name)) {
      const response = await serverFetch(base + '/source/' + encodeURIComponent(name) + '?revision=' + sourceRevision, { raw: true })
      if (!response.ok) throw new Error('HTTP ' + response.status + ' reading ' + name)
      const revision = response.headers.get('X-TLDA-Source-Revision')
      if (revision?.toLowerCase() !== sourceRevision.toLowerCase()) {
        throw new Error(name + ' returned revision ' + (revision || '(missing)'))
      }
      const data = await response.arrayBuffer()
      if (data.byteLength > maxBytes) throw new Error(name + ' exceeds 4 MiB')
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
      if (text.includes('\0')) throw new Error(name + ' contains binary data')
      sources.set(name, text)
    }
    const text = sources.get(name)
    if (whole === 'file') return append(text)
    let start = 0
    const masked = maskTexComments(text)
    for (const hit of masked.matchAll(/\\(input|include|subfile|subfileinclude|inputscratch|(?:sub)?(?:import|inputfrom|includefrom))(?![a-zA-Z])/g)) {
      if (hit.index < start) continue
      const tail = masked.slice(hit.index + hit[0].length)
      const arg = /^\s*\{([^{}]+)\}/.exec(tail) || (hit[1] === 'input' && /^\s+([^\s{}\\%]+)/.exec(tail))
      const ref = arg && arg[1].trim()
      if (!ref || /[\\#$\0]/.test(ref) || path.isAbsolute(ref) || !['input', 'include', 'subfile', 'subfileinclude'].includes(hit[1])) {
        throw new Error('Unsupported ' + hit[0] + ' in ' + name + ' at line ' + text.slice(0, hit.index).split('\n').length)
      }
      const child = path.join(path.dirname(file), ref)
      if (child.startsWith('../') || child === '..') throw new Error('Input leaves the project in ' + name)
      append(text.slice(start, hit.index))
      const implicit = !path.extname(child) && (allowed.has(child + '.tex') || !allowed.has(child))
      await visit(implicit ? child + '.tex' : child, [...parents, name])
      start = hit.index + hit[0].length + arg[0].length
    }
    append(text.slice(start))
  }
  await visit(file, [])
  const content = parts.join('')
  const sha256 = createHash('sha256').update(content).digest('hex')
  const files = [...sources.keys()]
  const totalLines = content.split('\n').length
  return {
    content: [{ type: 'text', text: project + '/' + file + ' at ' + sourceRevision + ' (' + files.length + ' files, ' + bytes + ' bytes, SHA-256 ' + sha256 + ')\n' + content + '\nEnd of source ' + sha256 }],
    structuredContent: { project, file, whole, sourceRevision, files, bytes, sha256, totalLines, hasMore: false, content },
  }
}
