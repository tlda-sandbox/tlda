import { useEffect, useState } from 'react'
import { editionId, editionLabel, keptEditions, loadNotebookIndex, type NotebookEdition, type NotebookPaper } from './notebookData'

// Two pushed versions of one paper, side by side, each in its own reader.
// The page reads which paper and versions from its query, and opens only
// versions the notebook's own index lists as kept: never an address taken
// from the query itself.

type Pair = { paper: NotebookPaper; older: NotebookEdition; newer: NotebookEdition }

function choose(papers: NotebookPaper[], params: URLSearchParams): Pair {
  const path = params.get('paper') || ''
  const paper = papers.find(candidate => candidate.path === path)
  if (!paper) throw new Error(`The notebook has no paper "${path}". It has ${papers.map(candidate => `"${candidate.path}"`).join(', ')}.`)
  const kept = keptEditions(paper)
  const pick = (key: 'a' | 'b') => {
    const id = params.get(key) || ''
    const edition = kept.find(candidate => editionId(candidate) === id)
    if (!edition) throw new Error(`"${paper.title}" has no kept version ${JSON.stringify(id)}. Its kept versions are ${kept.map(candidate => `${editionId(candidate)} (${editionLabel(paper, candidate)})`).join(', ') || 'none'}.`)
    return edition
  }
  const a = pick('a'), b = pick('b')
  if (a === b) throw new Error('Choose two different versions to compare.')
  const [older, newer] = Date.parse(a.publishedAt) <= Date.parse(b.publishedAt) ? [a, b] : [b, a]
  return { paper, older, newer }
}

export function NotebookCompare() {
  const [pair, setPair] = useState<Pair | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    loadNotebookIndex().then(data => {
      const chosen = choose(data.papers, new URLSearchParams(window.location.search))
      setPair(chosen)
      document.title = `${chosen.paper.title} · ${editionLabel(chosen.paper, chosen.older)} and ${editionLabel(chosen.paper, chosen.newer)}`
    }).catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [])

  return (
    <div className="notebook-compare">
      <header className="notebook-compare-header">
        <a href="./">← Notebook</a>
        <span className="notebook-compare-title">{pair?.paper.title ?? ' '}</span>
      </header>
      {error && <div className="project-index-loading project-index-loading-error" role="alert">{error}</div>}
      {pair && (
        <div className="notebook-compare-panes">
          {[pair.older, pair.newer].map(edition => (
            <section key={edition.revision} className="notebook-compare-pane">
              <div className="notebook-compare-pane-header">
                <span>Pushed {editionLabel(pair.paper, edition)}</span>
                <a href={edition.href!} target="_top">Read on its own</a>
              </div>
              <iframe title={`${pair.paper.title}, pushed ${editionLabel(pair.paper, edition)}`} src={edition.href!} />
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
