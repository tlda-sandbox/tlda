import type { ReactElement } from 'react'
import { matchesProjectSearchText, type ProjectSearchQuery } from '../projectSearch'
import {
  arxivHref, sequence, type ExternalPaper, type NotebookIndexData, type NotebookPaper,
  type NotebookReading, type ReadingTags,
} from './notebookData'

type Entry = NotebookPaper | ExternalPaper
type Index = NotebookIndexData & { reading: NotebookReading }
type View = { suite: string; tag: string }

export function readingView(query: string): View {
  const params = new URLSearchParams(query)
  const suite = params.get('suite') ?? ''
  const tag = suite ? '' : params.get('tag') ?? ''
  return { suite, tag }
}

function tagsFor(reading: NotebookReading, entry: Entry) {
  return 'path' in entry ? reading.byPath[entry.path] : entry
}

// Preserve the draft chronology until a filter brings in published work.
// Filtering a sequence never renumbers its surviving steps (including zero).
export function labelEntries(data: NotebookIndexData, active: Set<string>, search: ProjectSearchQuery) {
  const reading = data.labelTags
  const suite = reading && Object.keys(reading.suites).find(id => active.has(reading.suites[id].label))
  const entries: Entry[] = suite ? sequence(data, suite, reading).map(step => step.entry)
    : reading && active.size ? [...data.papers, ...reading.published] : data.papers
  return entries.flatMap(entry => {
    const steps = new Map<string, number>()
    if (reading) {
      for (const { suite, position } of tagsFor(reading, entry)?.steps ?? []) {
        steps.set(reading.suites[suite].label, position)
      }
    }
    const draft = 'path' in entry
    const labels = draft ? entry.labels : [...steps.keys(), ...entry.themes.map(id => reading!.themes[id])]
    for (const name of active) if (!labels.includes(name)) return []
    const key = draft ? entry.path : entry.id
    const extra = draft ? [entry.coauthors, entry.series] : [entry.authors, entry.venue, entry.year]
    if (search.clauses.length && !search.clauses.some(({ text }) =>
      matchesProjectSearchText(key, entry.title, text, [...extra, entry.arxiv, ...labels].filter(Boolean).join(' ')))) return []
    return [{ entry, labels, steps }]
  })
}

export function readingList(data: Index, { suite, tag }: View, search: ProjectSearchQuery) {
  const { reading } = data
  const entries: Entry[] = suite ? sequence(data, suite).map(step => step.entry)
    : tag ? [...data.papers, ...reading.published] : data.papers
  return entries.filter(entry => {
    const tags = tagsFor(reading, entry)
    if (tag && !tags?.themes.includes(tag) && !tags?.steps.some(step => step.suite === tag)) return false
    if (!search.clauses.length) return true
    const terms = [
      ...(tags?.themes.flatMap(key => [key, reading.themes[key]]) ?? []),
      ...(tags?.steps.map(step => reading.suites[step.suite].label) ?? []),
      ...('path' in entry ? [entry.coauthors, entry.series, ...entry.labels, tags?.earlier] : [entry.authors, entry.venue, entry.arxiv]),
    ].join(' ')
    return search.clauses.some(c => matchesProjectSearchText('path' in entry ? entry.path : entry.id, entry.title, c.text, terms))
  })
}

export function ReadingFilters({ reading, view }: { reading: NotebookReading; view: View }) {
  const { suite, tag } = view
  const theme = Object.hasOwn(reading.themes, tag) ? reading.themes[tag] : tag
  const selected = Object.hasOwn(reading.suites, suite) ? reading.suites[suite] : undefined
  return <nav className="notebook-filter" aria-label="Browse the notebook">
    <div className="notebook-labels">
      <a href="?" aria-current={!suite && !tag ? 'page' : undefined}>Active Notebook</a>
      {Object.entries(reading.suites).map(([id, item]) =>
        <a key={id} href={`?suite=${encodeURIComponent(id)}`} aria-current={suite === id ? 'page' : undefined}>{item.label}</a>)}
    </div>
    {tag && <div className="notebook-row-labels">
      <a href="?" className="notebook-label is-active" aria-label={`Clear theme ${theme}`}>{theme} ×</a>
    </div>}
    {selected && <div className="notebook-suite"><h2>{selected.label}</h2>{selected.description}</div>}
  </nav>
}

function Pills({ reading, tags, suite }: { reading: NotebookReading; tags: ReadingTags; suite: string }) {
  const from = tags.steps.find(s => s.suite !== suite)
  const hinge = tags.steps.some(s => s.suite === suite && s.position === 0)
  return <div className="notebook-row-labels">
    {hinge && from && <span className="notebook-hinge">0 · Hinge from {reading.suites[from.suite].label} #{from.position}</span>}
    {tags.steps.map(step =>
      <a key={step.suite} className={`notebook-label notebook-step${step.position === 0 ? ' is-prequel' : ''}`}
        href={`?suite=${encodeURIComponent(step.suite)}`}>
        {reading.suites[step.suite].label} · {step.position}{step.position === 0 && ' (Prequel)'}
      </a>)}
    {tags.themes.map(id => <a key={id} className="notebook-label" href={`?tag=${encodeURIComponent(id)}`}>{reading.themes[id]}</a>)}
  </div>
}

function Published({ paper }: { paper: ExternalPaper }) {
  return <a className="notebook-published" href={arxivHref(paper.arxiv)} target="_blank" rel="noopener">
    <span>{paper.title} <span className="notebook-arxiv">arXiv:{paper.arxiv} ↗</span></span>
    <small>{paper.authors}</small>
    <small className="notebook-venue">{paper.venue} · {paper.year}</small>
  </a>
}

export function readingCards(data: Index, view: View, search: ProjectSearchQuery,
  render: (paper: NotebookPaper, pdfLabel?: string) => ReactElement) {
  const { reading } = data
  const papers = new Map(data.papers.map(p => [p.path, p]))
  const cards = new Map<string, ReactElement>()
  for (const entry of readingList(data, view, search)) {
    const tags = tagsFor(reading, entry)
    const pair = tags?.pair
    // The first match sets the pair's place in the list. Keep both titles,
    // histories and PDFs together even when search matched only one of them.
    const key = 'path' in entry ? pair?.short ?? entry.path : `external:${entry.id}`
    if (cards.has(key)) continue
    cards.set(key, <article className="notebook-card" key={key}>
      {tags && <Pills reading={reading} tags={tags} suite={view.suite} />}
      {'id' in entry ? <Published paper={entry} /> : pair
        ? [pair.short, pair.long].map((path, index) => {
            const paper = papers.get(path)
            return paper && render(paper, index ? 'Full PDF' : 'Short PDF')
          })
        : render(entry)}
    </article>)
  }
  return cards
}
