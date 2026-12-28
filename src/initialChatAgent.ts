import { searchFleet } from './fleet-data-adapter'
import { fleetEphemeral } from './fleet/fleet-data.mjs'
import { isHumanPrincipalAgent, isPersistentBotAgent } from './shapes/FleetAgentDirectoryModel'

const INITIAL_CHAT_QUERY = {
  eventType: 'chat',
  eventOnly: true,
  historyOnly: true,
} as const
// The app's own notices, such as the one after starting an agent, are not
// someone the user spoke to.
const NOT_A_NOTICE = '!from:fleet:tlda'
/** How many of the newest chats to look through, and the most agents the server describes at once. */
const RECENT = 20

type ChatRow = { from?: unknown; recipients?: unknown }
type Sources = { search: typeof searchFleet; describe: (ids: string[]) => Promise<Array<{ id: string }>> }

/** Everyone in a chat but the viewer: who wrote it, then who it was to. */
function others(row: ChatRow, me: string): string[] {
  return [row?.from, ...(Array.isArray(row?.recipients) ? row.recipients : [])]
    .filter((id): id is string => typeof id === 'string' && !!id && id !== me)
}

/**
 * Who the index chat opens on. It opens on a real conversation rather than on
 * an empty panel, so there is no "no agent selected" state to stand in for. It
 * is the agent the user most recently spoke to; for a new user, the agent
 * anybody most recently spoke to, which is never a bot or a person; and at the
 * end of the chain, the user, so the chain always ends.
 *
 * One `fleet-search` per index mount, limit 1. The rest runs only for a viewer
 * with no chat history at all, so it is not a fleet-wide read on every load.
 *
 * `me` is passed explicitly rather than left to searchFleet's getHumanId()
 * default, because the server resolves the `me` in the filter expression from
 * that same field, so the query and the comparison here are about one identity.
 */
export async function resolveInitialChatAgent(me: string, { search, describe }: Sources = {
  search: searchFleet,
  describe: ids => fleetEphemeral('store-agents-by-ids', { ids }),
}): Promise<string> {
  // `agent` reads only this person's messages. As a filter, `from:me | to:me`
  // is tested against every chat there is until one matches, so for someone
  // with nothing but notices it would read them all.
  const mine = await search('', 1, { ...INITIAL_CHAT_QUERY, me, agent: me, filterExpression: NOT_A_NOTICE })
  const [spokenTo] = mine[0] ? others(mine[0], me) : []
  if (spokenTo) return spokenTo

  // The filter keeps chatty bots from filling the page. The agents' own rows
  // then decide: a search can't tell people apart, and not every bot has the label.
  const recent: ChatRow[] = await search('', RECENT, { ...INITIAL_CHAT_QUERY, me, filterExpression: `${NOT_A_NOTICE} & !bot` })
  const ids = [...new Set(recent.flatMap(row => others(row, me)))].slice(0, RECENT)
  const agents = new Map(ids.length ? (await describe(ids)).map(agent => [agent.id, agent]) : [])
  return ids.find(id => agents.has(id) && !isPersistentBotAgent(agents.get(id)) && !isHumanPrincipalAgent(agents.get(id))) || me
}
