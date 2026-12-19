import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defaultTexTarget } from '../../shared/document-roots.mjs'
import { paperLeanFile } from './paper-lean.mjs'

// One row per labelled result, including the ones which have no Lean block.
// The same result can appear repeatedly in the reader's traversal.
export function indexResults(rows, files) {
  const byKey = new Map(rows.filter(row => !row.repeat).map(row => [row.key, row]))
  const lines = new Map()
  function statement(row) {
    const { file, line, endLine } = row
    if (!files.has(file) || !files.get(file) || !(line > 0 && endLine >= line)) return ''
    if (!lines.has(file)) lines.set(file, files.get(file).toString('utf8').split(/\r?\n/))
    const text = lines.get(file)
    return endLine <= text.length ? text.slice(line - 1, endLine).join('\n').trim() : ''
  }
  return [...byKey.values()].filter(row => row.kind === 'claim').map(row => {
    const blocks = row.lean.blocks.filter(b => b.kind === 'theorem')
    const problems = new Set()
    if (!blocks.length) problems.add('No linked theorem')
    const formal = blocks.map(block => {
      const check = block.check
      if (check?.status !== 'checked' || !check.statement) problems.add(check?.status || 'No check')
      if (block.print?.status !== 'matched') problems.add(block.print?.reason || 'No matching quotation in the paper')
      if (check?.assumes?.length) problems.add('Additional axioms: ' + check.assumes.join(', '))
      if (block.differs?.[row.key]) problems.add(block.differs[row.key])
      return check?.statement || block.declaration?.text || ''
    }).join('\n\n')
    // Include the named premises and definitions an author reviewed with
    // this result. A change in a cited premise matters even if its label stays.
    const seen = new Set()
    const passages = []
    function include(item) {
      if (!item || seen.has(item.key)) return
      seen.add(item.key)
      const text = statement(item)
      if (!text) problems.add('Statement unavailable')
      else passages.push(text)
      for (const key of item.cites || []) {
        const ref = byKey.get(key)
        if (ref?.kind === 'assumption' || ref?.kind === 'definition') include(ref)
      }
    }
    include(row)
    return {
      key: row.key, name: [row.envName || 'Result', row.number || row.label].join(' '),
      paper: passages.join('\n\n'), formal,
      checked: !problems.size, status: [...problems].join(' · ') || 'Checked',
    }
  })
}

export async function readIndexResults(name, project, outDir, lifecycle) {
  const target = defaultTexTarget(project)
  if (!target) return { results: [] }
  let record
  try {
    record = JSON.parse(await readFile(join(outDir, paperLeanFile(target.mainFile)), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return { results: [] }
    throw error
  }
  const git = await lifecycle.gitRepository()
  const current = await git.head(name)
  if (!current || record.project !== name || record.revision !== current) {
    return { results: [], error: 'Lean record is for a different revision' }
  }
  const paths = [...new Set(record.rows.map(row => row.file).filter(Boolean))]
  const files = await lifecycle.readRevisionFiles(current, paths)
  if (await git.head(name) !== current) return { results: [], error: 'Paper changed during the check' }
  return { revision: current, results: indexResults(record.rows, files) }
}
