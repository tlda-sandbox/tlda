import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteAsync } from '../../shared/atomic-write.mjs'
import { displacedPassage, findPassage, passageSpan, placeInVersions, readable, surroundingSentences } from '../../shared/compare-text.mjs'
import { liveProjectDir } from './project-store.mjs'

const pathFor = project => join(liveProjectDir(project), 'passage-options.json')
export async function readSlots(project) {
  try { return JSON.parse(await readFile(pathFor(project), 'utf8')).slots }
  catch (e) { if (e.code === 'ENOENT') return []; throw e }
}

// Callers serialize the whole read/modify/write with serializeProjectStoreOperation.
export function saveSlots(project, slots) {
  return atomicWriteAsync(pathFor(project), JSON.stringify({ slots }) + '\n')
}

export function problem(status, message) {
  return Object.assign(new Error(message), { status })
}

export function requireSlot(slots, id) {
  const slot = slots.find(s => s.slot_id === id)
  if (!slot) throw problem(404, 'Unknown passage slot ' + id)
  return slot
}

const overlaps = (a, b) => a.start < b.end && b.start < a.end

// Work in the file *before* a splice. An applied compare arrives after the
// edit, so reconstruct that span first to find slots anchored to the old words.
export function registerOption(slots, text, revision, input, applying = false) {
  const { file, before, after, edited, author, author_name, why = '', slot_id, selected_kind = null, pictures = null } = input
  const alreadyEdited = edited && !applying
  let range = findPassage(text, alreadyEdited ? after : before, file)
  if (range.error) throw problem(409, file + ': ' + (alreadyEdited ? 'after' : 'before') + ' is ' + range.error + ' at ' + revision)
  let live
  if (alreadyEdited) {
    const displaced = displacedPassage(text, range, before, file)
    text = displaced.text
    range = displaced.range
    live = displaced.live
    if (range.error) throw problem(409, file + ': displaced passage is ' + range.error)
  }
  const matches = []
  for (const slot of slots) {
    if (slot.file !== file) continue
    const found = findPassage(text, slot.current_source, file)
    if (!found.error && overlaps(found, range)) matches.push({ slot, found })
  }
  const stamp = new Date().toISOString()
  const existing = slot_id ? requireSlot(slots, slot_id) : matches[0]?.slot
  if (existing && !matches.some(m => m.slot === existing)) throw problem(409, 'The slot no longer covers this passage.')
  const slot = existing || { slot_id: 'slot_' + randomUUID(), file, created_at: stamp, options: [], rankings: {} }
  const outer = {
    start: Math.min(range.start, ...matches.map(m => m.found.start)),
    end: Math.max(range.end, ...matches.map(m => m.found.end)),
  }
  const span = passageSpan(text, outer, file)
  for (const { slot: other, found } of matches) {
    for (const option of other.options) option.source = span.widen(found, option.source)
    if (other === slot) continue
    slot.options.push(...other.options)
    if (Array.isArray(other.decided_option_ids) && other.decided_option_ids.length) {
      slot.decided_option_ids = [...new Set([...(slot.decided_option_ids || []), ...other.decided_option_ids])]
    }
    for (const vote of Object.values(other.rankings)) {
      const saved = slot.rankings[vote.voter_id]
      if (!saved || saved.updated_at < vote.updated_at) slot.rankings[vote.voter_id] = vote
    }
    slots.splice(slots.indexOf(other), 1)
  }
  if (!existing) slots.push(slot)
  slot.updated_at = stamp
  slot.current_source = edited ? span.widen(range, applying ? after.trim() : live) : span.source
  const append = (kind, source) => {
    const previous = kind === 'previous'
    const option = {
      option_id: 'opt_' + randomUUID(), kind, source, base_revision: revision,
      author: previous ? null : author, author_name: previous ? '' : author_name,
      why: previous ? '' : why, created_at: stamp, starred: false, superseded_by: null,
      // Files it shows that the project doesn't have until it is taken: `{ path: its name in the upload }`.
      ...(pictures && !previous ? { pictures } : {}),
    }
    slot.options.push(option)
    return option
  }
  if (edited) {
    const displaced = slot.options.find(o => o.kind !== 'proposal' && o.source === span.source) || append('previous', span.source)
    // Votes follow the words the reader chose, even when "live" changes.
    for (const vote of Object.values(slot.rankings)) {
      vote.ranking = [...new Set(vote.ranking.map(id => id === 'live' ? displaced.option_id : id))]
    }
  }
  const source = edited ? slot.current_source : span.widen(range, after.trim())
  let option = applying && slot.options.find(o => !o.superseded_by && o.source === source)
  if (!option) option = append(edited ? 'applied' : 'proposal', source)
  // Record which options existed at decision time so already-reviewed proposals
  // stay settled after Use this / Revert without relying on timestamp resolution,
  // while any later proposal immediately counts as pending again.
  if (edited) {
    const reverted = selected_kind === 'previous'
    slot.last_action = reverted ? 'reverted' : 'applied'
    slot.applied_option_id = reverted ? null : option.option_id
    slot.decided_option_ids = [...new Set(slot.options.map(o => o.option_id))]
  }
  // An explicit slot appends a competing option. A new proposal without a
  // slot still replaces this writer's earlier unranked drafts.
  if (!edited && !slot_id) {
    const ranked = new Set(Object.values(slot.rankings).flatMap(v => v.ranking))
    for (const old of slot.options) {
      if (old !== option && old.kind === 'proposal' && old.author === author && !old.starred && !old.superseded_by && !ranked.has(old.option_id)) {
        old.superseded_by = option.option_id
      }
    }
  }
  return { slot, option }
}

export function recordRanking(slot, { voter_id, voter_name, ranking, note = '' }, ids) {
  if (typeof voter_id !== 'string' || !voter_id.trim() || typeof voter_name !== 'string' || !voter_name.trim()
    || !Array.isArray(ranking) || !ranking.length || new Set(ranking).size !== ranking.length
    || typeof note !== 'string' || [...note].length > 120) {
    throw problem(400, 'Expected voter_id, voter_name, distinct ranked option IDs and a note of at most 120 characters.')
  }
  for (const id of ranking) if (!ids.has(id)) throw problem(400, 'Unknown option ' + id + ' on ' + slot.slot_id)
  slot.updated_at = new Date().toISOString()
  slot.rankings = { ...slot.rankings, [voter_id]: { voter_id, voter_name, ranking, note, updated_at: slot.updated_at } }
}

// Partial Borda over active options; superseded drafts follow newest-first and
// hidden/superseded-only votes never drive top_attribution.
export function aggregate(options, rankings) {
  const active = options.filter(o => !o.superseded_by)
  const superseded = options.filter(o => o.superseded_by)
  const points = new Map(active.map(o => [o.option_id, 0]))
  for (const vote of rankings) {
    vote.ranking.forEach((id, i) => {
      if (points.has(id)) points.set(id, points.get(id) + vote.ranking.length - i)
    })
  }
  const orderedActive = [...active].reverse().sort((a, b) =>
    points.get(b.option_id) - points.get(a.option_id) || Number(b.is_live) - Number(a.is_live)
    || b.created_at.localeCompare(a.created_at))
  const orderedSuperseded = [...superseded].reverse().sort((a, b) => b.created_at.localeCompare(a.created_at))
  const ordered = [...orderedActive, ...orderedSuperseded]
  const ordered_option_ids = ordered.map(o => o.option_id)
  const activeRankings = rankings.filter(v => v.ranking.some(id => points.has(id)))
  const first = activeRankings.filter(v => v.ranking[0] === ordered_option_ids[0]).map(v => v.voter_name)
  const top_attribution = first.length ? '#1 by ' + first.join(', ')
    : activeRankings.length ? 'Ranked by ' + activeRankings.map(v => v.voter_name).join(', ') : ''
  return { options: ordered, ordered_option_ids, top_attribution }
}

function slotStatusFields(slot, { place, range, span, liveText, liveOptionIds, pending }) {
  const stale = !place
  const decided = Array.isArray(slot.decided_option_ids) ? new Set(slot.decided_option_ids) : null
  const activeOptionIds = []
  const supersededOptionIds = []
  let hasPrevious = false
  let liveIsApplied = false
  let latestPreviousAt = ''
  for (const stored of slot.options) {
    if (stored.kind === 'previous' && !stored.superseded_by) {
      hasPrevious = true
      if (stored.created_at && stored.created_at > latestPreviousAt) latestPreviousAt = stored.created_at
    }
    if (stored.superseded_by) {
      supersededOptionIds.push(stored.option_id)
      continue
    }
    const source = span && !stale ? span.widen(range, stored.source) : stored.source
    const matchesLive = !stale && source === liveText
    if (matchesLive) {
      if (stored.kind === 'applied' || stored.kind === 'proposal') liveIsApplied = true
    } else {
      activeOptionIds.push(stored.option_id)
    }
  }
  let pendingCount = 0
  if (!stale) {
    for (const stored of slot.options) {
      if (stored.superseded_by || stored.kind !== 'proposal') continue
      const source = span ? span.widen(range, stored.source) : stored.source
      if (source === liveText) continue
      if (decided && decided.has(stored.option_id)) continue
      if (!decided && liveIsApplied && latestPreviousAt && stored.created_at <= latestPreviousAt) continue
      pending?.add(stored.option_id)
      pendingCount++
    }
  }
  const lastAction = slot.last_action === 'applied' || slot.last_action === 'reverted'
    ? slot.last_action
    : (liveIsApplied && hasPrevious ? 'applied' : null)
  return {
    stale,
    pending_count: pendingCount,
    live_is_applied: liveIsApplied,
    live_option_ids: liveOptionIds,
    active_option_ids: activeOptionIds,
    superseded_option_ids: supersededOptionIds,
    has_previous: hasPrevious,
    last_action: lastAction,
  }
}

export function summarizeSlot(slot, { text, pending }) {
  const { file, slot_id, current_source } = slot
  const range = findPassage(text || '', current_source, file)
  const stale = !!range.error
  const place = stale ? null : placeInVersions(text, range, [], file)
  const span = place && passageSpan(text, place, file)
  const liveText = place?.now ?? ''
  const liveOptionIds = []
  if (!stale) {
    for (const stored of slot.options) {
      if (stored.superseded_by) continue
      const source = span ? span.widen(range, stored.source) : stored.source
      if (source === liveText) liveOptionIds.push(stored.option_id)
    }
  }
  const status = slotStatusFields(slot, { pending, place, range, span, liveText, liveOptionIds })
  return {
    slot_id,
    file,
    line: span?.line ?? null,
    ...status,
  }
}

// Use the same definition of pending as the Edits counter, including
// decisions recorded before decided_option_ids existed.
export function withdrawOption(slot, option, author, text) {
  const id = option.option_id
  if (option.kind !== 'proposal') throw problem(409, id + ' is a ' + option.kind + ' version, not a proposal.')
  if (!author || option.author !== author) throw problem(403, id + ' belongs to another writer.')
  if (option.superseded_by) throw problem(409, id + ' has already been withdrawn or superseded.')
  if (option.starred) throw problem(409, id + ' is starred.')
  if (Object.values(slot.rankings).some(v => v.ranking.includes(id))) throw problem(409, id + ' is ranked.')
  const pending = new Set()
  const status = summarizeSlot(slot, { text, pending })
  if (status.stale) throw problem(409, 'The passage for ' + id + ' has changed.')
  if (status.live_option_ids.includes(id)) throw problem(409, id + ' is in the paper now.')
  if (!pending.has(id)) throw problem(409, id + ' was already decided.')
  // No successor option. Keep the draft under includeSuperseded.
  option.superseded_by = 'withdrawn'
  slot.updated_at = new Date().toISOString()
}

export function presentSlot(slot, { text, revision, versions = [], names, includeSuperseded = false, type = false }) {
  const { file, slot_id, current_source } = slot
  const range = findPassage(text || '', current_source, file)
  const stale = !!range.error
  const place = stale ? null : placeInVersions(text, range, versions, file)
  const span = place && passageSpan(text, place, file)
  const { before, after } = stale ? { before: '', after: '' } : surroundingSentences(text, place, file)
  const read = source => readable(source, file, names, { type })
  const options = []
  function baseline(option_id, kind, label, source, base_revision, created_at) {
    options.push({ option_id, kind, label, source, readable: read(source), author: null, author_name: '',
      why: '', created_at, base_revision, superseded_by: null, is_live: option_id === 'live' })
  }
  if (place) {
    baseline('live', 'live', 'In paper now', place.now, revision, slot.updated_at)
    for (const version of place.versions) {
      if (version.missing || options.some(o => o.source === version.passage)) continue
      baseline('ver:' + version.hash.slice(0, 7), 'version', version.name, version.passage, version.hash, version.date)
    }
  }
  const aliases = new Map()
  const liveOptionIds = []
  for (const stored of slot.options) {
    const source = span ? span.widen(range, stored.source) : stored.source
    if (!stored.superseded_by && place && source === place.now) liveOptionIds.push(stored.option_id)
    if (!includeSuperseded && stored.superseded_by) continue
    // A version or displaced passage can also be a writer's proposal.
    // Keep the permanent record for undo, showing the identical text once.
    const same = !stored.superseded_by && options.find(o => o.source === source && !o.superseded_by
      && (o.is_live || o.kind !== 'proposal' || stored.kind !== 'proposal'))
    if (same) {
      if (stored.author) Object.assign(same, { author: stored.author, author_name: stored.author_name, why: stored.why })
      aliases.set(stored.option_id, same.option_id)
      continue
    }
    const label = stored.kind === 'previous' ? 'Previous' : stored.author_name || 'Applied'
    options.push({ ...stored, source, readable: read(source), label, is_live: false })
  }
  const rankings = Object.values(slot.rankings).map(v => ({
    ...v, ranking: [...new Set(v.ranking.map(id => aliases.get(id) || id))],
  }))
  for (const option of options) {
    option.rankings = rankings.flatMap(({ voter_id, voter_name, ranking, note }) => {
      const rank = ranking.indexOf(option.option_id) + 1
      return rank ? [{ voter_id, voter_name, rank, note }] : []
    })
  }
  const status = slotStatusFields(slot, { text, place, range, span, liveText: place?.now ?? '', liveOptionIds })
  return {
    slot_id, file, line: span?.line ?? null, start_word: place?.start ?? null, end_word: place?.end ?? null,
    anchor_source: place?.now ?? current_source, context_before: before, context_after: after,
    context_before_readable: read(before), context_after_readable: read(after), readable: read(place?.now ?? current_source), stale, rankings,
    pending_count: status.pending_count,
    live_is_applied: status.live_is_applied,
    live_option_ids: status.live_option_ids,
    active_option_ids: status.active_option_ids,
    superseded_option_ids: status.superseded_option_ids,
    has_previous: status.has_previous,
    last_action: status.last_action,
    ...aggregate(options, rankings),
  }
}
