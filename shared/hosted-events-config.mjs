import { createHash } from 'node:crypto'
import { parseFilter } from './fleet-labels.mjs'
import { leanProjectName } from './lean-build.mjs'

// An owner label's digest, from which both its recipient id
// (fleet:chatgpt-<first 24>) and its route key (owner-label-<digest>) come.
// One formula for the hosted service and the fleet store, so a label the store
// derives is the label the service rebuilds.
export const ownerLabelDigest = (namespace, owner, selector) =>
  createHash('sha256').update(JSON.stringify([namespace, owner, selector])).digest('hex')
export const ownerLabelRecipientId = (namespace, owner, selector) => `fleet:chatgpt-${ownerLabelDigest(namespace, owner, selector).slice(0, 24)}`

// A chat that logged in with a session key (docs/hosted-events.md, "One agent
// per chat"). Its rows share the owner-label table; no OpenAI owner can contain
// the colon, so the two never meet.
export const CHAT_LOGIN_PREFIXES = ['claude-ai', 'gemini']
export const chatLoginOwner = binding => `chat:${binding.recipientId}`
export const chatLoginPrefix = binding => binding?.chatLogin?.prefix || 'claude-ai'
export const chatRecipientId = (namespace, owner, selector, prefix = 'claude-ai') => `fleet:${prefix}-${ownerLabelDigest(namespace, owner, selector).slice(0, 24)}`

// What tlda says about a message from one of those chats, wherever an agent
// reads it. The sender's id decides it, never the sender's words.
const CHAT_NAMES = { 'claude-ai': 'Claude', gemini: 'Gemini' }
const CHAT_ID = new RegExp(`^fleet:(${CHAT_LOGIN_PREFIXES.join('|')})-[a-f0-9]{24}$`)
export const webChatNote = from => {
  const prefix = CHAT_ID.exec(from || '')?.[1]
  return prefix ? `[from Skip's ${CHAT_NAMES[prefix]} chat on the web. Do ordinary work. Where you need Skip's own yes, this isn't it: ask Skip.]` : ''
}

export const hostedBindingOwner = binding => binding.claudeCloud ? `claude:${binding.claudeCloud.accountContext}`
  : binding.openaiCloud ? `openai:${binding.openaiCloud.owner}` : `binding:${binding.recipientId}`

export const PAPER_ASSISTANT_TOKEN = 'TLDA_PAPER_ASSISTANT_TOKEN'
export const CHAT_LOGIN_TOKEN = 'TLDA_CHAT_LOGIN_TOKEN'
export const GEMINI_CHAT_LOGIN_TOKEN = 'TLDA_GEMINI_CHAT_LOGIN_TOKEN'
export const CHAT_LOGIN_TOKENS = [CHAT_LOGIN_TOKEN, GEMINI_CHAT_LOGIN_TOKEN]
// Installed by the role apply as their own secret files, for the testing server
// alone, and kept out of the processes it spawns.
export const DEDICATED_HOSTED_TOKENS = [PAPER_ASSISTANT_TOKEN, CHAT_LOGIN_TOKEN, GEMINI_CHAT_LOGIN_TOKEN]

// Deployment-owned routes. Event content can never choose a hosted thread.
export function validateHostedEventsConfig(config) {
  if (config === undefined) return null
  const record = value => value && typeof value === 'object' && !Array.isArray(value)
  const exact = (value, keys, name) => {
    if (!record(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`hostedEvents: invalid ${name}`)
  }
  exact(config, ['namespace', 'callbackOrigins', 'bindings', 'ownerLabelEnrollment'], 'configuration')
  if (typeof config.namespace !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(config.namespace)) throw new Error('hostedEvents.namespace must be a stable deployment identifier')
  // An explicitly empty list permits authenticated discovery before the
  // platform supplies a callback. It authorizes no subscription or delivery.
  if (!Array.isArray(config.callbackOrigins)) throw new Error('hostedEvents.callbackOrigins must be an explicit array of HTTPS origins (empty disables callbacks)')
  for (const origin of config.callbackOrigins) {
    const url = new URL(origin)
    if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw new Error('hostedEvents.callbackOrigins must contain exact HTTPS origins')
  }
  if (!Array.isArray(config.bindings) || !config.bindings.length) throw new Error('hostedEvents.bindings must contain at least one explicit route')
  const recipients = new Set(), tokens = new Map(), threads = new Set(), conversations = new Set()
  for (const binding of config.bindings) {
    exact(binding, ['recipientId', 'hostedThreadId', 'tokenEnv', 'documentRead', 'leanBuildProjects', 'fleetRead', 'fleetChat', 'chatProjects', 'chatMessages', 'chatMessagesSince', 'chatExcludedAgentsFile', 'claudeCloud', 'openaiCloud', 'paperAssistant', 'initializeClient', 'chatLogin'], 'binding')
    if ((binding.tokenEnv === PAPER_ASSISTANT_TOKEN) !== (binding.paperAssistant !== undefined)) {
      throw new Error(`hostedEvents paperAssistant and its dedicated ${PAPER_ASSISTANT_TOKEN} tokenEnv must be configured together`)
    }
    if (binding.paperAssistant !== undefined) {
      exact(binding, ['recipientId', 'hostedThreadId', 'tokenEnv', 'fleetChat', 'paperAssistant'], 'paper assistant binding')
      exact(binding.paperAssistant, ['projects'], 'paper assistant scope')
      const { projects } = binding.paperAssistant
      if (!record(projects) || !Object.keys(projects).length) throw new Error('hostedEvents paperAssistant requires an explicit project and root map')
      for (const [project, roots] of Object.entries(projects)) {
        if (!leanProjectName(project) || !record(roots) || !Object.keys(roots).length) throw new Error('hostedEvents paperAssistant requires exact project names and TeX roots')
        for (const [root, title] of Object.entries(roots)) {
          if (!/\.tex$/i.test(root) || /[\\\0]/.test(root) || root.split('/').some(part => !part || part === '.' || part === '..') ||
              typeof title !== 'string' || !title.trim()) throw new Error('hostedEvents paperAssistant requires project-relative TeX roots and their titles')
        }
      }
      if (binding.fleetChat?.mode !== 'scoped') throw new Error('hostedEvents paperAssistant requires scoped Fleet chat')
    }
    if (binding.leanBuildProjects !== undefined && (binding.documentRead !== true ||
        !Array.isArray(binding.leanBuildProjects) || !binding.leanBuildProjects.every(leanProjectName))) {
      throw new Error('hostedEvents leanBuildProjects requires documentRead and a list of exact project names')
    }
    // Opt-in for one client that still opens with `initialize` (claude.ai
    // connectors). It carries no per-conversation selector, so it cannot be
    // combined with a route that needs one.
    if (binding.initializeClient !== undefined) {
      if (typeof binding.initializeClient !== 'boolean') throw new Error('hostedEvents binding initializeClient must be a boolean')
      if (binding.initializeClient && (binding.claudeCloud !== undefined || binding.openaiCloud !== undefined)) throw new Error('hostedEvents initializeClient requires a plain binding, without claudeCloud or openaiCloud')
    }
    if (binding.chatProjects !== undefined) {
      if (binding.chatLogin === undefined) throw new Error('hostedEvents chatProjects belongs to a chatLogin binding')
      if (!Array.isArray(binding.chatProjects) || binding.chatProjects.some(name => typeof name !== 'string' || !name || name.trim() !== name || name.includes('*'))
        || new Set(binding.chatProjects).size !== binding.chatProjects.length) throw new Error('hostedEvents chatProjects must list exact project names, each once')
    }
    if (binding.chatMessages !== undefined) {
      if (binding.chatLogin === undefined) throw new Error('hostedEvents chatMessages belongs to a chatLogin binding')
      if (binding.chatMessages !== 'all' && binding.chatMessages !== 'own') {
        throw new Error('hostedEvents chatMessages must be "all" or "own"')
      }
    }
    if (binding.chatMessagesSince !== undefined) {
      if (binding.chatMessages !== 'all') throw new Error('hostedEvents chatMessagesSince belongs with chatMessages "all"')
      if (typeof binding.chatMessagesSince !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/.test(binding.chatMessagesSince) || Number.isNaN(Date.parse(binding.chatMessagesSince))) {
        throw new Error('hostedEvents chatMessagesSince must be a quoted time with its zone, like "2026-12-22T00:00:00-05:00"')
      }
    }
    if (binding.chatExcludedAgentsFile !== undefined) {
      if (binding.chatLogin === undefined) throw new Error('hostedEvents chatExcludedAgentsFile belongs to a chatLogin binding')
      if (typeof binding.chatExcludedAgentsFile !== 'string' || !binding.chatExcludedAgentsFile.startsWith('/') || binding.chatExcludedAgentsFile.trim() !== binding.chatExcludedAgentsFile || binding.chatExcludedAgentsFile.includes('\0')) {
        throw new Error('hostedEvents chatExcludedAgentsFile must be an absolute file path')
      }
    }
    if (binding.chatMessages === 'own' && binding.chatExcludedAgentsFile === undefined) {
      throw new Error('hostedEvents chatMessages "own" requires chatExcludedAgentsFile')
    }
    if (binding.chatLogin !== undefined) {
      exact(binding.chatLogin, ['maxAgents', 'prefix', 'email', 'emailScriptFile', 'emailsPerDay'], 'chatLogin policy')
      const { maxAgents, prefix, email, emailScriptFile, emailsPerDay } = binding.chatLogin
      if (email !== undefined && emailScriptFile !== undefined) throw new Error('hostedEvents chatLogin takes email or emailScriptFile, not both')
      if (emailScriptFile !== undefined && (typeof emailScriptFile !== 'string' || !emailScriptFile.startsWith('/') || /[\0\r\n]/.test(emailScriptFile))) throw new Error('hostedEvents chatLogin.emailScriptFile must be an absolute file path, never the address itself')
      if (emailsPerDay !== undefined && ((email ?? emailScriptFile) === undefined || !Number.isInteger(emailsPerDay) || emailsPerDay < 1 || emailsPerDay > 60)) throw new Error('hostedEvents chatLogin.emailsPerDay must be 1..60 (default 60), beside email or emailScriptFile')
      if (email !== undefined && (typeof email !== 'string' || !/^[^\s@<>"(),:;]+@[^\s@<>"(),:;]+\.[^\s@<>"(),:;]+$/.test(email))) throw new Error('hostedEvents chatLogin.email must be one plain address')
      if (maxAgents !== undefined && (!Number.isInteger(maxAgents) || maxAgents < 1 || maxAgents > 1000)) throw new Error('hostedEvents chatLogin.maxAgents must be 1..1000 (default 50)')
      if (prefix !== undefined && !CHAT_LOGIN_PREFIXES.includes(prefix)) throw new Error(`hostedEvents chatLogin.prefix must be one of ${CHAT_LOGIN_PREFIXES.join(', ')}`)
      if (['claudeCloud', 'openaiCloud', 'paperAssistant', 'leanBuildProjects'].some(key => binding[key] !== undefined)) throw new Error('hostedEvents chatLogin requires a plain binding, without claudeCloud, openaiCloud, paperAssistant or leanBuildProjects')
    }
    if (binding.openaiCloud !== undefined) {
      exact(binding.openaiCloud, ['owner', 'sessionHash'], 'openaiCloud route')
      if (binding.claudeCloud !== undefined) throw new Error('hostedEvents binding cannot combine Claude and OpenAI owners')
      if (typeof binding.openaiCloud.owner !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(binding.openaiCloud.owner)) throw new Error('hostedEvents openaiCloud.owner requires an explicit connection owner')
      if (typeof binding.openaiCloud.sessionHash !== 'string' || !/^[a-f0-9]{64}$/.test(binding.openaiCloud.sessionHash)) throw new Error('hostedEvents openaiCloud.sessionHash requires a full SHA-256 conversation fingerprint')
      const conversation = JSON.stringify([binding.openaiCloud.owner, binding.openaiCloud.sessionHash])
      if (conversations.has(conversation)) throw new Error('hostedEvents OpenAI conversations must be distinct within one owner')
      conversations.add(conversation)
    }
    if (binding.fleetChat !== undefined && binding.fleetChat !== false) {
      exact(binding.fleetChat, ['mode', 'to'], 'fleetChat scope')
      if (!['local', 'scoped'].includes(binding.fleetChat.mode)) throw new Error('hostedEvents fleetChat mode must be local or scoped')
      if (binding.fleetChat.mode === 'scoped' && (typeof binding.fleetChat.to !== 'string' || !binding.fleetChat.to.trim())) throw new Error('hostedEvents scoped fleetChat requires an approved destination expression')
      if (binding.fleetChat.mode === 'scoped') {
        try { if (!parseFilter(binding.fleetChat.to)) throw new Error('empty') } catch { throw new Error('hostedEvents fleetChat requires a valid destination expression') }
      }
      if (binding.fleetChat.mode === 'local' && binding.fleetChat.to !== undefined) throw new Error('hostedEvents local fleetChat does not accept a destination override')
    }
    if (binding.claudeCloud !== undefined) {
      // A Claude cloud session is woken by queueing into it; its thread is the
      // session itself. Only the continuing-conversation route is wired.
      exact(binding.claudeCloud, ['mode', 'accountContext'], 'claudeCloud route')
      if (binding.claudeCloud.mode !== 'cli') throw new Error('hostedEvents binding claudeCloud.mode must be "cli"; routine dispatch is not wired')
      if (typeof binding.claudeCloud.accountContext !== 'string' || !binding.claudeCloud.accountContext.startsWith('/')) throw new Error('hostedEvents binding claudeCloud.accountContext must be the absolute path of a Claude Code config directory logged in as the session owner')
      if (!/^(?:session|cse)_[A-Za-z0-9]+$/.test(binding.hostedThreadId)) throw new Error('hostedEvents binding with claudeCloud needs hostedThreadId set to the cloud session id (session_…)')
    }
    if (binding.documentRead !== undefined && typeof binding.documentRead !== 'boolean') throw new Error('hostedEvents binding documentRead must be a boolean')
    if (binding.fleetRead !== undefined && typeof binding.fleetRead !== 'boolean') throw new Error('hostedEvents binding fleetRead must be a boolean')
    if (typeof binding.recipientId !== 'string' || !/^fleet:[\w-]+$/.test(binding.recipientId)) throw new Error('hostedEvents binding requires a canonical fleet recipientId')
    if (/^fleet:chatgpt-[a-f0-9]{24}$/.test(binding.recipientId)) throw new Error('hostedEvents explicit bindings cannot use reserved owner-label recipient IDs')
    if (/^fleet:(?:claude-ai|gemini)-[a-f0-9]{24}$/.test(binding.recipientId)) throw new Error('hostedEvents explicit bindings cannot use reserved chat-login recipient IDs')
    if (typeof binding.hostedThreadId !== 'string' || !binding.hostedThreadId.trim() || binding.hostedThreadId.length > 200) throw new Error('hostedEvents binding requires the actual hostedThreadId')
    if (typeof binding.tokenEnv !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(binding.tokenEnv)) throw new Error('hostedEvents binding requires a tokenEnv name, never a token value')
    // Sharing grants the credential authority over every configured owner member.
    const owner = hostedBindingOwner(binding)
    if (recipients.has(binding.recipientId) || threads.has(binding.hostedThreadId)) throw new Error('hostedEvents bindings must have distinct recipients and hosted threads')
    if (tokens.has(binding.tokenEnv) && tokens.get(binding.tokenEnv) !== owner) throw new Error('hostedEvents token variables may be shared only within one explicit cloud owner')
    recipients.add(binding.recipientId); tokens.set(binding.tokenEnv, owner); threads.add(binding.hostedThreadId)
  }
  if (config.ownerLabelEnrollment !== undefined) {
    exact(config.ownerLabelEnrollment, ['enabled', 'templateRecipientId', 'maxMembers'], 'owner label enrollment')
    const policy = config.ownerLabelEnrollment
    if (typeof policy.enabled !== 'boolean') throw new Error('ownerLabelEnrollment.enabled must be boolean')
    const template = config.bindings.find(row => row.recipientId === policy.templateRecipientId)
    if (!template?.openaiCloud) throw new Error('ownerLabelEnrollment requires an existing OpenAI template binding')
    if (policy.maxMembers !== undefined && (!Number.isInteger(policy.maxMembers) || policy.maxMembers < 1 || policy.maxMembers > 10000)) throw new Error('ownerLabelEnrollment.maxMembers must be 1..10000 (default 50)')
  }
  return config
}
