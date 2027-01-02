import fs from 'node:fs'

// What a chat that logs in through `chatLogin` never reads, whatever else its
// binding allows: what agents ran, students' work, and any project that is not
// on its binding's `chatProjects`. Such a chat belongs to an outside service and
// can be talked into passing on what it has read. A new project is not on the
// list, and without a list there are none. What somebody quoted in a message is
// a message, and stays readable.

export const isOutsideChat = binding => !!(binding?.chatSession || binding?.chatLogin)

/** Message policy mode for an outside chat binding: `'all'`, `'own'`, or
 * `'none'` (omitted or unrecognized — fail closed). Returns `null` for bindings
 * that are not outside chats. */
export function chatMessagesMode(binding) {
  if (!isOutsideChat(binding)) return null
  if (binding.chatMessages === 'all') return 'all'
  if (binding.chatMessages === 'own') return 'own'
  return 'none'
}

/** With `chatMessagesSince`, a chat that reads everybody's messages reads none
 * from before that moment. A record without a readable time is from before. */
export const beforeChatMessagesSince = (binding, timestamp) => isOutsideChat(binding) && binding.chatMessagesSince !== undefined
  && !(Date.parse(timestamp) >= Date.parse(binding.chatMessagesSince))

/** Is this project on the chat's list? */
export const listedForChat = (binding, project) => Array.isArray(binding?.chatProjects) && binding.chatProjects.includes(project)

// A project's folder holds more than the paper: working notes, what was tried,
// reviews, letters, handovers. Notes are often declared as documents of a paper's project
// too, so in a project with a TeX document only that is the paper. A project
// without one is what it declares, uploads aside. Beside those, a chat gets TeX,
// bibliographies, styles, figures, built PDFs and Lean.
const PAPER_FILE = /\.(?:tex|bib|bst|bbl|cls|sty|lean|svg|pdf|png|jpe?g)$/i
const WORKING_FOLDER = /(?:^|\/)(?:\.[^/]*|scratch|history|hand-?overs?|notes|drafts|audits?|reviews?)(?:\/|$)/i
const LETTER = /(?:^|\/)(?:[^/]*[-_ ])?(?:letters?|referees?|rebuttal)(?:[-_ .][^/]*)?$/i
const UPLOADED = /(?:^|\/)\d{13}-[^/]*$/
const stem = file => file.replace(/\.[^./]+$/, '')
export function paperFileForChat(file, documentRoots) {
  if (typeof file !== 'string' || !file) return false
  const name = file.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '')
  if (WORKING_FOLDER.test(name) || LETTER.test(name) || UPLOADED.test(name)) return false
  if (PAPER_FILE.test(name)) return true
  const roots = (Array.isArray(documentRoots) ? documentRoots : []).map(root => typeof root === 'string' ? root : root?.path).filter(Boolean)
  if (roots.some(root => /\.tex$/i.test(root))) return false
  // A page is named after the document it was rendered from.
  return roots.some(root => root === name || (/\.html$/i.test(name) && stem(root) === stem(name)))
}
/** A source file, or a rendered page by the document it came from. */
export const paperPageForChat = (page, documentRoots) => {
  const source = typeof page?.source === 'string' ? page.source : page?.source?.file
  return paperFileForChat(source || page?.file, documentRoots)
}

/** Is this project a hand-in, or the folder that holds Classroom's drafts? Every
 * hand-in is named with this prefix when it is made; the store knows the older
 * ones too. A failed lookup throws, and the caller then refuses. */
export const studentProjects = store => name => {
  const plain = String(name).normalize('NFC').toLowerCase()
  return plain.startsWith('submission-') || plain === 'classroom-drafts' || plain.includes('::student::') || !!store.submissionDocumentOwner(name)
}

// Every string a record carries beside its text.
function* strings(value) {
  if (typeof value === 'string') yield value
  else if (value && typeof value === 'object') for (const inner of Object.values(value)) yield* strings(inner)
}
const namesStudentWork = (value, studentProject) => {
  for (const text of strings(value)) {
    let plain = text
    try { plain = decodeURIComponent(text) } catch { /* not encoded */ }
    if (plain.split(/[/?&=#\s"'<>@]+/).some(part => part && studentProject(part))) return true
  }
  return false
}
// The projects a link or a record points at.
const PROJECT_LINK = /(?:\/docs\/|\/api\/projects\/|[?&]project=)([^/?&#\s"'<>)\]]+)/gi
function* projectsPointedAt(value) {
  for (const text of strings(value)) {
    for (const [, name] of text.matchAll(PROJECT_LINK)) {
      try { yield decodeURIComponent(name) } catch { yield name }
    }
  }
}
const metadataOf = event => typeof event?.metadata === 'string' ? JSON.parse(event.metadata) : event?.metadata || {}

/** Records of an agent's commands, records from before `chatMessagesSince`, and
 * finished views of a project the chat may not read. A view that does not say
 * which project it is of is withheld. */
export function withheldFromOutsideChat(event, studentProject, binding) {
  if (event.type === 'activity' || beforeChatMessagesSince(binding, event.timestamp)) return true
  const metadata = metadataOf(event)
  if (metadata.type !== 'mailbox_complete') return false
  if (metadata.mailbox_kind === 'document-view' && !listedForChat(binding, metadata.detail?.project)) return true
  return namesStudentWork(metadata, studentProject)
}
/** A file says nothing about where it came from, so it is withheld when its
 * message names a student's work anywhere, the text included, or was written in
 * or points at a project that is not on the chat's list. Withholding one too
 * many is fine here. */
export function attachmentWithheld(event, studentProject, binding) {
  if (event.type === 'activity' || beforeChatMessagesSince(binding, event.timestamp)) return true
  const metadata = metadataOf(event), said = [...strings([event.text, metadata])]
  if (metadata.context?.project && !listedForChat(binding, metadata.context.project)) return true
  for (const project of projectsPointedAt(said)) if (!listedForChat(binding, project)) return true
  return said.some(text => /submission-|classroom-drafts|(?::|%3a){2}student(?::|%3a){2}/i.test(text)) || namesStudentWork(said, studentProject)
}

/** Does this event belong to one of this connector's own conversations? */
export function isOwnConversationEvent(event, ownAgentIds) {
  if (!event || !(ownAgentIds instanceof Set) || !ownAgentIds.size) return false
  if (event.type === 'activity') return false
  if (typeof event.from === 'string' && ownAgentIds.has(event.from)) return true
  if (Array.isArray(event.recipients) && event.recipients.some(id => typeof id === 'string' && ownAgentIds.has(id))) return true
  return false
}

/** Minimal roster labels for an outside chat in `own` mode: only identity and
 * reachability status, never labels, models, projects, or dead-agent state. */
export function outsideChatRosterLabels(agent, status) {
  const labels = [agent.id, agent.friendly_name, agent.name, status]
  if (agent.human) labels.push('human')
  return labels.filter(Boolean)
}

/** Minimal roster row for an outside chat in `own` mode: only what it needs to
 * address a message to somebody. */
export function outsideChatRosterRow(agent, status) {
  return {
    id: agent.id,
    name: agent.friendly_name || agent.name || agent.id,
    human: !!agent.human,
    status,
  }
}

const excludedAgentsCache = new Map()

/** Load an owner-only list of canonical agent IDs that an outside chat may not
 * reach (one per line). Missing, symlinked, non-600, empty, or malformed files
 * throw so callers fail closed. */
export function loadExcludedAgents(filePath) {
  if (typeof filePath !== 'string' || !filePath.startsWith('/')) throw new Error('invalid chatExcludedAgentsFile')
  const stat = fs.lstatSync(filePath)
  if (!stat.isFile() || (stat.mode & 0o077)) throw new Error('chatExcludedAgentsFile must be an owner-only regular file (mode 600)')
  const cached = excludedAgentsCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.mode === stat.mode) return cached.data
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
  const ids = new Set()
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (!/^fleet:[\w-]+$/.test(line)) throw new Error('chatExcludedAgentsFile contains a malformed agent id')
    ids.add(line)
  }
  if (!ids.size) throw new Error('chatExcludedAgentsFile is empty')
  const data = { ids, mtimeMs: stat.mtimeMs }
  excludedAgentsCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, mode: stat.mode, data })
  return data
}

function eventParticipants(event) {
  const ids = new Set()
  if (typeof event?.from === 'string' && event.from) ids.add(event.from)
  if (Array.isArray(event?.recipients)) {
    for (const id of event.recipients) if (typeof id === 'string' && id) ids.add(id)
  }
  return [...ids]
}

/** Per-binding message access and send-destination policy for outside chats.
 * - `chatMessages: 'all'` preserves full Claude access (minus withheld records),
 *   and reads nothing from before `chatMessagesSince` when that is set.
 * - `chatMessages: 'own'` limits reads to this connector's own conversations and
 *   refuses sending to (or reading from) excluded agents, class/student-project
 *   agents, and newer agents registered after `chatExcludedAgentsFile` was written.
 * - Omitted `chatMessages` fails closed and refuses all messages. */
export function createChatMessagePolicy({ fleetStore, studentProject, ownAgents }) {
  async function resolveOwn(binding) {
    if (typeof ownAgents !== 'function') return new Set()
    const own = await ownAgents(binding)
    return own instanceof Set ? own : new Set()
  }

  function loadExcluded(binding) {
    return loadExcludedAgents(binding?.chatExcludedAgentsFile)
  }

  async function checkAgentForOwn(binding, agentId, { own, excluded, agent } = {}) {
    if (typeof agentId !== 'string' || !agentId) return { allowed: false, reason: 'excluded' }
    const ownSet = own ?? await resolveOwn(binding)
    if (ownSet.has(agentId)) return { allowed: true }
    let list = excluded
    if (!list) {
      try { list = loadExcluded(binding) } catch { return { allowed: false, reason: 'unavailable' } }
    }
    if (list.ids.has(agentId)) return { allowed: false, reason: 'excluded' }
    if (typeof studentProject !== 'function') return { allowed: false, reason: 'unavailable' }
    const record = agent !== undefined ? agent : await fleetStore.getAgent(agentId)
    if (!record) return { allowed: false, reason: 'excluded' }
    if (namesStudentWork([record.friendly_name, record.pretty_name, record.labels, record.metadata], studentProject)) return { allowed: false, reason: 'excluded' }
    const regMs = typeof record.registered_at === 'string' ? Date.parse(record.registered_at) : NaN
    if (!Number.isFinite(regMs) || regMs > list.mtimeMs) return { allowed: false, reason: 'newer' }
    return { allowed: true }
  }

  async function isAgentAllowedForOwn(binding, agentId, opts = {}) {
    return (await checkAgentForOwn(binding, agentId, opts)).allowed
  }

  /** From a set date on: is this record, or the one it amends, from before? An
   * amendment carries the original's text, so its own date is not enough. */
  async function beforeSince(binding, event) {
    if (binding?.chatMessagesSince === undefined) return false
    if (beforeChatMessagesSince(binding, event.timestamp)) return true
    const original = metadataOf(event).amends
    return original !== undefined && original !== null
      && beforeChatMessagesSince(binding, (await fleetStore.getEventById(Number(original)))?.timestamp)
  }

  return {
    mode: chatMessagesMode,
    beforeSince,

    /** Detailed check for whether this binding may send a message to `agentId`. */
    async checkMessageAgent(binding, agentId, cached = {}) {
      const m = chatMessagesMode(binding)
      if (m === null || m === 'all') return { allowed: true }
      if (m !== 'own') return { allowed: false, reason: 'disabled' }
      return checkAgentForOwn(binding, agentId, cached)
    },

    /** Can this binding send a message to `agentId`? */
    async canMessageAgent(binding, agentId, cached = {}) {
      return (await this.checkMessageAgent(binding, agentId, cached)).allowed
    },

    /** Preload excluded-agents list for a batch check (throws if broken). */
    loadExcludedForOwn(binding) {
      return loadExcluded(binding)
    },

    /** Can this binding read `event`? */
    async mayReadEvent(binding, event) {
      if (!event) return false
      const m = chatMessagesMode(binding)
      if (m === null) return true
      if (m === 'none') return false
      if (typeof studentProject !== 'function') return false
      if (withheldFromOutsideChat(event, studentProject, binding) || await beforeSince(binding, event)) return false
      if (m === 'all') return true
      const own = await resolveOwn(binding)
      if (!isOwnConversationEvent(event, own)) return false
      let excluded
      try { excluded = loadExcluded(binding) } catch { return false }
      for (const id of eventParticipants(event)) {
        if (!await isAgentAllowedForOwn(binding, id, { own, excluded })) return false
      }
      return true
    },

    /** Can this binding read attachments of `event`? */
    async mayReadAttachment(binding, event) {
      if (!event) return false
      const m = chatMessagesMode(binding)
      if (m === null) return true
      if (m === 'none') return false
      if (typeof studentProject !== 'function') return false
      if (attachmentWithheld(event, studentProject, binding) || await beforeSince(binding, event)) return false
      if (m === 'all') return true
      return this.mayReadEvent(binding, event)
    },

    /** Can this binding list a thread for `{ agentId, taskId }`? */
    async mayReadThreadTarget(binding, { agentId, taskId } = {}) {
      const m = chatMessagesMode(binding)
      if (m === null || m === 'all') return true
      if (m !== 'own') return false
      if (taskId !== undefined || typeof agentId !== 'string') return false
      const own = await resolveOwn(binding)
      return own.has(agentId)
    },

    /** Fetch inbox messages + accurate unread count under this binding's policy. */
    async readInbox(binding, { limit, view }) {
      const m = chatMessagesMode(binding)
      if (m === 'none') return null
      if (m !== 'own' && binding.chatMessagesSince === undefined) {
        const messages = await fleetStore.getInboxDeliveriesLimited(binding.recipientId, limit, undefined, { view })
        const unreadCount = await fleetStore.getInboxDeliveryCount(binding.recipientId)
        return { messages, unreadCount }
      }
      // In `own` mode, or from a set date on, filter out any withheld or
      // blocked-participant unread deliveries before slicing so held-back rows never leak or distort counts.
      const raw = await fleetStore.getInboxDeliveriesLimited(binding.recipientId, 200, 1_000_000, { view })
      const readable = []
      for (const row of raw) {
        if (await this.mayReadEvent(binding, row)) readable.push(row)
      }
      const ordered = view === 'recent' ? [...readable].reverse() : readable
      const page = []
      let used = 0
      for (const row of ordered) {
        if (page.length >= limit) break
        if (page.length && used + (row?.text?.length || 0) > 24000) break
        used += row?.text?.length || 0
        page.push(row)
      }
      return { messages: view === 'recent' ? page.reverse() : page, unreadCount: readable.length }
    },

    /** What this chat has unread and may read: ids and times, oldest first. */
    async readableUnread(binding) {
      if (chatMessagesMode(binding) === 'none' || !await fleetStore.getInboxDeliveryCount(binding.recipientId)) return []
      const readable = []
      for (const row of await fleetStore.getInboxDeliveriesLimited(binding.recipientId, 200, 1_000_000, { view: 'recent' })) {
        if (await this.mayReadEvent(binding, row)) readable.push({ id: Number(row.id), at: row.timestamp })
      }
      return readable
    },

    /** Unread count safe to surface in login/tool notices. */
    async countReadableUnread(binding) {
      const m = chatMessagesMode(binding)
      if (m === 'none') return 0
      if (m !== 'own' && binding.chatMessagesSince === undefined) return fleetStore.getInboxDeliveryCount(binding.recipientId)
      const result = await this.readInbox(binding, { limit: 1, view: 'default' })
      return result?.unreadCount ?? 0
    },
  }
}
