import { eventBodyMarkdown } from '../../src/fleet/thread-markdown.mjs'
import { createHash } from 'node:crypto'
import { webChatNote } from '../../shared/hosted-events-config.mjs'
import { beforeChatMessagesSince, createChatMessagePolicy, isOutsideChat, withheldFromOutsideChat } from './hosted-chat-limits.mjs'

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum })
const schema = properties => ({ type: 'object', properties, additionalProperties: false })
const revision = { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Use the preceding record window’s revision for continuation. Required when offset is greater than zero; refuses if the record changed.' }
const eventTypes = ['chat', 'amend', 'delegate', 'report', 'task_update', 'task_done', 'activity', 'login', 'register', 'lifecycle']
const ownEventTypes = eventTypes.filter(type => type !== 'activity')
export const HOSTED_FLEET_READ_TOOLS = [
  { name: 'search', description: 'Search canonical fleet events involving one canonical agent within existing fleetRead access. Uses the local search engine’s default chat/delegation/report/task event types; excludes session files and document corpora. Read full matches with thread(message_id).',
    inputSchema: { ...schema({ query: { type: 'string', minLength: 2, maxLength: 500 }, agent_id: { type: 'string', pattern: '^fleet:[\\w-]+$' }, limit: integer(1, 50) }), required: ['query', 'agent_id'] }, annotations },
  { name: 'tasks', description: 'Read authoritative current fleet task ownership/status without updating presence or read state. List active tasks with cursor pagination, or read one complete task as a JSON text window using task_id and offset. Task status is not proof of completed work.',
    inputSchema: schema({ task_id: { type: 'string', maxLength: 200 }, cursor: { type: 'string', maxLength: 2048 }, limit: integer(1, 50), offset: integer(0, Number.MAX_SAFE_INTEGER), revision }), annotations },
  { name: 'thread', description: 'Read canonical history and recorded tool activity. Select exactly one canonical agent_id (all traffic involving that agent, not a two-party conversation), task_id (events attached to that task), or message_id. Pages select newest event IDs and display in ascending ID order; continue older history with next_before_id. This is insertion order; backfilled timestamps may differ. Message reads return complete JSON text in windows, including recorded tool input/result. Missing recorded results are not proof that a tool succeeded.',
    inputSchema: schema({ agent_id: { type: 'string', pattern: '^fleet:[\\w-]+$' }, task_id: { type: 'string', maxLength: 200 }, message_id: integer(1, Number.MAX_SAFE_INTEGER), before_id: integer(1, Number.MAX_SAFE_INTEGER), limit: integer(1, 50), types: { type: 'array', minItems: 1, maxItems: eventTypes.length, uniqueItems: true, items: { type: 'string', enum: eventTypes } }, offset: integer(0, Number.MAX_SAFE_INTEGER), revision }), annotations },
]
const OWN_THREAD_TOOL = {
  name: 'thread',
  description: 'Read canonical history for one of this connector\'s own chat agents, or one message from those conversations. Select exactly one canonical agent_id (an agent enrolled by this connector) or message_id. Pages select newest event IDs and display in ascending ID order; continue older history with next_before_id.',
  inputSchema: schema({ agent_id: { type: 'string', pattern: '^fleet:[\\w-]+$' }, message_id: integer(1, Number.MAX_SAFE_INTEGER), before_id: integer(1, Number.MAX_SAFE_INTEGER), limit: integer(1, 50), types: { type: 'array', minItems: 1, maxItems: ownEventTypes.length, uniqueItems: true, items: { type: 'string', enum: ownEventTypes } }, offset: integer(0, Number.MAX_SAFE_INTEGER), revision }),
  annotations,
}
const keys = new Map(HOSTED_FLEET_READ_TOOLS.map(tool => [tool.name, Object.keys(tool.inputSchema.properties)]))
const WINDOW = 24000, PREVIEW = 1600
const RESUME_TASKS = 5, RESUME_PEOPLE = 3, RESUME_MESSAGES = 10
function invalid(message) { throw Object.assign(new Error(message), { code: -32602, status: 400 }) }
const tooOld = binding => `This chat reads only what was said from ${binding.chatMessagesSince} on`
function metadata(value) { return typeof value === 'string' ? JSON.parse(value) : value || {} }
function window(record, offset = 0, expectedRevision) {
  const text = JSON.stringify(record)
  const revision = createHash('sha256').update(text).digest('hex')
  if (offset > 0 && !expectedRevision) invalid('Continuation requires the previous window revision')
  if (expectedRevision !== undefined && expectedRevision !== revision) invalid(`Record changed: requested revision ${expectedRevision}, observed revision ${revision}; restart at offset 0`)
  if (offset > text.length) invalid('offset exceeds record length')
  const end = Math.min(text.length, offset + WINDOW)
  return { id: record.id, revision, encoding: 'json', content: text.slice(offset, end), offset, total_chars: text.length, next_offset: end < text.length ? end : null }
}
const noted = event => webChatNote(event.from) ? { tlda_note: webChatNote(event.from) } : {}
function preview(text) {
  const value = String(text || '')
  return { text: value.slice(0, PREVIEW), text_truncated: value.length > PREVIEW }
}

// The one fleetRead gate: a binding that has it may read any fleet event
// through thread or search. The hosted attachment tool asks the same question.
export const hostedFleetReadAllowed = binding => binding?.fleetRead === true

export function createHostedFleetReader({ fleetStore, fleetSearchStore, studentProject, chatPolicy, now = Date.now }) {
  const policy = chatPolicy || createChatMessagePolicy({ fleetStore, studentProject })
  function historyWorker() {
    if (!fleetSearchStore) throw new Error('Hosted history/search unavailable: the isolated search worker was not configured')
    return fleetSearchStore
  }
  async function tool(binding, name, args = {}) {
    if (!hostedFleetReadAllowed(binding)) invalid('Fleet read access is not configured for this binding')
    if (!keys.has(name) || !args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !keys.get(name).includes(key))) invalid('Invalid fleet read arguments')
    const limit = args.limit ?? 20
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) invalid('limit must be between 1 and 50')
    if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) invalid('Invalid offset')
    if (args.revision !== undefined && (typeof args.revision !== 'string' || !/^[a-f0-9]{64}$/.test(args.revision))) invalid('Invalid revision')
    if (args.task_id !== undefined && (typeof args.task_id !== 'string' || !args.task_id || args.task_id.length > 200)) invalid('Invalid task_id')
    const observed_at = new Date(now()).toISOString()
    const outside = isOutsideChat(binding)
    const mode = policy.mode(binding)
    if (mode === 'none') invalid('Messages are not enabled for this chat binding')
    if (outside && typeof studentProject !== 'function') invalid('This server cannot tell which records are students\' work, so a chat may read none')
    const withheld = event => outside && withheldFromOutsideChat(event, studentProject, binding)
    const readableTypes = outside ? ownEventTypes : eventTypes
    if (name === 'search') {
      if (mode === 'own') invalid('Search is not readable from a chat: only this connector\'s own conversations are readable')
      if (typeof args.query !== 'string' || args.query.length < 2 || args.query.length > 500 || typeof args.agent_id !== 'string' || !/^fleet:[\w-]+$/.test(args.agent_id)) invalid('Search requires query and canonical agent_id')
      const since = outside && binding.chatMessagesSince ? new Date(binding.chatMessagesSince).toISOString() : undefined
      const rows = await historyWorker().searchAll(args.query, { agent: args.agent_id, eventOnly: true, limit, ...(since ? { since } : {}),
        _requestContext: { source: 'hosted-fleet', tool: name, agent: args.agent_id, queryLength: args.query.length, limit } })
        .catch(error => { if (/filter parse error|fts5/i.test(error?.message)) invalid('Search query could not be parsed; use plain words'); throw error })
      // Recheck the returned identity boundary before releasing snippets; no
      // local session corpus or search-derived reference can expand this scope.
      // Search rows carry no metadata, so each is judged by its own record.
      const kept = outside ? (await Promise.all(rows.map(async row => {
        const event = row.source === 'fleet' && await fleetStore.getEventById(row.id)
        return event && !withheld(event) && !await policy.beforeSince(binding, event) ? row : null
      }))).filter(Boolean) : rows
      return { observed_at, results: kept.filter(row => row.source === 'fleet' && (row.from === args.agent_id || row.agentId === args.agent_id || row.recipients?.includes(args.agent_id)))
        .map(row => ({ id: row.id, type: row.type, timestamp: row.timestamp, ...noted(row), ...preview(row.text), detail: { message_id: row.id } })) }
    }
    if (name === 'tasks') {
      if (mode === 'own') invalid('Tasks are not readable from a chat: only this connector\'s own conversations are readable')
      if (args.task_id !== undefined) {
        if (args.cursor !== undefined || args.limit !== undefined) invalid('Task detail accepts only task_id and offset')
        const task = await fleetStore.getTask(args.task_id)
        if (!task) invalid('Task not found')
        if (beforeChatMessagesSince(binding, task.delegated_at)) invalid(tooOld(binding))
        return { observed_at, task: window(task, args.offset, args.revision) }
      }
      if (args.offset !== undefined || args.revision !== undefined) invalid('offset/revision require task_id')
      if (args.cursor !== undefined && (typeof args.cursor !== 'string' || !args.cursor || args.cursor.length > 2048)) invalid('Invalid tasks cursor')
      let page
      try { page = await fleetStore.getActiveTasksPage({ limit, cursor: args.cursor }) }
      catch (error) { if (error.code === 'INVALID_CURSOR') invalid('Invalid tasks cursor'); throw error }
      // Newest first, so the first task from before the chat's date ends the list.
      const tasks = page.tasks.filter(task => !beforeChatMessagesSince(binding, task.delegated_at))
      const ended = tasks.length < page.tasks.length
      return { observed_at, tasks: tasks.map(task => ({ id: task.id, agent: task.agent, delegated_by: task.delegated_by,
        description: preview(task.description), status: task.status, delegated_at: task.delegated_at, updated_at: task.updated_at,
        last_checked: task.last_checked, blocked: !!task.blockedBy?.length, detail: { task_id: task.id } })),
      ...(outside && binding.chatMessagesSince ? { reads_only_from: binding.chatMessagesSince } : { total: await fleetStore.getActiveTaskCount() }),
      next_cursor: ended ? null : page.nextCursor, has_more: !ended && !!page.nextCursor }
    }
    if (['agent_id', 'task_id', 'message_id'].filter(key => args[key] !== undefined).length !== 1) invalid('Select exactly one agent_id, task_id, or message_id')
    if (args.message_id !== undefined) {
      if (!Number.isSafeInteger(args.message_id) || args.message_id < 1 || args.before_id !== undefined || args.limit !== undefined || args.types !== undefined) invalid('Message detail accepts only message_id and offset')
      const event = await fleetStore.getEventById(args.message_id)
      if (mode === 'own') {
        if (!event || !await policy.mayReadEvent(binding, event)) invalid('This record is not readable from a chat: only this connector\'s own conversations are readable')
      } else {
        if (!event) invalid('Message not found')
        if (await policy.beforeSince(binding, event)) invalid(tooOld(binding))
        if (withheld(event)) invalid('This record is not readable from a chat: it holds what an agent ran, or a student\'s work')
      }
      return { observed_at, ...noted(event), event: window(event, args.offset, args.revision) }
    }
    if (args.offset !== undefined || args.revision !== undefined) invalid('offset/revision require message_id')
    if (args.agent_id !== undefined && (typeof args.agent_id !== 'string' || !/^fleet:[\w-]+$/.test(args.agent_id))) invalid('agent_id must be a canonical fleet ID')
    if (args.before_id !== undefined && (!Number.isSafeInteger(args.before_id) || args.before_id < 1)) invalid('Invalid before_id')
    if (args.types !== undefined && (!Array.isArray(args.types) || !args.types.length || args.types.length > eventTypes.length || new Set(args.types).size !== args.types.length || args.types.some(type => !eventTypes.includes(type)))) invalid('Invalid event types')
    if (args.types?.some(type => !readableTypes.includes(type))) invalid('A chat cannot read activity: it holds what agents ran')
    if (mode === 'own' && !await policy.mayReadThreadTarget(binding, { agentId: args.agent_id, taskId: args.task_id })) {
      invalid('This thread is not readable from a chat: only this connector\'s own conversations are readable')
    }
    if (args.agent_id !== undefined && !await fleetStore.getAgent(args.agent_id)) invalid('Agent not found')
    if (args.task_id !== undefined && !await fleetStore.getTask(args.task_id)) invalid('Task not found')
    // History scans belong with search, not on the worker that persists and
    // delivers messages. A slow history page must not hold every inbox behind it.
    const rows = await historyWorker().getFleetEventsPage({ agent: args.agent_id, taskId: args.task_id, beforeId: args.before_id, limit: limit + 1, types: args.types || readableTypes,
      _requestContext: { source: 'hosted-fleet', tool: name, agent: args.agent_id, taskId: args.task_id, beforeId: args.before_id, limit, types: args.types || readableTypes } })
    const selected = rows.slice(0, limit)
    const oldest = selected.at(-1)
    const ordered = selected.reverse()
    const visible = mode === 'own'
      ? (await Promise.all(ordered.map(async event => (await policy.mayReadEvent(binding, event)) ? event : null))).filter(Boolean)
      : (await Promise.all(ordered.map(async event => withheld(event) || await policy.beforeSince(binding, event) ? null : event))).filter(Boolean)
    return { observed_at, order: 'newest IDs selected, ascending ID display', has_more: rows.length > limit,
      next_before_id: rows.length > limit ? oldest.id : null,
      ...(outside && binding.chatMessagesSince ? { reads_only_from: binding.chatMessagesSince } : {}),
      messages: visible.map(event => ({ id: event.id, type: event.type, timestamp: event.timestamp, from: event.from, ...noted(event),
        recipients: event.recipients.slice(0, 20), recipient_count: event.recipients.length, recipients_truncated: event.recipients.length > 20,
        agent_id: event.agent_id, task_id: event.task_id, ...preview(eventBodyMarkdown({ ...event, metadata: metadata(event.metadata) }, { limits: { arg: 600, result: 600 }, full: false })),
        detail: { message_id: event.id } })) }
  }
  // What a chat that starts afresh needs to go on: its open tasks, and the last
  // messages with each person whose mail waits for it. The same records it could
  // read with `tasks` and `thread`; the waiting mail itself stays in `inbox`.
  async function resume(binding) {
    if (!hostedFleetReadAllowed(binding) || policy.mode(binding) === 'none') return null
    let room = WINDOW
    const take = (text, most) => {
      const whole = String(text || ''), kept = whole.slice(0, Math.max(0, Math.min(most, room)))
      room -= kept.length
      return { text: kept, ...(kept.length < whole.length ? { text_truncated: true } : {}) }
    }
    // Like the `tasks` tool, which a chat that reads only its own conversations has not got.
    const mayReadTasks = !isOutsideChat(binding) || (policy.mode(binding) === 'all' && typeof studentProject === 'function')
    const tasks = (mayReadTasks ? await fleetStore.getActiveTasksByAgentLimited(binding.recipientId, RESUME_TASKS) : [])
      .filter(task => !beforeChatMessagesSince(binding, task.delegated_at))
      .map(task => ({ id: task.id, delegated_by: task.delegated_by, delegated_at: task.delegated_at, status: task.status,
        ...take([task.description, task.message !== task.description && task.message, ...(task.success_criteria || []).map(line => `- ${line}`)].filter(Boolean).join('\n'), WINDOW / 2 / RESUME_TASKS) }))
    const { messages: unread } = await policy.readInbox(binding, { limit: 100, view: 'recent' })
    const people = [...new Set(unread.map(row => row.from).reverse())].filter(id => id && id !== binding.recipientId).slice(0, RESUME_PEOPLE)
    const waiting = new Set(unread.map(row => row.id)), types = ['chat', 'amend', 'delegate', 'report']
    const rows = people.length ? await historyWorker().getFleetEventsPage({ agent: binding.recipientId, limit: 101, types,
      _requestContext: { source: 'hosted-fleet', tool: 'reattach', agent: binding.recipientId, limit: 101, types } }) : []
    const kept = new Map(people.map(id => [id, []]))
    // Newest first, so what does not fit is the oldest.
    for (const event of rows) {
      const person = people.find(id => event.from === id || (event.from === binding.recipientId && event.recipients.includes(id)))
      if (!person || waiting.has(event.id) || room <= 0 || kept.get(person).length >= RESUME_MESSAGES || !await policy.mayReadEvent(binding, event)) continue
      kept.get(person).unshift({ id: event.id, type: event.type, timestamp: event.timestamp, from: event.from, ...noted(event),
        ...take(eventBodyMarkdown({ ...event, metadata: metadata(event.metadata) }, { limits: { arg: 600, result: 600 }, full: false }), WINDOW / 4) })
    }
    return { ...(mayReadTasks ? { open_tasks: tasks } : {}), earlier_messages: people.map(id => ({ with: id, messages: kept.get(id) })).filter(row => row.messages.length),
      note: 'New mail is in inbox. A text marked text_truncated is complete in thread({message_id}) or tasks({task_id}), and older messages are in thread({agent_id}).' }
  }
  return { tool, resume, tools: binding => {
    if (!hostedFleetReadAllowed(binding)) return []
    const mode = policy.mode(binding)
    if (mode === 'none') return []
    if (mode === 'own') return [OWN_THREAD_TOOL]
    return HOSTED_FLEET_READ_TOOLS
  } }
}
