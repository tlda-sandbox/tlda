import { useMemo, useState } from 'react'
import { timeShort } from '../../shared/time-short.mjs'

export interface ChangelogCommit {
  hash: string
  timestamp: number
  changedPages: number[]
}

export interface TimeRange {
  oldest: number
  newest: number
}

interface SpaceTimeDotsProps {
  changelog: { commits: ChangelogCommit[]; totalPages: number }
  timeRange?: TimeRange
  timeScale?: 'linear' | 'log-age'
  /** Where a commit goes across the strip, from 0 to 1, or null to leave it out. By its time if not given. */
  position?: (commit: ChangelogCommit) => number | null
  showPageLabels?: boolean
  editLabel?: (page: number, time: string) => string
  className?: string
  onSelect: (commit: ChangelogCommit, page: number) => void
}

export const LOG_AGE_CURVE = 4000

/** Where a moment falls across the strip, from 0 (oldest) to 1 (newest). */
export function timeAxisProgress(timestamp: number, range: TimeRange, scale: 'linear' | 'log-age' = 'linear') {
  const span = Math.max(range.newest - range.oldest, 1)
  const linearProgress = Math.max(0, Math.min(1, (timestamp - range.oldest) / span))
  return scale === 'log-age'
    ? 1 - Math.log1p((1 - linearProgress) * LOG_AGE_CURVE) / Math.log1p(LOG_AGE_CURVE)
    : linearProgress
}

/** Five dates spaced evenly across a log-age strip, for its axis. */
export function logAgeDateTicks(range: TimeRange) {
  return Array.from({ length: 5 }, (_, index) => {
    const xProgress = index / 4
    const ageFraction = Math.expm1((1 - xProgress) * Math.log1p(LOG_AGE_CURVE)) / LOG_AGE_CURVE
    const timestamp = range.newest - ageFraction * (range.newest - range.oldest)
    return {
      timestamp,
      left: `${(index / 4) * 100}%`,
      label: new Date(timestamp).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }),
    }
  })
}

function formatTime(timestamp: number) {
  return timeShort(timestamp)
}

export function SpaceTimeDots({
  changelog,
  timeRange,
  timeScale = 'linear',
  position,
  showPageLabels = true,
  editLabel,
  className = '',
  onSelect,
}: SpaceTimeDotsProps) {
  const [hoveredDot, setHoveredDot] = useState<{
    x: number
    y: number
    commit: ChangelogCommit
    page: number
  } | null>(null)

  const { dots, yLabels } = useMemo(() => {
    if (changelog.commits.length === 0 || changelog.totalPages === 0) {
      return { dots: [], yLabels: [] }
    }

    const commitTimes = changelog.commits.map(commit => commit.timestamp)
    const range = {
      oldest: timeRange?.oldest ?? Math.min(...commitTimes),
      newest: timeRange?.newest ?? Math.max(...commitTimes),
    }
    const dots = changelog.commits.flatMap(commit => {
      const across = position ? position(commit) : timeAxisProgress(commit.timestamp, range, timeScale)
      if (across === null) return []
      const xPct = across * 100
      // Formatted once per changelog, not once per dot per render.
      const time = formatTime(commit.timestamp)
      return commit.changedPages.map(page => ({
        label: editLabel?.(page, time) ?? `Open page ${page} at ${time}`,
        xPct: Math.max(0, Math.min(100, xPct)),
        yPct: changelog.totalPages === 1
          ? 50
          : Math.max(0, Math.min(100, ((page - 1) / (changelog.totalPages - 1)) * 100)),
        commit,
        page,
        isMulti: commit.changedPages.length > 1,
      }))
    })

    const yLabels: Array<{ page: number; yPct: number }> = []
    if (changelog.totalPages <= 1) {
      yLabels.push({ page: 1, yPct: 50 })
    } else {
      const step = Math.max(1, Math.ceil(changelog.totalPages / 5))
      for (let page = 1; page <= changelog.totalPages; page += step) {
        yLabels.push({
          page,
          yPct: ((page - 1) / (changelog.totalPages - 1)) * 100,
        })
      }
      if (yLabels[yLabels.length - 1].page !== changelog.totalPages) {
        yLabels.push({ page: changelog.totalPages, yPct: 100 })
      }
    }

    return { dots, yLabels }
  }, [changelog, timeRange, timeScale, position, editLabel])

  if (dots.length === 0) return null

  return (
    <>
      <div className={`spacetime-panel ${className}`.trim()}>
        {showPageLabels && (
          <div className="spacetime-y-axis">
            {yLabels.map(label => (
              <span
                key={label.page}
                className="spacetime-y-label"
                style={{ top: `${label.yPct}%` }}
              >
                {label.page}
              </span>
            ))}
          </div>
        )}
        <div className="spacetime-field">
          {dots.map((dot, index) => (
            <button
              key={`${dot.commit.hash}-${dot.page}-${index}`}
              type="button"
              className={`spacetime-dot${dot.isMulti ? ' multi' : ''}`}
              style={{ left: `${dot.xPct}%`, top: `${dot.yPct}%` }}
              aria-label={dot.label}
              onPointerEnter={event => {
                const rect = event.currentTarget.getBoundingClientRect()
                setHoveredDot({
                  x: rect.left + rect.width / 2,
                  y: rect.top,
                  commit: dot.commit,
                  page: dot.page,
                })
              }}
              onPointerLeave={() => setHoveredDot(null)}
              onClick={event => {
                event.stopPropagation()
                onSelect(dot.commit, dot.page)
              }}
            />
          ))}
        </div>
      </div>
      {hoveredDot && (
        <div
          className="spacetime-tooltip"
          style={{ left: hoveredDot.x, top: hoveredDot.y - 8 }}
        >
          <span className="spacetime-tooltip-page">p.{hoveredDot.page}</span>
          <span className="spacetime-tooltip-time">{formatTime(hoveredDot.commit.timestamp)}</span>
          {hoveredDot.commit.changedPages.length > 1 && (
            <span className="spacetime-tooltip-multi">
              +{hoveredDot.commit.changedPages.length - 1} pg
            </span>
          )}
        </div>
      )}
    </>
  )
}
