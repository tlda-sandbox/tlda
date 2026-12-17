// The project index's search grammar: clauses joined by "or", each holding
// free text plus optional `commits:` and `created:` filters. Shared by the
// tlda index and the notebook index.

export type CommitCountFilter = { min?: number; max?: number }
export type CreatedAgeFilter = { minAgeMs?: number; maxAgeMs?: number }
export type ProjectSearchClause = { text: string; commitFilters: CommitCountFilter[]; createdAgeFilters: CreatedAgeFilter[] }
export type ProjectSearchQuery = { clauses: ProjectSearchClause[] }

function commitRange(min?: number, max?: number): CommitCountFilter {
  return {
    ...(min !== undefined && { min }),
    ...(max !== undefined && { max }),
  }
}

function createdAgeRange(minAgeMs?: number, maxAgeMs?: number): CreatedAgeFilter {
  return {
    ...(minAgeMs !== undefined && { minAgeMs }),
    ...(maxAgeMs !== undefined && { maxAgeMs }),
  }
}

function parseDurationMs(raw: string | undefined) {
  if (!raw) return undefined
  const match = raw.match(/^(\d+)(ms|s|m|h|d|w)?$/i)
  if (!match) return undefined
  const value = Number(match[1])
  if (!Number.isFinite(value)) return undefined
  const unit = (match[2] || 'ms').toLowerCase()
  const multiplier = unit === 'w' ? 7 * 24 * 60 * 60 * 1000
    : unit === 'd' ? 24 * 60 * 60 * 1000
      : unit === 'h' ? 60 * 60 * 1000
        : unit === 'm' ? 60 * 1000
          : unit === 's' ? 1000
            : 1
  return value * multiplier
}

export function parseProjectSearchQuery(raw: string): ProjectSearchQuery {
  const clauses = raw.split(/\s+or\s+/i).map(part => parseProjectSearchClause(part)).filter(clause =>
    clause.text || clause.commitFilters.length > 0 || clause.createdAgeFilters.length > 0
  )
  return { clauses }
}

function parseProjectSearchClause(raw: string): ProjectSearchClause {
  const commitFilters: CommitCountFilter[] = []
  const createdAgeFilters: CreatedAgeFilter[] = []
  let text = raw.replace(/\bcommits:(?:(\d*)\.\.(\d*)|(>=|<=|>|<)?(\d+))(?=\s|$)/gi, (match, rangeMin, rangeMax, op, value) => {
    if (rangeMin !== undefined || rangeMax !== undefined) {
      const min = rangeMin ? Number(rangeMin) : undefined
      const max = rangeMax ? Number(rangeMax) : undefined
      if ((min === undefined && max === undefined) || Number.isNaN(min) || Number.isNaN(max)) return match
      commitFilters.push(commitRange(min, max))
      return ' '
    }

    const lhs = value === undefined ? undefined : Number(value)
    if (lhs === undefined || Number.isNaN(lhs)) return match
    if (op === '>=') {
      commitFilters.push({ min: lhs })
    } else if (op === '>') {
      commitFilters.push({ min: lhs + 1 })
    } else if (op === '<=') {
      commitFilters.push({ max: lhs })
    } else if (op === '<') {
      commitFilters.push({ max: lhs - 1 })
    } else if (lhs !== undefined) {
      commitFilters.push({ min: lhs, max: lhs })
    } else {
      return match
    }
    return ' '
  })
  text = text.replace(/\bcreated:(?:(\d+(?:ms|s|m|h|d|w)?)?\.\.(\d+(?:ms|s|m|h|d|w)?)?|(?:<=|<)?(\d+(?:ms|s|m|h|d|w)?))(?=\s|$)/gi, (match, rangeMin, rangeMax, value) => {
    if (rangeMin !== undefined || rangeMax !== undefined) {
      const minAgeMs = parseDurationMs(rangeMin)
      const maxAgeMs = parseDurationMs(rangeMax)
      if ((minAgeMs === undefined && maxAgeMs === undefined) || Number.isNaN(minAgeMs) || Number.isNaN(maxAgeMs)) return match
      createdAgeFilters.push(createdAgeRange(minAgeMs, maxAgeMs))
      return ' '
    }
    const maxAgeMs = parseDurationMs(value)
    if (maxAgeMs === undefined || Number.isNaN(maxAgeMs)) return match
    createdAgeFilters.push({ maxAgeMs })
    return ' '
  })
  return { text: text.toLowerCase().trim().replace(/\s+/g, ' '), commitFilters, createdAgeFilters }
}

export function matchesProjectSearchText(key: string, name: string | undefined, text: string, extra?: string) {
  if (!text) return true
  const haystack = `${name || ''} ${key} ${extra || ''}`.toLowerCase()
  return text.split(/\s+/).every(term => haystack.includes(term))
}
