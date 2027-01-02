// Match the sections written by appendDelegationMessage and appendTaskMessage,
// including the optional operation marker. A heading in prose isn't a transfer.
const section = /(^|\n\n---\n\n)### (Handed off to|Delegated to|Appended by) (.+)\n(?:<!-- tlda-append-operation: .* -->\n)?\n(?:From: .+\n)?(?:Reports to: .+\n)?At: (.+)\n\n/g

// Follow-ups are stored in the brief. Transfer instructions, unlike follow-ups,
// include routing information that belongs in the text.
export function taskMessages(message, author, at) {
  const parts = []
  let start = 0
  for (const match of message.matchAll(section)) {
    if (match[2] !== 'Appended by') continue
    if (match.index > start) parts.push({ author, at, text: message.slice(start, match.index) })
    author = match[3]
    at = match[4]
    start = match.index + match[0].length
  }
  parts.push({ author, at, text: message.slice(start) })
  return parts
}

export function latestTaskHandoff(task, env) {
  const message = task.message || ''
  let latest
  let sections = 0
  let handovers = 0
  for (const match of message.matchAll(section)) {
    const start = match.index + match[1].length
    if (!sections && start) sections++ // The initial assignment has no heading.
    if (match[2] === 'Handed off to') {
      latest = { start, at: match[4], sections, handovers }
      handovers++
    }
    sections++
  }
  if (!latest) return null
  const omitted = `${latest.sections} earlier section${latest.sections === 1 ? '' : 's'} omitted (${latest.handovers} handover${latest.handovers === 1 ? '' : 's'})`
  const read = JSON.stringify({ task_id: task.id, env, brief_offset: 0 })
  return {
    at: latest.at,
    message: message.slice(latest.start),
    note: `${omitted}. Read the full brief and history with \`thread(${read})\`.`,
  }
}

// Project both my-task fields on the server so running inbox clients see the
// same brief. Keep task-by-id whole for explicit reads and byte continuations.
export function inboxTaskBriefs(task, tasks, env) {
  const visible = (tasks.length ? tasks : task ? [task] : []).map(row => {
    const handoff = latestTaskHandoff(row, env)
    return handoff ? { ...row, message: `${handoff.message}\n\n${handoff.note}` } : row
  })
  return { task: visible[0] || null, tasks: visible }
}
