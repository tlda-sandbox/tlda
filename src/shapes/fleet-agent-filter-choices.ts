import {
  buildFleetAgentFilter,
  buildFleetDmFilter,
  classifyFleetComposerTrafficMode,
} from '../../shared/filter-semantics.mjs'

export type FleetAgentFilterChoiceMode = 'dm' | 'agent'
export type FleetChatDefaultMode = 'dm-chat' | 'dm-quiet' | 'dm' | 'agent'
export type FleetChatTrafficMode = 'normal' | 'quiet' | 'chat'

export type FleetFilterUpdate = {
  filter: [string, string][][]
  trafficMode: FleetChatTrafficMode
}

/** A change of correspondent keeps a chat's scope and its level of detail.
 *  A blank or custom filter has no single correspondent to replace. */
export function retargetChatMode(
  chat: Partial<FleetFilterUpdate> | undefined,
  fallback: FleetChatDefaultMode,
): FleetChatDefaultMode {
  const mode = classifyFleetComposerTrafficMode(chat?.filter, chat?.trafficMode, '', '')
  return mode === 'custom' ? fallback : mode
}

export function fleetChatTargetForMode(
  humanLabel: string,
  agentLabel: string,
  mode: FleetChatDefaultMode = 'dm',
): FleetFilterUpdate {
  if (!agentLabel) return { filter: [], trafficMode: 'normal' }
  const filter = mode === 'agent'
    ? buildFleetAgentFilter(agentLabel) as [string, string][][]
    : buildFleetDmFilter(humanLabel, agentLabel) as [string, string][][]
  const trafficMode: FleetChatTrafficMode =
    mode === 'dm-quiet' ? 'quiet'
    : mode === 'dm-chat' ? 'chat'
    : 'normal'
  return { filter, trafficMode }
}

export function fleetAgentFilterChoiceUpdate(
  humanLabel: string,
  label: string,
  mode: FleetAgentFilterChoiceMode,
  preserveTrafficMode?: FleetChatTrafficMode,
): FleetFilterUpdate {
  const filter = mode === 'dm'
    ? buildFleetDmFilter(humanLabel, label) as [string, string][][]
    : buildFleetAgentFilter(label) as [string, string][][]
  const trafficMode: FleetChatTrafficMode = mode === 'dm' && preserveTrafficMode ? preserveTrafficMode : 'normal'
  return { filter, trafficMode }
}
