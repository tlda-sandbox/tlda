import { parseCanonicalEventReference } from './canonical-references.mjs'

// A reference identifies a message. It cannot establish the owner's consent
// to a particular commit and destination or a revocable standing grant.
export const overleafExportRefusal = 'This route cannot verify owner approval for an Overleaf push. No push was attempted. For a manual push with explicit permission, use tlda project remote push <remote> --approval chat#<id>.'

export function isOverleafRemote(name, destination) {
  if (name?.toLowerCase() === 'overleaf') return true
  // Git accepts scp-style destinations with or without a user, unless a slash precedes the colon.
  const scpHost = String(destination || '').match(/^(?:[^/@:]+@)?([^/:]+):/)?.[1]
  let host
  try {
    host = new URL(destination).hostname || scpHost
  } catch {
    // Git's scp syntax need not be a valid standard URL.
    host = scpHost
  }
  return ['overleaf.com', 'git.overleaf.com'].includes(host?.toLowerCase())
}

const AGENT_ENV_KEYS = [
  'FLEET_ID',
  'FLEET_MINT_ID',
  'FLEET_LOCAL_ID',
  'FLEET_HARNESS',
  'TLDA_AGENT_CONFIG_DIR',
  'TLDA_FENCED_SHELL',
  'CLAUDECODE',
  'ANTIGRAVITY_AGENTAPI_EXE',
]

export function pushApprovalReference(value) {
  // Accepts chat#<id>, #<id> and a bare <id>.
  const text = String(value || '').trim().replace(/^#(?=\d+$)/, '')
  const reference = parseCanonicalEventReference(/^\d+$/.test(text) ? `chat#${text}` : text)
  return reference?.type === 'chat' && Number.isSafeInteger(reference.id) && reference.id > 0
    ? `chat#${reference.id}`
    : null
}

// The push's approval reference, under either name a caller may supply.
export function pushApprovalFromEnv(env = process.env) {
  return pushApprovalReference(env.TLDA_PUSH_APPROVAL_ID) || pushApprovalReference(env.OVERLEAF_PUSH_APPROVED)
}

export function isAgentEnvironment(env = process.env) {
  return AGENT_ENV_KEYS.some(key => Boolean(String(env?.[key] || '').trim()))
}

export function isTldaRemotePush(env = process.env) {
  return String(env?.TLDA_REMOTE_PUSH || '').trim() === '1'
}
