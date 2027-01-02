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
  coauthors?: string
  arxiv?: string
  series?: string
  labels: string[]
  /** The last edit as of the newest published version (ms). */
  lastEdit: number
  /** Oldest first. */
  editions: NotebookEdition[]
  edits: { totalPages: number; commits: Array<{ timestamp: number; changedPages: number[] }> } | null
}

export type Step = { suite: string; position: number }
export type ReadingTags = {
  steps: Step[]
  themes: string[]
  earlier?: string
  pair?: { short: string; long: string }
}
export type ExternalPaper = ReadingTags & {
  id: string
  title: string
  authors: string
  venue?: string
  year?: number
  arxiv: string
}
export type NotebookReading = {
  suites: Record<string, { label: string; description?: string }>
  themes: Record<string, string>
  published: ExternalPaper[]
  byPath: Record<string, ReadingTags>
}

export interface NotebookInboxEntry {
  title: string
  author: string
  href: string
}

export interface NotebookIndexData {
  version: 1
  author: string
  title: string
  intro?: string
  bylineLink?: { label: string; href: string; icon?: string }
  labels: NotebookLabel[]
  papers: NotebookPaper[]
  inbox?: NotebookInboxEntry[]
  labelTags?: NotebookReading
  reading?: NotebookReading
  grouping?: {
    by: 'series' | 'group'
    sections: { name: string; paths: string[] }[]
  }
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

export const arxivHref = (id: string) => `https://arxiv.org/abs/${id}`

// Both the index rail and the reader navigate exactly these available steps.
// Position zero is a real entry, and a paper can appear in several sequences.
export function sequence(data: NotebookIndexData, suite: string, reading = data.reading) {
  if (!reading) return []
  const entries: (NotebookPaper | ExternalPaper)[] = [...data.papers, ...reading.published]
  return entries.flatMap(entry => {
    const tags = 'path' in entry ? reading.byPath[entry.path] : entry
    const step = tags?.steps.find(s => s.suite === suite)
    return step ? [{ entry, position: step.position }] : []
  }).sort((a, b) => a.position - b.position)
}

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
