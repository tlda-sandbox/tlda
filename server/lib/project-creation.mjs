import { parseCanonicalEventReference } from '../../shared/canonical-references.mjs'

const WAYS = 'If someone asked for this project, cite their message with --approval chat#<id>. '
  + 'If it is a test or a demo, add --test: it opens from its link and stays off the index. '
  + 'If you are sharing something you wrote, send the Markdown file in chat.'

// Guidance covers obtaining approval. Missing evidence is advisory. A supplied
// citation must still designate a message from a person on this server.
export async function projectCreationCheck(fleetStore, { actor, approval_id: approval, test } = {}) {
  if (test === true || !actor || await fleetStore?.resolveHumanByToken(actor)) return {}
  const cited = String(approval ?? '').trim().replace(/^#/, '')
  if (!cited) return { warning: `Agent ${actor} cited no request from a person to create this project. ${WAYS}` }
  const reason = await approvalProblem(fleetStore, cited)
  return reason ? { error: `No project was created: this request came from agent ${actor}, and ${reason}. ${WAYS}` } : {}
}

async function approvalProblem(fleetStore, cited) {
  const reference = parseCanonicalEventReference(/^\d+$/.test(cited) ? `chat#${cited}` : cited)
  if (reference?.type !== 'chat') return `${JSON.stringify(cited)} is not a chat message id`
  const event = await fleetStore?.getEventById(reference.id)
  if (!event) return `this server has no message chat#${reference.id}`
  if (event.type !== 'chat') return `event ${reference.id} is a ${event.type} event, not a chat message`
  const from = event.from_id || event.from
  const author = await fleetStore.getAgent(from)
  return author?.human ? null : `chat#${reference.id} was written by ${author?.friendly_name || from}, not by a person`
}
