import { canonicalCloudSession, cloudPlaceholderName } from '../../shared/cloud-session-identity.mjs'
import { nameFromTitle } from '../../shared/job-name.mjs'

// One name for a cloud agent in tlda and on claude.ai. The session's prompt
// hook reports the title it has (scripts/claude-cloud-worker/turn-hook.mjs);
// the answer is the title to set, if any. Whoever renamed last wins: a rename
// in tlda moves a title that tlda set, a rename on claude.ai moves the tlda
// name. A title tlda did not set, or cannot tell that it set, is left alone.
//
// `metadata.cloud_title` is what the previous report left: the `title` seen,
// the tlda `name` then, `sent`, a title answered but not yet reported back, and
// `ours` when the title seen is one tlda set.
// A launch writes it empty, so the title the routine gave is not a person's.
export function createCloudTitle({ cloudJoin, fleetStore }) {
  return async (session, machine, reported) => {
    const { agent_id: agentId } = await cloudJoin.identity(session, machine)
    const row = await fleetStore.getAgent(agentId)
    const name = row?.friendly_name || null
    const answer = { agent_id: agentId, name, placeholder: !name || name === cloudPlaceholderName(canonicalCloudSession(session)), launched: !!row?.metadata?.launched_by }
    if (!row) return answer

    const title = typeof reported === 'string' && reported.trim() ? reported.trim() : null
    const last = row.metadata.cloud_title
    const record = next => JSON.stringify(next) === JSON.stringify(last) ? undefined : fleetStore.updateAgentMeta(agentId, { cloud_title: next })
    const setTitle = async () => { await record({ title, name, sent: name }); return { ...answer, set_title: name } }
    const follow = async () => {
      const wanted = nameFromTitle(title)
      if (!wanted || wanted === name) { await record({ title, name }); return answer }
      const taken = await fleetStore.checkNameAvailable([wanted], { excludeId: agentId, asFriendlyName: true })
      const next = taken.length ? await fleetStore.allocateFreshFriendlyName(wanted, { excludeId: agentId }) : wanted
      await fleetStore.renameAgentFriendlyName(agentId, next, { actorId: agentId, reason: 'claude-title' })
      await record({ title, name: next })
      return { ...answer, name: next, placeholder: false, renamed: true }
    }

    const ours = !!last && (!!last.ours && title === last.title || !!last.sent && title === last.sent)
    if (title === name) { await record({ title, name, ...(ours && { ours }) }); return answer }
    if (!title) return answer.placeholder ? answer : setTitle()
    if (!last) {
      if (answer.placeholder) return follow()
      await record({ title, name })
      return answer
    }
    if (!Object.keys(last).length) return answer.placeholder ? answer : setTitle()
    const unchanged = title === last.title || title === last.sent
    if (unchanged) {
      // Our title under an old name, or a title we answered that has not taken.
      return !answer.placeholder && (ours || last.sent) ? setTitle() : answer
    }
    if (name === last.name) return follow()
    // Renamed in both places since the last report: neither is undone.
    await record({ title, name })
    return answer
  }
}
