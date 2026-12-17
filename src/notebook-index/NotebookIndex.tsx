import { useEffect, useMemo, useState } from 'react'
import { SpaceTimeDots, logAgeDateTicks, timeAxisProgress, type ChangelogCommit, type TimeRange } from '../overlays/SpaceTimeDots'
import { matchesProjectSearchText, parseProjectSearchQuery } from '../projectSearch'
import { timeShort } from '../../shared/time-short.mjs'
import {
  compareHref, editionLabel, keptEditions, loadNotebookIndex,
  type NotebookEdition, type NotebookIndexData, type NotebookLabel, type NotebookPaper,
} from './notebookData'

// The tlda project index without chat or agents: one searchable list, newest
// paper edit first, each row's edits as dots on the shared time axis. Labels
// filter the list. Each pushed version is a dated mark on its row's strip:
// open it, or compare it with another pushed version of the same paper.

type OpenMark = { path: string; revision: string }
const editLabel = (page: number, time: string) => `Open the published version containing the page ${page} edit from ${time}`

export function NotebookIndex() {
  const [data, setData] = useState<NotebookIndexData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [activeLabels, setActiveLabels] = useState<Set<string>>(() => new Set())
  const [keyOpen, setKeyOpen] = useState(false)
  const [openMark, setOpenMark] = useState<OpenMark | null>(null)
  const [now] = useState(() => Date.now())

  useEffect(() => {
    loadNotebookIndex().then(loaded => {
      setData(loaded)
      document.title = `${loaded.title} · ${loaded.author}`
    }).catch(e => setError(e instanceof Error ? e.message : String(e)))
  }, [])

  useEffect(() => {
    if (!openMark && !keyOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if ((event.target as Element | null)?.closest('.notebook-popover, .notebook-mark, .notebook-key-button')) return
      setOpenMark(null)
      setKeyOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setOpenMark(null); setKeyOpen(false) }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [openMark, keyOpen])

  const parsedSearch = useMemo(() => parseProjectSearchQuery(search), [search])
  const labelsByName = useMemo(() => new Map((data?.labels || []).map(label => [label.name, label])), [data])

  const timeRange: TimeRange | null = useMemo(() => {
    if (!data) return null
    const times = data.papers.flatMap(paper => [
      ...(paper.edits?.commits.map(commit => commit.timestamp) || []),
      ...paper.editions.map(edition => Date.parse(edition.publishedAt)),
    ])
    return times.length ? { oldest: Math.min(...times), newest: Math.max(now, ...times) } : null
  }, [data, now])

  const rows = (data?.papers || []).filter(paper =>
    [...activeLabels].every(label => paper.labels.includes(label))
    && (parsedSearch.clauses.length === 0 || parsedSearch.clauses.some(clause =>
      matchesProjectSearchText(paper.path, paper.title, clause.text, [paper.series, ...paper.labels].filter(Boolean).join(' ')))))

  const toggleLabel = (name: string) => setActiveLabels(previous => {
    const next = new Set(previous)
    if (next.has(name)) next.delete(name)
    else next.add(name)
    return next
  })

  const described = (data?.labels || []).filter(label => label.description)

  return (
    <div className="notebook-index">
      <header className="notebook-index-header">
        <h1>{data?.title ?? ' '}</h1>
        <span>{data?.author ?? ' '}</span>
      </header>

      <div className="project-index-search-row notebook-index-search-row">
        <input
          className="picker-search"
          type="text"
          placeholder="Search papers..."
          aria-label="Search papers"
          value={search}
          onChange={event => setSearch(event.target.value)}
        />
        {data && data.labels.length > 0 && (
          <div className="notebook-label-key" role="group" aria-label="Labels">
            <div className="notebook-labels">
              {data.labels.map(label => (
                <LabelChip key={label.name} label={label} active={activeLabels.has(label.name)} onToggle={toggleLabel} />
              ))}
            </div>
            {described.length > 0 && (
              <div className="notebook-key-anchor">
                <button
                  type="button"
                  className="notebook-key-button"
                  aria-expanded={keyOpen}
                  aria-label="What the labels mean"
                  onClick={() => setKeyOpen(open => !open)}
                >?</button>
                {keyOpen && (
                  <dl className="notebook-popover notebook-key">
                    {described.map(label => (
                      <div key={label.name}>
                        <dt>{label.name}</dt>
                        <dd>{label.description}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <main>
        <div className="project-index">
          <div className="project-index-axis" aria-hidden="true">
            <span className="project-index-axis-label">Paper</span>
            <div className="project-index-axis-ticks">
              {timeRange && logAgeDateTicks(timeRange).map(tick => (
                <span key={tick.timestamp} style={{ left: tick.left }}>{tick.label}</span>
              ))}
            </div>
          </div>
          <div className="project-index-rows">
            {error && <div className="project-index-loading project-index-loading-error" role="alert">The notebook index could not load: {error}</div>}
            {!data && !error && <div className="project-index-loading">Loading…</div>}
            {data && rows.length === 0 && <div className="project-index-loading">No papers match.</div>}
            {data && rows.map(paper => (
              <PaperRow
                key={paper.path}
                paper={paper}
                labelsByName={labelsByName}
                activeLabels={activeLabels}
                onToggleLabel={toggleLabel}
                timeRange={timeRange}
                openMark={openMark?.path === paper.path ? openMark.revision : null}
                onOpenMark={revision => setOpenMark(revision ? { path: paper.path, revision } : null)}
              />
            ))}
          </div>
        </div>
      </main>
    </div>
  )
}

function LabelChip({ label, active, onToggle }: { label: NotebookLabel; active: boolean; onToggle: (name: string) => void }) {
  return (
    <button
      type="button"
      className={`notebook-label${active ? ' is-active' : ''}`}
      aria-pressed={active}
      title={label.description}
      onClick={event => { event.stopPropagation(); onToggle(label.name) }}
    >{label.name}</button>
  )
}

function PaperRow({ paper, labelsByName, activeLabels, onToggleLabel, timeRange, openMark, onOpenMark }: {
  paper: NotebookPaper
  labelsByName: Map<string, NotebookLabel>
  activeLabels: Set<string>
  onToggleLabel: (name: string) => void
  timeRange: TimeRange | null
  openMark: string | null
  onOpenMark: (revision: string | null) => void
}) {
  const kept = keptEditions(paper)
  const latest = kept.at(-1) || null
  const changelog = useMemo(() => paper.edits && {
    totalPages: paper.edits.totalPages,
    commits: paper.edits.commits.map((commit, index): ChangelogCommit => ({ hash: String(index), ...commit })),
  }, [paper])

  // An edit is in the first kept version that holds it; a dot opens that one.
  const openEdit = (commit: ChangelogCommit) => {
    const holding = kept.find(edition => edition.lastEdit !== undefined && edition.lastEdit >= commit.timestamp) || latest
    if (holding?.href) window.location.assign(holding.href)
  }

  return (
    <div className={`project-index-row notebook-paper-row${openMark ? ' has-open-mark' : ''}`}>
      <div className="project-index-name">
        {paper.series && <span className="notebook-series">{paper.series}</span>}
        {latest?.href
          ? <a href={latest.href}>{paper.title}</a>
          : <span className="notebook-title">{paper.title}</span>}
        <span className="picker-date">
          Last edit {timeShort(paper.lastEdit)}
          {latest?.pages ? ` · ${latest.pages} pages` : ''}
          {latest?.pdf && <> · <a className="notebook-pdf" href={latest.pdf}>PDF</a></>}
        </span>
        {paper.labels.length > 0 && (
          <span className="notebook-row-labels">
            {paper.labels.map(name => (
              <LabelChip key={name} label={labelsByName.get(name) || { name }} active={activeLabels.has(name)} onToggle={onToggleLabel} />
            ))}
          </span>
        )}
      </div>
      <div className="project-index-history notebook-history">
        {changelog && timeRange && (
          <SpaceTimeDots
            changelog={changelog}
            timeRange={timeRange}
            timeScale="log-age"
            showPageLabels={false}
            editLabel={editLabel}
            className="project-index-spacetime"
            onSelect={openEdit}
          />
        )}
        {!changelog && <span className="project-index-history-loading">Edit positions unavailable for this version</span>}
        {timeRange && (
          <div className="notebook-marks">
            {paper.editions.map(edition => (
              <EditionMark
                key={edition.revision}
                paper={paper}
                edition={edition}
                left={timeAxisProgress(Date.parse(edition.publishedAt), timeRange, 'log-age') * 100}
                open={openMark === edition.revision}
                onToggle={() => onOpenMark(openMark === edition.revision ? null : edition.revision)}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function EditionMark({ paper, edition, left, open, onToggle }: {
  paper: NotebookPaper
  edition: NotebookEdition
  left: number
  open: boolean
  onToggle: () => void
}) {
  const label = editionLabel(paper, edition)
  const others = keptEditions(paper).filter(other => other.revision !== edition.revision)
  return (
    <div className={`notebook-mark-slot${left > 70 ? ' is-right' : ''}`} style={{ left: `${left}%` }}>
      <button
        type="button"
        className={`notebook-mark${edition.href ? '' : ' is-not-kept'}${open ? ' is-open' : ''}`}
        aria-expanded={open}
        aria-label={`Version pushed ${label}`}
        onClick={event => { event.stopPropagation(); onToggle() }}
      >
        <span className="notebook-mark-label">{label}</span>
      </button>
      {open && (
        <div className="notebook-popover notebook-mark-popover">
          <div className="notebook-popover-title">Pushed {timeShort(Date.parse(edition.publishedAt))}</div>
          {edition.href ? (
            <>
              <a href={edition.href}>Read this version</a>
              {edition.pdf && <a href={edition.pdf}>PDF</a>}
              {others.length > 0 && (
                <>
                  <div className="notebook-popover-title">Compare with</div>
                  {others.map(other => (
                    <a key={other.revision} href={compareHref(paper, edition, other)}>{editionLabel(paper, other)}</a>
                  ))}
                </>
              )}
            </>
          ) : (
            <div className="notebook-popover-note">This version was not kept.</div>
          )}
        </div>
      )}
    </div>
  )
}
