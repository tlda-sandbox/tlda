import { createHash } from 'node:crypto'
import { sanitizeNativeSubagentNamePart } from './native-subagent-notifications.mjs'

// The workers a hosted agent runs for itself, as it reports them: rows under it
// (`parent_agent_id`), folded like any harness subagent. They cannot be woken or
// started from here, so mail to one goes to the agent that runs it
// (`hostedWorkerOwner`).
//
// A report is what that agent saw at one moment. `metadata.hosted_worker.seen_at`
// keeps it, and nothing here calls a worker running or stuck on its own.

export const WORKERS_TOOL = {
  name: 'report_workers',
  description: 'Show the workers you run in TLDA, under your own name. Report one when it starts and when it ends, and your whole list with complete: true whenever you wake; a running worker missing from a complete list is recorded as finished. Repeating a report is harmless. Messages addressed to a worker come to you. Never put private text in a name or job.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['workers'],
    properties: {
      workers: { type: 'array', maxItems: 100, items: {
        type: 'object', additionalProperties: false, required: ['id', 'started_at', 'name', 'status'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 200, description: 'Your own identifier for this worker.' },
          started_at: { type: 'string', maxLength: 40, description: 'When it started, an ISO time. With id it names this one worker, so give exactly the same value in every report of it.' },
          name: { type: 'string', minLength: 1, maxLength: 60, description: 'Short name for its job, e.g. audit-deterministic.' },
          status: { type: 'string', enum: ['running', 'finished', 'failed'], description: 'What you last saw. A failed worker stays listed until you report it finished.' },
          job: { type: 'string', maxLength: 300, description: 'The assignment in one line.' },
          link: { type: 'string', maxLength: 500, description: 'Only for a work thread a person can open: its https address.' },
        } } },
      complete: { type: 'boolean', description: 'True when this is every worker you have now.' },
    },
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}

export const hostedWorkerOwner = agent => agent?.metadata?.hosted_worker ? agent.parent_agent_id || null : null

const refuse = message => Object.assign(new Error(message), { code: -32602 })
// An id can come back for a later worker, so its start time is part of who it is.
const workerAgentId = (parentId, { id, started_at }) => `fleet:${createHash('sha256').update(`tlda-hosted-worker:${parentId}:${id}:${Date.parse(started_at)}`).digest('hex').slice(0, 8)}`
const line = text => String(text).replace(/\s+/g, ' ').trim()

function validate(args) {
  const { workers, complete, ...extra } = args || {}
  if (Object.keys(extra).length || !Array.isArray(workers) || workers.length > 100 || (complete !== undefined && typeof complete !== 'boolean')) {
    throw refuse('report_workers takes workers, a list of at most 100, and complete, true or false')
  }
  const properties = WORKERS_TOOL.inputSchema.properties.workers.items.properties
  const ids = new Set()
  for (const worker of workers) {
    if (!worker || typeof worker !== 'object') throw refuse('each worker is an object with id, name and status')
    for (const [key, value] of Object.entries(worker)) {
      const { maxLength, enum: allowed } = properties[key] || {}
      if (!properties[key] || typeof value !== 'string' || value.length > maxLength || (allowed && !allowed.includes(value))) throw refuse(`worker ${key} is not valid`)
    }
    if (!worker.id?.trim() || !worker.name?.trim() || !worker.status || Number.isNaN(Date.parse(worker.started_at))) throw refuse('each worker needs an id, a started_at time, a name and a status')
    if (worker.link !== undefined && !/^https:\/\/[^\s]+$/.test(worker.link)) throw refuse('a worker link must be an https address')
    const key = JSON.stringify([worker.id, Date.parse(worker.started_at)])
    if (ids.has(key)) throw refuse(`worker ${worker.id} is listed twice`)
    ids.add(key)
  }
  return { workers, complete: complete === true }
}

export function createHostedWorkers({ fleetStore, retire, changed = () => {}, now = () => new Date() }) {
  return async function report(parentId, args) {
    const { workers, complete } = validate(args)
    const parent = await fleetStore.getAgent(parentId)
    if (!parent || parent.dead) throw refuse(`${parentId} is not a living agent`)
    const at = now().toISOString()
    const known = new Map((await fleetStore.getHostedWorkers(parentId)).map(row => [row.id, row]))
    const result = []

    async function finish(row) {
      await fleetStore.updateAgentMeta(row.id, { hosted_worker: { ...row.metadata.hosted_worker, status: 'finished', seen_at: at } })
      await retire(row.id, 'hosted-worker-finished')
    }
    for (const worker of workers) {
      const agentId = workerAgentId(parentId, worker)
      const row = known.get(agentId)
      const said = { id: worker.id, status: worker.status, seen_at: at, started_at: new Date(worker.started_at).toISOString(),
        ...(worker.job?.trim() && { job: line(worker.job) }), ...(worker.link && { link: worker.link }) }
      // One already finished stays finished, whatever a late report says.
      if (row?.dead) { result.push({ id: worker.id, name: row.friendly_name, status: 'finished' }); continue }
      if (!row && worker.status === 'finished') { result.push({ id: worker.id, status: 'finished', recorded: false }); continue }
      if (!row) {
        const name = await fleetStore.allocateFreshFriendlyName(`${parent.friendly_name || parent.id}:${sanitizeNativeSubagentNamePart(worker.name)}`, { excludeId: agentId })
        await fleetStore.upsertAgent({ id: agentId, parent_agent_id: parentId, friendly_name: name, labels: [], registered_at: at, last_seen: at,
          dead: false, human: false, is_manager: false, metadata: { native_subagent: true, hosted_worker: said } })
        result.push({ id: worker.id, name, status: worker.status })
      } else {
        await fleetStore.updateAgentMeta(agentId, { hosted_worker: { ...row.metadata.hosted_worker, ...said } })
        if (worker.status === 'finished') await finish({ ...row, metadata: { hosted_worker: { ...row.metadata.hosted_worker, ...said } } })
        result.push({ id: worker.id, name: row.friendly_name, status: worker.status })
      }
      await changed(agentId)
    }
    if (complete) {
      const listed = new Set(workers.map(worker => workerAgentId(parentId, worker)))
      for (const row of known.values()) {
        if (row.dead || listed.has(row.id) || row.metadata.hosted_worker.status !== 'running') continue
        await finish(row)
        await changed(row.id)
        result.push({ id: row.metadata.hosted_worker.id, name: row.friendly_name, status: 'finished' })
      }
    }
    return { workers: result }
  }
}
