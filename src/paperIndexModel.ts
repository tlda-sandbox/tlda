export const kinds = ['Paper', 'Class', 'Scratch'] as const
export const arxivStates = ['On arXiv', 'Not on arXiv', 'arXiv unknown'] as const
export const submissionStates = ['Submitted', 'Not submitted', 'Submission unknown'] as const
export const checkStates = ['Lean verified', 'Lean ✓', 'Needs review'] as const

export type IndexTags = {
  kind?: typeof kinds[number]
  arxiv?: boolean
  submitted?: boolean
  samePaperAs?: string
  tags?: string[]
}
export type ResultText = { paper: string; formal: string }
export type ReviewedResults = Record<string, ResultText>
export type PaperResult = ResultText & { key: string; name: string; checked: boolean; status: string }
export type PaperChecks = { results: PaperResult[]; error?: string }
export type TagFilter = {
  kind?: IndexTags['kind'] | 'Untagged'
  arxiv?: typeof arxivStates[number]
  submitted?: typeof submissionStates[number]
  lean?: typeof checkStates[number]
  tags?: string[]
}

export function sameStatements(result: PaperResult, old?: ResultText) {
  return !!old && !!result.paper && !!result.formal && result.paper === old.paper && result.formal === old.formal
}

export function reviewSummary(results: PaperResult[] = [], approvals: ReviewedResults = {}) {
  const checked = results.filter(r => r.checked).length
  const verified = results.length > 0 && checked === results.length
  const approved = verified && results.every(r => sameStatements(r, approvals[r.key]))
  const needsReview = results.some(r => r.checked && !sameStatements(r, approvals[r.key])
    || !!approvals[r.key] && !r.checked)
  return { checked, verified, approved, needsReview }
}

export function matchesTags(filter: TagFilter, item: IndexTags = {}, checks?: PaperChecks, approvals?: ReviewedResults) {
  if (filter.kind && filter.kind !== (item.kind ?? 'Untagged')) return false
  if (filter.tags?.some(tag => !item.tags?.includes(tag))) return false
  if (!filter.arxiv && !filter.submitted && !filter.lean) return true
  if (item.kind !== 'Paper') return false
  if (filter.arxiv && filter.arxiv !== arxivStates[item.arxiv === undefined ? 2 : item.arxiv ? 0 : 1]) return false
  if (filter.submitted && filter.submitted !== submissionStates[item.submitted === undefined ? 2 : item.submitted ? 0 : 1]) return false
  if (!filter.lean) return true
  if (!checks || checks.error) return false
  const summary = reviewSummary(checks.results, approvals)
  if (filter.lean === 'Lean ✓') return summary.approved
  if (filter.lean === 'Lean verified') return summary.verified
  return summary.needsReview
}

// A second working copy is a separate project. Count the paper once even
// when the primary copy is outside the current search.
export function countPapers(names: string[], tags: Record<string, IndexTags>) {
  return new Set(names.filter(key => tags[key]?.kind === 'Paper').map(key => tags[key].samePaperAs || key)).size
}
