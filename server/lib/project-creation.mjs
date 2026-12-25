import { parseCanonicalEventReference } from '../../shared/canonical-references.mjs'

const WAYS = 'If someone asked for this project, cite their message with --approval chat#<id>. '
  + 'If it is a test or a demo, add --test: it opens from its link and stays off the index. '
  + 'If you are sharing something you wrote, send the Markdown file in chat.'

/**
 * Why an agent may not create a project, or null when the creation may go ahead.
 *
 * An agent's new project cites a chat message from a person on this server, or
 * is a test copy. The caller says who it is (`actor`); nothing here verifies
 * that, and a caller that does not say is taken to be a person. That is what
 * lets people, scripts and a fresh server create projects as they always have.
 * This catches mistakes. It is not access control.
 */
export async function projectCreationRefusal(fleetStore, { actor, approval_id: approval, test } = {}) {
  if (test === true || !actor) return null
  if (await fleetStore?.resolveHumanByToken(actor)) return null
  const reason = await approvalProblem(fleetStore, approval)
  return reason && `No project was created: this request came from agent ${actor}, and ${reason}. ${WAYS}`
}

async function approvalProblem(fleetStore, approval) {
  const cited = String(approval ?? '').trim().replace(/^#/, '')
  if (!cited) return 'it cites no message from a person asking for the project'
  const reference = parseCanonicalEventReference(/^\d+$/.test(cited) ? `chat#${cited}` : cited)
  if (reference?.type !== 'chat') return `${JSON.stringify(String(approval))} is not a chat message id`
  const event = await fleetStore?.getEventById(reference.id)
  if (!event) return `this server has no message chat#${reference.id}`
  if (event.type !== 'chat') return `event ${reference.id} is a ${event.type} event, not a chat message`
  const from = event.from_id || event.from
  const author = await fleetStore.getAgent(from)
  return author?.human ? null : `chat#${reference.id} was written by ${author?.friendly_name || from}, not by a person`
}
