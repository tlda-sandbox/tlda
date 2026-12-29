import { readFile } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import {
  guidanceSections, matchInboxGuidance, normalizeInboxGuidanceHints, withGuidance,
} from '../../shared/inbox-guidance-hints.mjs'

// The two my-task transports share this instance. Neither the event nor the
// agent record carries guidance or cooldown state.
export function createInboxGuidanceHints({ config, ownerId, sendProjectSourceDaemon, now = Date.now, timeoutMs = 2000 }) {
  const settings = normalizeInboxGuidanceHints(config)
  if (!settings) return messages => messages
  const { sourceProject, sourceFile, rules, cooldownMs, cacheTtlMs } = settings
  const senderId = settings.senderId || ownerId
  // A project path is relative to the checkout. A server file has no base directory.
  if (sourceProject ? isAbsolute(sourceFile) : !isAbsolute(sourceFile)) return messages => messages
  const filename = basename(sourceFile)
  const cooldowns = new Map()
  let sections = new Map()
  let refreshAt = 0
  let pending

  async function readSource() {
    if (!sourceProject) return readFile(sourceFile, 'utf8')
    const result = await sendProjectSourceDaemon(sourceProject, 'project-git-remote', {
      operation: 'read-checkout-markdown', file: sourceFile,
    }, { timeoutMs })
    return result.content
  }

  async function refresh() {
    // Bound the whole read even if the project has multiple daemon bindings.
    let timer
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs) })
      const markdown = await Promise.race([readSource(), timeout])
      if (typeof markdown === 'string') sections = guidanceSections(markdown)
    } catch {
      // Keep the last successful read through a transient outage.
    } finally {
      clearTimeout(timer)
      refreshAt = now() + cacheTtlMs
      pending = null
    }
  }

  return async function addInboxGuidance(messages, agentId, peek = false) {
    const matches = matchInboxGuidance(messages, agentId, senderId, rules)
    if (!matches.length) return messages
    const start = now()
    for (const [key, until] of cooldowns) {
      if (until <= start) cooldowns.delete(key)
    }
    const keyFor = rule => JSON.stringify([agentId, rule.id])
    if (matches.every(({ rule }) => cooldowns.has(keyFor(rule)))) return messages
    if (start >= refreshAt) {
      pending ??= refresh()
      await pending
    }

    // A concurrent read may have used the same hint while the file loaded.
    let page = messages
    for (const { index, rule } of matches) {
      const key = keyFor(rule)
      const body = sections.get(rule.section)
      if (!body || cooldowns.has(key)) continue
      if (page === messages) page = messages.slice()
      page[index] = withGuidance(page[index], filename, rule.section, body)
      if (!peek) cooldowns.set(key, now() + cooldownMs)
    }
    return page
  }
}
