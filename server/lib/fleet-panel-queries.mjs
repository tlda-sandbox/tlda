import { isActualFleetActivity } from '../../shared/fleet-event-activity.mjs'

const badRequest = message => Object.assign(new Error(message), { status: 400 })

const newYorkDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York' })
const dayNumber = timestamp => Date.parse(newYorkDate.format(new Date(timestamp))) / 86400000

// Copies sent to observers are delivery records. Use the original address
// when the sender supplied it, falling back to recipient rows on old mail.
const addressed = `coalesce(json_extract(e.metadata, '$.addressed_to'),
  (SELECT json_group_array(agent_id) FROM recipients WHERE event_id = e.id))`

/** Only messages the reader wrote to one person count. A day with three
 * messages counts twice as much as a day with one, and halves in two days. */
export function friendsOf(db, reader, hasFromTypeIndex) {
  const index = hasFromTypeIndex ? 'idx_events_from_type_ts' : 'idx_events_from'
  // Bound the index walk just as for recent correspondents. Do not fan
  // broadcasts out into a separate score for every member.
  const sent = db.prepare(`
    WITH recent AS MATERIALIZED (
      SELECT e.id, e.timestamp, e.type, ${addressed} AS targets FROM events e INDEXED BY ${index}
      WHERE from_id = ? ${hasFromTypeIndex ? "AND type = 'chat'" : ''}
      ORDER BY timestamp DESC LIMIT 10000
    )
    SELECT a.id AS agentId, e.timestamp
    FROM recent e CROSS JOIN agents a ON a.id = json_extract(e.targets, '$[0]')
    WHERE e.type = 'chat' AND a.dead = 0 AND a.id NOT IN (?, 'fleet:tlda')
      AND json_array_length(e.targets) = 1
    ORDER BY e.timestamp DESC, e.id DESC
  `).iterate(reader, reader)
  const counts = new Map()
  // All scores have the same decay between the newest message and now.
  let newest
  for (const { agentId, timestamp } of sent) {
    const day = dayNumber(timestamp)
    newest ??= day
    if (!counts.has(agentId)) counts.set(agentId, new Map())
    const days = counts.get(agentId)
    days.set(day, (days.get(day) ?? 0) + 1)
  }
  return [...counts].map(([agentId, days]) => {
    let score = 0
    for (const [day, n] of days) score += Math.log2(1 + n) * 0.5 ** ((newest - day) / 2)
    return { agentId, score }
  }).sort((a, b) => b.score - a.score).slice(0, 30).map(({ agentId }) => ({ agentId }))
}

/** The chat subscription carries live changes, but its first page can end
 * before the latest message from somebody who rarely writes. Only their
 * last exchange matters. An answer or a read latest message clears the dot. */
export function roomyInbox(db, reader, hasFromTypeIndex) {
  const { since } = db.prepare("SELECT ran_at AS since FROM store_migrations WHERE name = 'roomy-inbox-tabs'").get()
  const index = hasFromTypeIndex ? 'idx_events_from_type_ts' : 'idx_events_from'
  const rows = db.prepare(`
    WITH unread AS (
      SELECT e.from_id AS partner, e.id, e.timestamp,
        row_number() OVER (PARTITION BY e.from_id ORDER BY e.timestamp DESC, e.id DESC) AS pos
      FROM recipients r INDEXED BY idx_recipients_unread_agent_ts CROSS JOIN events e ON e.id = r.event_id
      WHERE r.agent_id = @reader AND r.read = 0 AND r.timestamp >= @since
        AND e.type = 'chat' AND e.from_id <> @reader
        AND EXISTS (SELECT 1 FROM json_each(${addressed}) WHERE value = @reader)
    ), latest AS MATERIALIZED (
      SELECT * FROM unread u WHERE pos = 1 AND NOT EXISTS (
        SELECT 1 FROM events e INDEXED BY ${index}
        WHERE e.from_id = u.partner AND e.type = 'chat'
          AND (e.timestamp, e.id) > (u.timestamp, u.id)
          AND EXISTS (SELECT 1 FROM json_each(${addressed}) WHERE value = @reader)
      )
    ), answered AS (
      SELECT DISTINCT target.value AS partner
      FROM events e INDEXED BY ${index} CROSS JOIN json_each(${addressed}) target
      CROSS JOIN latest l ON l.partner = target.value
      WHERE e.from_id = @reader AND e.type = 'chat'
        AND e.timestamp >= (SELECT min(timestamp) FROM latest)
        AND (e.timestamp, e.id) > (l.timestamp, l.id)
    )
    SELECT r.partner AS agentId, r.timestamp, r.id, substr(e.text, 1, 240) AS text
    FROM latest r CROSS JOIN events e ON e.id = r.id
    WHERE r.partner NOT IN (SELECT partner FROM answered)
    ORDER BY r.timestamp DESC, r.id DESC
  `).all({ reader, since })
  // A question starts read. It may predate the tabs and the reader's
  // history page. Look for the most recent prompt, then check whether the
  // agent has resumed, including work outside the reader's subscriptions.
  const waiting = db.prepare(`
    WITH addressedPrompts AS (
      SELECT e.id, row_number() OVER (PARTITION BY e.from_id ORDER BY e.timestamp DESC, e.id DESC) AS pos
      FROM events e INDEXED BY idx_events_type
      CROSS JOIN recipients r ON r.event_id = e.id AND r.agent_id = @reader
      WHERE e.type = 'terminal_attention' AND json_extract(e.metadata, '$.reviewedAction') IS NULL
        AND EXISTS (SELECT 1 FROM json_each(${addressed}) WHERE value = @reader)
    )
    SELECT q.id, 'terminal_attention' AS type, q.from_id AS "from", q.timestamp,
      coalesce(json_extract(q.metadata, '$.reason'), q.text) AS _reason,
      json_extract(q.metadata, '$.snippet') AS _snippet
    FROM addressedPrompts p CROSS JOIN events q ON q.id = p.id
    WHERE p.pos = 1 AND json_extract(q.metadata, '$.approvedAt') IS NULL
      AND json_extract(q.metadata, '$.rejectedAt') IS NULL
      AND json_extract(q.metadata, '$.resumedAt') IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM events later INDEXED BY ${index}
        WHERE later.from_id = q.from_id AND later.timestamp >= q.timestamp
          AND later.type IN ('activity', 'chat', 'report', 'task_done', 'delegate')
      )
    ORDER BY q.timestamp
  `).all({ reader })
  return { since, rows, waiting }
}

/** A small candidate set, already narrowed by the caller's roster filter. */
export function chatCounterpartsForCandidates(db, humanId, candidateIds, hasFromTypeIndex) {
  if (typeof humanId !== 'string' || !humanId) throw badRequest('humanId is required')
  if (!Array.isArray(candidateIds) || candidateIds.some(id => typeof id !== 'string' || !id)) throw badRequest('candidateIds must be agent IDs')
  const ids = [...new Set(candidateIds)].filter(id => id !== humanId)
  if (ids.length > 10) throw badRequest('At most 10 chat counterpart candidates per store call')
  if (!ids.length) return []
  // On older populated stores this optional index has not been built. The
  // baseline sender index preserves semantics; it may examine more records.
  const index = hasFromTypeIndex ? 'idx_events_from_type_ts' : 'idx_events_from'
  const incoming = db.prepare(`SELECT 1 FROM events e INDEXED BY ${index}
    WHERE e.from_id = ? AND e.type = 'chat'
      AND EXISTS (SELECT 1 FROM recipients r WHERE r.event_id = e.id AND r.agent_id = ?)
    LIMIT 1`)
  const outgoing = db.prepare(`SELECT 1 FROM recipients r INDEXED BY idx_recipients_agent_ts
    CROSS JOIN events e ON e.id = r.event_id
    WHERE r.agent_id = ? AND e.type = 'chat' AND e.from_id = ? LIMIT 1`)
  // Incoming is the cheaper measured direction. A positive result avoids the
  // outgoing probe. A miss can still walk that participant's history: the
  // caller must yield between small candidate batches, not assume a time cap.
  return ids.filter(id => incoming.get(id, humanId) || outgoing.get(id, humanId))
}

/** One bounded raw history page; never serialize event bodies out of the store. */
export function agentActivityPage(db, agentId, { since = null, until = null, cursor = null, limit = 250 } = {}) {
  if (typeof agentId !== 'string' || !agentId) throw badRequest('agentId is required')
  if (!Number.isInteger(limit) || limit < 1 || limit > 250) throw badRequest('activity limit must be between 1 and 250')
  const canonicalDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
  if (until !== null && !canonicalDate(until) || since !== null && !canonicalDate(since) || since !== null && until !== null && since > until) throw badRequest('activity interval must contain ordered canonical UTC dates')
  if (cursor && (!canonicalDate(cursor.timestamp) || until !== null && cursor.timestamp > until || since !== null && cursor.timestamp < since || !Number.isSafeInteger(cursor.id) || cursor.id < 1)) throw badRequest('invalid activity cursor')
  let rows
  if (!cursor) {
    rows = db.prepare(`SELECT id, timestamp, type, metadata, text FROM events INDEXED BY idx_events_from
      WHERE from_id = ? AND timestamp >= ? AND timestamp <= ?
      ORDER BY timestamp DESC, id ASC LIMIT ?`).all(agentId, since || '', until || '\uffff', limit)
  } else {
    // idx_events_from ends in timestamp DESC, then implicit rowid ASC. Seek
    // ties separately so a large equal-timestamp group is never rescanned.
    rows = db.prepare(`SELECT id, timestamp, type, metadata, text FROM events INDEXED BY idx_events_from
      WHERE from_id = ? AND timestamp = ? AND id > ? ORDER BY id ASC LIMIT ?`)
      .all(agentId, cursor.timestamp, cursor.id, limit)
    if (rows.length < limit) rows.push(...db.prepare(`SELECT id, timestamp, type, metadata, text FROM events INDEXED BY idx_events_from
      WHERE from_id = ? AND timestamp >= ? AND timestamp < ?
      ORDER BY timestamp DESC, id ASC LIMIT ?`).all(agentId, since || '', cursor.timestamp, limit - rows.length))
  }
  // Decode the storage JSON first. The writer's shared predicate then handles
  // legacy metadata that was itself a string before persistence.
  const match = rows.find(row => {
    let metadata
    try { metadata = row.metadata ? JSON.parse(row.metadata) : null } catch { metadata = null }
    return isActualFleetActivity(row.type, metadata, row.text, agentId)
  })
  const tail = rows.at(-1)
  return {
    matched: Boolean(match),
    matchedAt: match?.timestamp || null,
    nextCursor: !match && rows.length === limit ? { timestamp: tail.timestamp, id: tail.id } : null,
    rawRows: rows.length,
  }
}
