export const CLASSROOM_TABLE_LIMIT = 96_000

const escaped = /[&<>|\\`*_~\[\]$!]/g

function cell(value) {
  return String(value ?? 'NA').replace(/\s+/g, ' ').trim()
    .replace(escaped, character => `&#${character.charCodeAt(0)};`)
}

export function classroomTableMarkdown({ headings, rows, numeric, dimensions }) {
  if (!headings.length) return ''
  const line = cells => `| ${cells.join(' | ')} |`
  const table = [
    line(headings.map(cell)),
    line(numeric.map(right => right ? '---:' : ':---')),
    ...rows.map(row => line(row.map(cell))),
  ].join('\n')
  const [totalRows, totalColumns] = dimensions
  if (totalRows === rows.length && totalColumns === headings.length) return table
  return `${table}\n\nShowing ${rows.length} of ${totalRows} rows and ${headings.length} of ${totalColumns} columns.`
}
