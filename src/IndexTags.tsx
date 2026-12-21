import { useEffect, useRef, useState } from 'react'
import { fleetDurable, fleetEphemeral } from './fleet/fleet-data.mjs'
import { reviewKey } from '../shared/index-review.mjs'
import {
  kinds, arxivStates, submissionStates, checkStates, matchesTags, countPapers, reviewSummary, sameStatements,
  type IndexTags, type PaperChecks, type ReviewedResults, type TagFilter,
} from './paperIndexModel'
import './indexTags.css'

type Tags = Record<string, IndexTags>
type Check = PaperChecks & { approvals: ReviewedResults; user: string | null; reviewError?: string }
const errorMessage = (err: unknown) => err instanceof Error ? err.message : String(err)

async function request(url: string, init?: RequestInit) {
  const res = await fetch(url, init)
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error || `Index request failed (HTTP ${res.status})`)
  return res.json()
}

async function readCheck(base: string, name: string, user: string | null, signal: AbortSignal) {
  const result: Check = { user, results: [], approvals: {} }
  try {
    const data: PaperChecks = await request(`${base}/api/projects/${encodeURIComponent(name)}/index-results`, { signal })
    result.results = data.results || []
    result.error = data.error
    if (user && result.results.length && !signal.aborted) {
      try {
        const answer = await fleetEphemeral('prefs-get-all', { user, reviewKey: reviewKey(name) })
        if (!answer?.review) throw new Error('Could not load your approvals')
        result.approvals = answer.review
      } catch (err) { result.reviewError = errorMessage(err) }
    }
  } catch (err) { result.error = errorMessage(err) }
  return result
}

export function useIndexTags(base: string, user: string | null, names: string[], tags: Tags, saved: (name: string, tags: IndexTags) => void) {
  const [filter, filterBy] = useState<TagFilter>({})
  const [editing, edit] = useState<string>()
  const [checks, setChecks] = useState<Record<string, Check>>({})
  const active = Object.values(filter).some(value => Array.isArray(value) ? value.length : !!value)
  const papers = names.filter(name => tags[name]?.kind === 'Paper')
  const requested = filter.lean ? JSON.stringify([...new Set(papers)].sort()) : null
  const [refresh, reload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const load = async () => {
      setChecks({})
      if (!requested) return
      const list: string[] = JSON.parse(requested)
      for (const name of list) {
        if (signal.aborted) return
        const result = await readCheck(base, name, user, signal)
        // A dialog opened during the scan may already have a newer result.
        if (!signal.aborted) setChecks(old => old[name] ? old : { ...old, [name]: result })
      }
    }
    void load()
    return () => controller.abort()
  }, [base, user, requested, refresh])

  // The filter can stay selected across edits. Read the statements again
  // when opening a paper, without restarting the scan of all papers.
  const [reviewReady, setReviewReady] = useState(false)
  useEffect(() => {
    setReviewReady(false)
    if (!editing) return
    const controller = new AbortController()
    void readCheck(base, editing, user, controller.signal).then(result => {
      if (controller.signal.aborted) return
      setChecks(old => ({ ...(requested ? old : {}), [editing]: result }))
      setReviewReady(true)
    })
    return () => controller.abort()
  }, [base, user, editing, requested, refresh])

  const check = (key: string) => checks[key]?.user === user ? checks[key] : undefined
  function matches(key: string) {
    const info = check(key)
    if (info?.reviewError && filter.lean && filter.lean !== 'Lean verified') return false
    return matchesTags(filter, tags[key], info, info?.approvals)
  }
  function button(key: string) {
    const item = tags[key]
    const label = [item?.kind, ...(item?.tags || [])].filter(Boolean).join(' · ')
    return <button type="button" className="index-tag-edit" aria-label={`Edit tags for ${key}`}
      onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); edit(key) }}>
      {label || 'Tags'}
    </button>
  }
  function controls(matching: string[]) {
    const paperMode = filter.kind === 'Paper'
    const total = paperMode ? countPapers(names, tags) : names.length
    const count = paperMode ? countPapers(matching, tags) : matching.length
    const pending = filter.lean && papers.some(key => !check(key))
    const errors = filter.lean && papers.filter(key => check(key)?.error || (filter.lean !== 'Lean verified' && check(key)?.reviewError)).length
    const custom = [...new Set(names.flatMap(key => tags[key]?.tags || []))].sort()
    function buttons(field: 'kind' | 'arxiv' | 'submitted' | 'lean', choices: readonly string[]) {
      return choices.map(choice => {
        const selected = filter[field] === choice
        return <button type="button" key={choice} aria-pressed={selected}
          onClick={() => filterBy(field === 'kind'
            ? { tags: filter.tags, kind: selected ? undefined : choice as TagFilter['kind'] }
            : { ...filter, [field]: selected ? undefined : choice })}>{choice}</button>
      })
    }
    return <div className="index-filters">
      <div>{buttons('kind', [...kinds, 'Untagged'])}
        <output>{pending ? 'Checking papers…' : `${count} of ${total} ${paperMode ? 'papers' : 'projects'}`}</output>
        {active && <button type="button" onClick={() => filterBy({})}>Clear filters</button>}
      </div>
      {paperMode && <>
        <div>{buttons('arxiv', arxivStates)}</div>
        <div>{buttons('submitted', submissionStates)}</div>
        <div>{buttons('lean', checkStates)}
          {filter.lean && <span>Labelled results only</span>}
          {!!errors && <button type="button" onClick={() => reload(v => v + 1)}>{errors} unavailable · Retry</button>}
        </div>
      </>}
      {custom.length > 0 && <div>{custom.map(tag => {
        const picked = filter.tags || []
        const selected = picked.includes(tag)
        return <button key={tag} type="button" aria-pressed={selected} onClick={() =>
          filterBy({ ...filter, tags: selected ? picked.filter(t => t !== tag) : [...picked, tag] })}>{tag}</button>
      })}</div>}
    </div>
  }
  const editor = editing && <TagEditor key={editing} name={editing} initial={tags[editing] || {}}
    primaries={papers.filter(key => key !== editing && !tags[key].samePaperAs)}
    close={() => edit(undefined)} check={reviewReady ? check(editing) : undefined}
    save={async (previous, value) => {
      const data = await request(`${base}/api/projects/${encodeURIComponent(editing)}/index-tags`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ previous, value }),
      })
      saved(editing, data.indexTags)
      edit(undefined)
    }}
    review={async approvals => {
      if (!user) throw new Error('Sign in to approve a result')
      const result = await fleetDurable('prefs-set', { user, key: reviewKey(editing), value: approvals })
      if (result?.queued) throw new Error('Approval queued. Reopen after reconnecting to confirm it was saved.')
      if (!result?.ok) throw new Error('Could not save your approval')
      setChecks(old => ({ ...old, [editing]: { ...old[editing], approvals } }))
    }}/>
  return { active, matches, button, controls, editor }
}

function TagEditor({ name, initial, primaries, close, check, save, review }: {
  name: string; initial: IndexTags; primaries: string[]; close: () => void; check?: Check
  save: (previous: IndexTags, tags: IndexTags) => Promise<void>
  review: (approvals: ReviewedResults) => Promise<void>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [previous] = useState(initial)
  const [value, set] = useState(initial)
  const [text, setText] = useState(initial.tags?.join(', ') || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => { dialog.current?.showModal() }, [])
  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  function status(field: 'arxiv' | 'submitted', label: string) {
    return <label>{label}<select value={String(value[field] ?? '')} onChange={e =>
      set({ ...value, [field]: e.target.value ? e.target.value === 'true' : undefined })}>
      <option value="">Unknown</option><option value="true">Yes</option><option value="false">No</option>
    </select></label>
  }
  return <dialog ref={dialog} className="index-tag-dialog" onCancel={close} aria-label={`Tags for ${name}`}>
    <form onSubmit={e => {
      e.preventDefault()
      void run(() => save(previous, { ...value, tags: text.split(',').map(s => s.trim()).filter(Boolean) }))
    }}>
      <strong>{name}</strong>
      <label>Kind<select value={value.kind || ''} onChange={e => set({ ...value, kind: (e.target.value || undefined) as IndexTags['kind'] })}>
        <option value="">Untagged</option>{kinds.map(k => <option key={k}>{k}</option>)}
      </select></label>
      {value.kind === 'Paper' && <>
        {status('arxiv', 'On arXiv')}{status('submitted', 'Submitted')}
        {(primaries.length > 0 || value.samePaperAs) && <label>Same paper as
          <select value={value.samePaperAs || ''} onChange={e => set({ ...value, samePaperAs: e.target.value || undefined })}>
            <option value="">Distinct paper</option>
            {[...new Set([...primaries, ...(value.samePaperAs ? [value.samePaperAs] : [])])].map(key => <option key={key}>{key}</option>)}
          </select>
        </label>}
      </>}
      <label>Other tags<input placeholder="Comma-separated" value={text} onChange={e => setText(e.target.value)} /></label>
      <footer><button type="button" onClick={close}>Cancel</button><button disabled={busy}>Save tags</button></footer>
    </form>
    {error && <p role="alert">{error}</p>}
    {value.kind === 'Paper' && <section>
      {!check ? 'Checking labelled results…' : check.error || (!check.results.length ? 'No Lean record for labelled results' : <>
        <b>{reviewSummary(check.results, check.approvals).checked} of {check.results.length} labelled results checked</b>
        <p>{check.reviewError || 'Lean ✓ records your judgment that the statements and assumptions match. Each approval saves separately.'}</p>
        {check.results.map(result => {
          const old = check.approvals[result.key]
          const same = sameStatements(result, old)
          const approved = same && result.checked
          return <details key={result.key}>
            <summary>{old && !approved ? 'Review ' : ''}{result.name} · {approved ? 'Lean ✓' : result.status}</summary>
            <div className="index-review">
              {old && !same && <div>Previously approved<pre>{old.paper}</pre><pre>{old.formal}</pre></div>}
              <div>Current paper<pre>{result.paper}</pre>Lean<pre>{result.formal}</pre></div>
            </div>
            {check.user && !check.reviewError && result.checked && <button type="button" disabled={busy} onClick={() => {
              const next = { ...check.approvals }
              if (approved) delete next[result.key]
              else next[result.key] = { paper: result.paper, formal: result.formal }
              void run(() => review(next))
            }}>{approved ? 'Withdraw approval' : 'Approve match'}</button>}
          </details>
        })}
      </>)}
    </section>}
  </dialog>
}
