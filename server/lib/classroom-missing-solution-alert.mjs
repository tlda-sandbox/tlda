import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ResilientWS } from '../../shared/fleet-transport.mjs'
import { resolveContainedPath } from './path-containment.mjs'
import { solutionsOpenAt } from './classroom-solution-opening.mjs'

export const MISSING_SOLUTION_RECIPIENT = 'fleet:cb0ec7c2'

const outputPage = file => String(file || '').replace(/^(?:app\/book|static\/book|app|static|_book)\//, '')

/**
 * Whether an assignment's recorded solution page actually exists on disk
 * under the server's private document root. Read directly from the filesystem
 * so removing or placing files is observed without a second registry.
 */
export function solutionPageExists(assignment, projectDir) {
  const docKey = String(assignment?.solutionsDocKey || '').trim()
  const bookPageFile = String(assignment?.bookPageFile || '').trim()
  if (!docKey || !bookPageFile || typeof projectDir !== 'function') return false
  let outputRoot
  try { outputRoot = join(projectDir(docKey), 'output') } catch { return false }
  const target = outputPage(bookPageFile)
  if (!target || target.startsWith('/') || target.split('/').includes('..')) return false
  const pageInfoPath = join(outputRoot, 'page-info.json')
  let fileToCheck = target
  if (existsSync(pageInfoPath)) {
    try {
      const pages = JSON.parse(readFileSync(pageInfoPath, 'utf8'))
      if (!Array.isArray(pages)) return false
      const matched = pages.find(page => {
        if (!page?.file) return false
        if (outputPage(page.file) === target) return true
        const sourcePage = page.source?.file?.replace(/\.solutions\.qmd$/i, '.qmd').replace(/\.(?:qmd|md|markdown|ipynb)$/i, '.html')
        return Boolean((page.variant === 'solutions' || /\.solutions\.qmd$/i.test(page.source?.file || ''))
          && sourcePage && outputPage(sourcePage) === target)
      })
      if (!matched) return false
      fileToCheck = matched.file
    } catch { return false }
  }
  try {
    const resolved = resolveContainedPath(outputRoot, fileToCheck)
    return statSync(resolved).isFile()
  } catch { return false }
}

/**
 * Send one fleet chat message over the fleet server's `/ws/fleet` WebSocket.
 * Uses `_tempId` so retries are also idempotent on the fleet server side.
 */
export function sendFleetChatMessage({ fleetUrl, token = null, from = 'fleet:tlda', to = MISSING_SOLUTION_RECIPIENT, message, tempId = null, metadata = null, timeoutMs = 10_000 }) {
  if (!fleetUrl) return Promise.resolve(false)
  const wsUrl = `${String(fleetUrl).replace(/^http/i, 'ws').replace(/\/+$/, '')}/ws/fleet`
  const id = `classroom-alert-${randomUUID()}`
  return new Promise((resolve, reject) => {
    let settled = false
    let sent = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      transport.close()
      if (err) reject(err)
      else resolve(value)
    }
    const transport = new ResilientWS({
      url: () => wsUrl,
      ...(token ? { headers: () => ({ authorization: `Bearer ${token}` }) } : {}),
      label: 'classroom-missing-solution-alert',
      connectAttemptTimeoutMs: timeoutMs,
      log: () => {},
      onOpen: () => {
        if (settled || sent) return
        sent = true
        const ok = transport.send({
          id,
          type: 'chat',
          from,
          to,
          message,
          ...(tempId ? { _tempId: tempId } : {}),
          ...(metadata ? { metadata } : {}),
        })
        if (!ok) finish(new Error('Fleet chat alert could not send on open socket'))
      },
      onMessage: frame => {
        if (frame?.id !== id) return
        if (frame.error) finish(new Error(typeof frame.error === 'string' ? frame.error : frame.error.message || 'Fleet chat rejected'))
        else if (frame.result?.ok === false) finish(new Error(frame.result.error || 'Fleet chat returned ok=false'))
        else finish(null, true)
      },
      onClose: reason => {
        if (!settled) finish(new Error(`Fleet socket closed before reply (${reason || 'closed'})`))
      },
    })
    const timer = setTimeout(() => finish(new Error(`Fleet chat alert timed out after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()
    transport.connect()
  })
}

/**
 * Deduplicated notifier for homeworks that are due without a solution page on disk.
 * Never alerts students; sends once per (assignment_id, due_at) to `recipient`
 * (`class-main-opus` / `fleet:cb0ec7c2`) and persists the receipt in ClassroomStore.
 */
export function createMissingSolutionNotifier({ store, projectDir, sendChat = null, now = () => Date.now(), recipient = MISSING_SOLUTION_RECIPIENT, log = console } = {}) {
  const inFlight = new Set()
  let timer = null

  async function checkAssignment(assignment) {
    if (!assignment?.id || !assignment.dueAt || typeof sendChat !== 'function') return false
    const opens = solutionsOpenAt(assignment)
    if (opens === null || now() < opens) return false
    if (solutionPageExists(assignment, projectDir)) return false
    if (store.hasMissingSolutionAlert(assignment.id, assignment.dueAt)) return false
    const key = `${assignment.id}\0${assignment.dueAt}`
    if (inFlight.has(key)) return false
    inFlight.add(key)
    try {
      // Re-check inside the guard in case another check finished just before.
      if (store.hasMissingSolutionAlert(assignment.id, assignment.dueAt)) return false
      const course = store.getCourse(assignment.courseId)
      const courseLabel = course?.title ? `${course.title} (${assignment.courseId})` : assignment.courseId
      const message = `**Missing solution page for due homework:** ${assignment.title} (\`${assignment.id}\`) in ${courseLabel} was due ${assignment.dueAt}, and no solution page is on the class server yet. Students currently see no Solutions link. Attach one with \`tlda classroom attach --course ${assignment.courseId} --assignment ${assignment.id} --file <solutions.html>\`.`
      const sent = await sendChat({
        to: recipient,
        message,
        tempId: `missing-solution:${assignment.courseId}:${assignment.id}:${assignment.dueAt}`,
        metadata: {
          type: 'classroom_missing_solution',
          courseId: assignment.courseId,
          assignmentId: assignment.id,
          dueAt: assignment.dueAt,
        },
      })
      if (sent === false) return false
      store.recordMissingSolutionAlert(assignment.id, assignment.dueAt, new Date(now()).toISOString())
      return true
    } catch (error) {
      log?.warn?.(`[classroom] missing-solution alert failed for ${assignment.id}: ${error?.message || error}`)
      return false
    } finally {
      inFlight.delete(key)
    }
  }

  async function checkAssignments(assignments = []) {
    const alerted = []
    for (const assignment of assignments) {
      if (await checkAssignment(assignment)) alerted.push(assignment.id)
    }
    return alerted
  }

  function checkAll() {
    if (typeof sendChat !== 'function') return Promise.resolve([])
    return checkAssignments(store.listAllAssignments())
  }

  function startPolling(intervalMs = 60_000) {
    if (typeof sendChat !== 'function' || timer) return () => {}
    void checkAll().catch(() => {})
    const ms = Math.max(1000, Number(intervalMs) || 60_000)
    timer = setInterval(() => { void checkAll().catch(() => {}) }, ms)
    timer.unref?.()
    return () => {
      if (timer) clearInterval(timer)
      timer = null
    }
  }

  return { checkAssignment, checkAssignments, checkAll, startPolling }
}
