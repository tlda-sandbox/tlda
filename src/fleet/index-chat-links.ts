import type { TLShapeId } from 'tldraw'
import type { ChatLinkActions } from '../tlda-ui/chatLinks'
import { appendToken } from '../authToken'
import { fleetAgentExactName } from '../shapes/FleetAgentDirectoryModel'
import { showAgentInChat } from '../shapes/FleetPillShape'
import { asEditorContextValue, type IndexEditor } from './index-editor'
import { getAgents } from './fleet-data.mjs'
import { findReferencedAgent } from './reference-preview.mjs'

/** What the index does differently with a link in its chat: it has one chat and no canvas. */
export function indexChatLinks(editor: IndexEditor, chatId: string): Partial<ChatLinkActions> {
  return {
    openPage: ({ href }) => {
      window.open(appendToken(new URL(href, window.location.href).toString()), '_blank', 'noopener,noreferrer')
    },
    // A task opens a chat of its own, and there is nowhere here to put one.
    openTask: () => {},
    openAgent: agentId => {
      const agent = findReferencedAgent(agentId, getAgents())
      if (agent) showAgentInChat(asEditorContextValue(editor), chatId as TLShapeId, fleetAgentExactName(agent))
    },
  }
}
