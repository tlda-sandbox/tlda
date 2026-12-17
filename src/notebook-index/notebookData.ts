// The notebook index's data, as `bin/notebook-index.mjs data` writes it to
// `notebook-index.json` beside the page. Paths in it are relative to the site
// root, where both the index and the compare page are served.

export interface NotebookLabel {
  name: string
  description?: string
}

export interface NotebookEdition {
  revision: string
  /** When the pushed branch first carried this version (ISO). */
  publishedAt: string
  /** The reader for this version, or null when the version was not kept. */
  href: string | null
  pdf: string | null
  pages?: number
  /** The last edit this version holds (ms). Absent when it was not kept. */
  lastEdit?: number
}

export interface NotebookPaper {
  path: string
  title: string
  series?: string
  labels: string[]
  /** The last edit as of the newest published version (ms). */
  lastEdit: number
  /** Oldest first. */
  editions: NotebookEdition[]
  edits: { totalPages: number; commits: Array<{ timestamp: number; changedPages: number[] }> } | null
}

export interface NotebookIndexData {
  version: 1
  author: string
  title: string
  labels: NotebookLabel[]
  papers: NotebookPaper[]
}

export async function loadNotebookIndex(base = document.baseURI): Promise<NotebookIndexData> {
  const url = new URL('notebook-index.json', base)
  const response = await fetch(url, { cache: 'no-cache' })
  if (!response.ok) throw new Error(`${url.pathname} answered HTTP ${response.status}`)
  const data = await response.json()
  if (data?.version !== 1 || !Array.isArray(data.papers)) throw new Error(`${url.pathname} is not notebook index data (version ${JSON.stringify(data?.version)})`)
  return data
}

export const keptEditions = (paper: NotebookPaper) => paper.editions.filter(edition => edition.href)

/** The short form a compare link names an edition by. */
export const editionId = (edition: NotebookEdition) => edition.revision.slice(0, 12)

export function compareHref(paper: NotebookPaper, a: NotebookEdition, b: NotebookEdition) {
  const [older, newer] = Date.parse(a.publishedAt) <= Date.parse(b.publishedAt) ? [a, b] : [b, a]
  const params = new URLSearchParams({ paper: paper.path, a: editionId(older), b: editionId(newer) })
  return `compare.html?${params}`
}

/** "Dec 16", or with the time when the paper has two versions that day. */
export function editionLabel(paper: NotebookPaper, edition: NotebookEdition) {
  const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
  const sameDay = paper.editions.filter(other => day(other.publishedAt) === day(edition.publishedAt)).length > 1
  const date = new Date(edition.publishedAt)
  return sameDay
    ? date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) })
}
