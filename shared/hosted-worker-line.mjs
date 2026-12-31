// How long after its agent last reported it a worker may still be called running.
export const WORKER_NEWS_MS = 30 * 60_000

// What is known of a worker another agent runs and reports (metadata.hosted_worker),
// in a few words; null for every other agent. An old report is an old report: it
// never reads as running, or as stuck.
export function hostedWorkerLine(agent, now = Date.now()) {
  const worker = agent?.metadata?.hosted_worker
  if (!worker) return null
  const minutes = Math.max(0, Math.round((now - Date.parse(worker.seen_at)) / 60_000))
  const age = !Number.isFinite(minutes) ? 'at an unknown time' : minutes < 1 ? 'just now' : minutes < 120 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`
  const state = worker.status === 'failed' ? `failed, seen ${age}` : now - Date.parse(worker.seen_at) < WORKER_NEWS_MS ? `running, seen ${age}` : `last seen ${age}`
  return { state, job: worker.job || '', link: /^https:\/\//.test(worker.link || '') ? worker.link : null }
}
