import { parseMarkdownDocument, parsePandocAttrs } from './markdown-selector.mjs'

const nonempty = value => typeof value === 'string' && value.trim().length > 0
const duration = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback

export function normalizeInboxGuidanceHints(raw) {
  if (raw?.enabled !== true || !nonempty(raw.sourceFile) || !Array.isArray(raw.rules)) return null
  if (raw.sourceProject != null && !nonempty(raw.sourceProject)) return null
  if (raw.senderId != null && !nonempty(raw.senderId)) return null
  const rules = new Map()
  for (const rule of raw.rules) {
    if (!nonempty(rule?.id) || !nonempty(rule.section) || !nonempty(rule.pattern)) continue
    try {
      rules.set(rule.id, { id: rule.id, section: rule.section, pattern: new RegExp(rule.pattern, 'i') })
    } catch {
      // An invalid expression disables only this rule.
    }
  }
  if (!rules.size) return null
  return {
    senderId: raw.senderId,
    sourceProject: raw.sourceProject,
    sourceFile: raw.sourceFile,
    rules: [...rules.values()],
    cooldownMs: duration(raw.cooldownMs, 3_600_000),
    cacheTtlMs: duration(raw.cacheTtlMs, 30_000),
  }
}

// Use the document's section boundaries (including nested headings and fences),
// but require an explicit heading id. An incidental title is not guidance.
export function guidanceSections(markdown) {
  const { children, lines } = parseMarkdownDocument(markdown)
  const sections = new Map()
  function visit(nodes) {
    for (const node of nodes) {
      if (node.type !== 'section') continue
      const { id } = parsePandocAttrs(lines[node.start])
      if (id) sections.set(id, lines.slice(node.start + 1, node.end).join('\n').trim())
      visit(node.children)
    }
  }
  visit(children)
  return sections
}

// One event can be both a direct message to this reader and a CC to others.
// Decide from the original address, never from the presence of a CC list alone.
export function directOwnerChat(message, agentId, ownerId) {
  if (message.type !== 'chat' || message.from !== ownerId || typeof message.text !== 'string') return false
  const addressed = message.metadata?.addressed_to || message.recipients
  const cc = message.metadata?.wiretap_cc
  if (cc && !Array.isArray(cc)) return false
  return Array.isArray(addressed) ? addressed.includes(agentId) : !cc?.includes(agentId)
}

export function matchInboxGuidance(messages, agentId, ownerId, rules) {
  if (!agentId || !ownerId || agentId === ownerId) return []
  const matches = []
  for (const rule of rules) {
    const index = messages.findIndex(message =>
      directOwnerChat(message, agentId, ownerId) && rule.pattern.test(message.text))
    if (index !== -1) matches.push({ index, rule })
  }
  return matches
}

export function withGuidance(message, filename, section, body) {
  const note = `System guidance from ${filename} #${section} (separate from the sender’s message)\n\n${body}`
  const chatReminder = [message.metadata?.chatReminder, note].filter(Boolean).join('\n\n')
  return { ...message, metadata: { ...message.metadata, chatReminder } }
}
