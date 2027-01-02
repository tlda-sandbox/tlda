import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { SpaceTimeDots, logAgeDateTicks, timeAxisProgress, type ChangelogCommit, type TimeRange } from '../overlays/SpaceTimeDots'
import { parseProjectSearchQuery } from '../projectSearch'
import { timeShort } from '../../shared/time-short.mjs'
import { labelEntries, ReadingFilters, readingCards, readingView } from './ReadingList'
import {
  arxivHref, compareHref, editionLabel, keptEditions, loadNotebookIndex,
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
  const [grouped, setGrouped] = useState(false)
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

  const tagged = data?.reading && { ...data, reading: data.reading }
  const view = readingView(window.location.search)

  const toggleLabel = (name: string) => setActiveLabels(previous => {
    const next = new Set(previous)
    if (next.has(name)) next.delete(name)
    else next.add(name)
    return next
  })

  const described = (data?.labels || []).filter(label => label.description)
  const inbox = data?.inbox || []
  const renderPaper = (paper: NotebookPaper, pdfLabel?: string, chips?: React.ReactNode) => (
    <PaperRow
      key={paper.path}
      paper={paper}
      pdfLabel={pdfLabel}
      earlier={data?.reading?.byPath[paper.path]?.earlier}
      showLabels={!tagged}
      chips={chips}
      timeRange={timeRange}
      openMark={openMark?.path === paper.path ? openMark.revision : null}
      onOpenMark={revision => setOpenMark(revision ? { path: paper.path, revision } : null)}
    />
  )
  const paperRows = tagged ? readingCards(tagged, view, parsedSearch, renderPaper) : new Map<string, React.ReactElement>()
  if (data && !tagged) {
    for (const { entry, labels, steps } of labelEntries(data, activeLabels, parsedSearch)) {
      const chips = labels.length > 0 && <span className="notebook-row-labels">
        {labels.map(name => (
          <LabelChip key={name} label={labelsByName.get(name) || { name }} position={steps.get(name)}
            active={activeLabels.has(name)} onToggle={toggleLabel} />
        ))}
      </span>
      if ('path' in entry) paperRows.set(entry.path, renderPaper(entry, undefined, chips))
      else {
        const key = `external:${entry.id}`
        paperRows.set(key, <div key={key} className="project-index-row notebook-external">
          <div className="project-index-name">
            <a href={arxivHref(entry.arxiv)} target="_blank" rel="noopener">
              {entry.title}
              <small className="notebook-coauthors">{entry.authors}</small>
              <span className="picker-date">
                {entry.venue && <><i>{entry.venue}</i> ({entry.year}) · </>}
                <span className="notebook-paper-links">arXiv:{entry.arxiv} ↗</span>
              </span>
            </a>
            {chips}
          </div>
        </div>)
      }
    }
  }

  return (
    <div className="notebook-index">
      <header className="notebook-index-header">
        <h1>{data?.title ?? ' '}</h1>
        <span>
          {data?.author ?? ' '}
          {data?.bylineLink && <>
            <span aria-hidden="true"> · </span>
            <a className="notebook-byline-link" href={data.bylineLink.href} target="_blank" rel="noopener noreferrer">
              {data.bylineLink.icon
                ? <img src={data.bylineLink.icon} alt="" />
                : <span aria-hidden="true">↗</span>}
              {data.bylineLink.label}
            </a>
          </>}
          {inbox.length > 0 && (
            <span className="notebook-inbox-byline">
              <span aria-hidden="true"> · </span>
              <a className="notebook-byline-link" href="#notebook-inbox-heading">Inbox</a>
            </span>
          )}
        </span>
        {data?.intro && <p>{data.intro}</p>}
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
        {data?.grouping && !(tagged && (view.suite || view.tag)) && (
          <button
            type="button"
            className={`notebook-label${grouped ? ' is-active' : ''}`}
            aria-pressed={grouped}
            onClick={() => setGrouped(value => !value)}
          >Group by {data.grouping.by === 'series' ? 'series' : 'role'}</button>
        )}
        {tagged && <ReadingFilters reading={tagged.reading} view={view} />}
        {!tagged && data && data.labels.length > 0 && (
          <div className="notebook-label-key" role="group" aria-labelledby="notebook-area-filter">
            <div className="notebook-labels">
              <span id="notebook-area-filter">Filter</span>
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
          <div className={tagged && view.suite ? 'project-index-rows notebook-rail' : 'project-index-rows'}>
            {error && <div className="project-index-loading project-index-loading-error" role="alert">The notebook index could not load: {error}</div>}
            {!data && !error && <div className="project-index-loading">Loading…</div>}
            {data && paperRows.size === 0 && <div className="project-index-loading">No papers match.</div>}
            {grouped && data?.grouping
              ? data.grouping.sections.flatMap(({ name, paths }) => {
                  const visible = paths.map(path => paperRows.get(path)).filter(Boolean)
                  return visible.length ? [<h2 key={`group:${name}`}>{name}</h2>, ...visible] : []
                })
              : Array.from(paperRows.values())}
          </div>
        </div>
        {inbox.length > 0 && (
          <section className="notebook-reading-inbox" aria-labelledby="notebook-inbox-heading">
            <h2 id="notebook-inbox-heading" tabIndex={-1}>Inbox</h2>
            <p>Things I want to read. Some were written for me by agents, and I haven't checked them.</p>
            <ul>
              {inbox.map((entry, index) => (
                <li key={`${entry.href}-${index}`}>
                  <a href={entry.href}>{entry.title}</a>
                  <span>{entry.author}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </main>
    </div>
  )
}

function LabelChip({ label, position, active, onToggle }: { label: NotebookLabel; position?: number; active: boolean; onToggle: (name: string) => void }) {
  return (
    <button
      type="button"
      className={`notebook-label${active ? ' is-active' : ''}`}
      aria-pressed={active}
      title={label.description}
      onClick={event => { event.stopPropagation(); onToggle(label.name) }}
    >{label.name}{position !== undefined && ` · ${position}`}</button>
  )
}

function PaperRow({ paper, pdfLabel, earlier, showLabels, chips, timeRange, openMark, onOpenMark }: {
  paper: NotebookPaper
  pdfLabel?: string
  earlier?: string
  showLabels: boolean
  chips?: React.ReactNode
  timeRange: TimeRange | null
  openMark: string | null
  onOpenMark: (revision: string | null) => void
}) {
  const kept = keptEditions(paper)
  const latest = kept.at(-1) || null
  const marks = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const strip = marks.current
    if (!strip || paper.editions.length < 2) return
    // Keep the ticks at their dates. Move only overlapping labels, making
    // room from the right if the last one reaches the end of the strip.
    const arrange = () => {
      const labels = Array.from(strip.querySelectorAll<HTMLElement>('.notebook-mark-label'))
      for (const label of labels) label.style.translate = ''
      const bounds = strip.getBoundingClientRect()
      const boxes = labels.map(label => label.getBoundingClientRect())
      const gap = 4
      // Never push early dates offscreen if the whole row cannot fit.
      if (boxes.reduce((sum, box) => sum + box.width + gap, -gap) > bounds.width) return
      let edge = bounds.left
      const positions = boxes.map(box => {
        const x = Math.max(edge, box.left)
        edge = x + box.width + gap
        return x
      })
      edge = bounds.right
      for (let i = labels.length - 1; i >= 0; i--) {
        const x = Math.min(positions[i], edge - boxes[i].width)
        labels[i].style.translate = `${x - boxes[i].left}px`
        edge = x - gap
      }
    }
    arrange()
    const observer = new ResizeObserver(arrange)
    observer.observe(strip)
    return () => observer.disconnect()
  }, [paper.editions])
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
        {paper.coauthors && <small className="notebook-coauthors">with {paper.coauthors}</small>}
        <span className="picker-date">
          Last edit {timeShort(paper.lastEdit)}
          {latest?.pages ? ` · ${latest.pages} pages` : ''}
          {' '}
          <span className="notebook-paper-links">
            {latest?.pdf && <>· <a className="notebook-pdf" href={latest.pdf}>{pdfLabel ?? 'PDF'}</a></>}
            {showLabels && paper.arxiv && <> · <a className="notebook-pdf" href={arxivHref(paper.arxiv)} target="_blank" rel="noopener noreferrer">arXiv:{paper.arxiv} ↗</a></>}
          </span>
        </span>
        {earlier && <a className="notebook-arxiv" href={arxivHref(earlier)} target="_blank" rel="noopener">Earlier preprint: arXiv:{earlier} ↗</a>}
        {chips}
      </div>
      <div className="project-index-history notebook-history">
        {/* Keep pushed editions ahead of the individual edits in keyboard order. */}
        {timeRange && (
          <div ref={marks} className="notebook-marks">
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
        {changelog && timeRange && (
          <SpaceTimeDots
            changelog={changelog}
            timeRange={timeRange}
            timeScale="log-age"
            editLabel={editLabel}
            className="project-index-spacetime"
            onSelect={openEdit}
          />
        )}
        {!changelog && <span className="project-index-history-loading">Edit positions unavailable for this version</span>}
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
  const menuRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!open || !menu) return
    // The mark's position on the timeline doesn't tell us how much screen
    // is left for the menu, especially when the index switches to two columns.
    const fit = () => {
      menu.style.left = ''
      menu.style.right = ''
      const { left, right } = menu.getBoundingClientRect()
      const shift = Math.max(8 - left, Math.min(0, document.documentElement.clientWidth - 8 - right))
      if (shift) {
        menu.style.left = `${menu.offsetLeft + shift}px`
        menu.style.right = 'auto'
      }
    }
    fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [open, left])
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
        <div ref={menuRef} className="notebook-popover notebook-mark-popover">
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
