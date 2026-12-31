// Which Claude account an agent uses when nobody picked one.
//
// Of the owner's own accounts, the one whose weekly limit resets soonest and
// that still has usage for the agent's model: what is left there is lost first.
// The five-hour limit decides only whether an account can be used now. When
// every account is out, the one that comes back first. The configured default
// is used when a reading is missing or too old to say, and the reason says so.
//
// The readings are the ones the daemon already holds (provider-usage.mjs), so
// choosing never waits and never fails for want of one.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claudeAccountApplies, claudeAccountLaneDir, claudeAccounts, claudeLaneAccount, readClaudeCenter } from './claude-center.mjs'
import { listModels } from './models.mjs'
import { heldClaudeUsage } from './provider-usage.mjs'
import { claudeUsageForModel } from '../shared/spawn-model-options.mjs'

// An account that `people` maps to somebody is theirs, unless it is also the
// default: the default is the owner's.
function ownAccounts(list, defaultName) {
  const claimed = new Set(Object.values(list.people))
  return list.values.filter(account => account.name === defaultName || !claimed.has(account.name))
}

function allowance({ name, token }, { seats, fresh, model, now }) {
  const seat = (seats || []).find(s => s.harness === 'claude' && s.account === name)
  const usage = claudeUsageForModel(heldClaudeUsage(seat, token, now, fresh), model)
  if (!usage || (usage.status !== 'ok' && usage.status !== 'exhausted')) return { name, known: false }
  const windows = usage.windows.filter(w => w.resetsAtMs == null || w.resetsAtMs > now)
  const out = windows.filter(w => w.usedPercent >= 100)
  // Back once the last of its used-up limits resets; no date sorts last.
  if (out.length) return { name, known: true, out: true, atMs: Math.max(...out.map(w => w.resetsAtMs ?? Infinity)) }
  const weekly = windows.filter(w => w.name.startsWith('weekly'))
  if (!weekly.length) return { name, known: false }
  // A week that has not started has no reset, and nothing there is lost yet.
  return { name, known: true, out: false, atMs: Math.min(...weekly.map(w => w.resetsAtMs ?? Infinity)) }
}

const when = atMs => (Number.isFinite(atMs) ? `resets ${new Date(atMs).toISOString().slice(0, 16)}Z` : 'reset not dated')

/**
 * The model for an agent started for a person who has a Claude account, when
 * nobody named one: the configured default if that is a Claude model, else the
 * first Claude model daemon.yaml lists. Null leaves the ordinary default.
 */
export function personDefaultModel({ config, forPerson, home = os.homedir() } = {}) {
  if (!forPerson || claudeAccounts({ accounts: config?.accounts, home }).people[forPerson] === undefined) return null
  // Off a lane no account can be selected, so a Claude agent could not be theirs.
  if (!claudeLaneAccount(config.agentConfigDir, { accounts: config.accounts, home })) return null
  const { defaultAlias, models } = listModels(config)
  const usable = new Set(models.filter(m => m.available !== false && m.verified !== false
    && claudeAccountApplies({ kind: m.harness, model: m.id, harnessOptions: m.harnessOptions })).map(m => m.alias))
  if (usable.has(defaultAlias)) return defaultAlias
  return Object.values(config.modelSpecs || {}).find(spec => usable.has(spec.alias))?.alias || null
}

/** The people `accounts.claude.people` maps to an account, by fleet id. */
export function claudeAccountOwners({ center, accounts, home = os.homedir() }) {
  return Object.entries(claudeAccounts({ accounts, home }).people).filter(([, name]) => name === center).map(([id]) => id)
}

/** Whether a reading shows this account out of usage for the model now. */
export function claudeAccountOut({ center, accounts, home = os.homedir(), model, seats, fresh = false, now = Date.now() }) {
  const account = claudeAccounts({ accounts, home }).values.find(row => row.name === center)
  return !!account && allowance(account, { seats, fresh, model, now }).out === true
}

/** Whether an account is one of the owner's, and so may be chosen for them. */
export function isOwnClaudeAccount({ center, accounts, home = os.homedir() }) {
  return ownAccounts(claudeAccounts({ accounts, home }), readClaudeCenter(home, accounts)).some(row => row.name === center)
}

/**
 * `{ center, reason, fellBack }`. `model` is `{ id, alias }`; `seats` and
 * `fresh` are the daemon's held reading. `agentConfigDir` is the lane of a new
 * launch: an account with no copy of it cannot start one. `fellBack` means the readings could
 * not decide and `center` is the configured default. `waits` means every
 * account is out: an agent started now works once `center` resets.
 */
export function chooseClaudeAccount({ accounts, home = os.homedir(), agentConfigDir, model, seats, fresh = false, now = Date.now() } = {}) {
  const fallback = readClaudeCenter(home, accounts)
  const own = ownAccounts(claudeAccounts({ accounts, home }), fallback).filter(({ name }) => {
    const lane = name !== fallback && claudeAccountLaneDir(agentConfigDir, { center: name, accounts, home })
    return !lane || fs.existsSync(path.join(lane, 'claude'))
  })
  if (own.length < 2) return { center: fallback, reason: 'the only account of the owner that can run this', fellBack: false }
  const read = own.map(account => allowance(account, { seats, fresh, model, now }))
  // A tie, two undated ones included, goes to the default.
  const soonest = (a, b) => (a.atMs === b.atMs ? (b.name === fallback) - (a.name === fallback) : a.atMs - b.atMs)
  const usable = read.filter(a => a.known && !a.out).sort(soonest)
  const unread = read.filter(a => !a.known)
  const modelName = model?.alias || model?.id || 'this model'
  if (unread.length) {
    const missing = `no current usage reading for ${unread.map(a => a.name).join(', ')}`
    // A default known to be out would start an agent that cannot work.
    if (usable.length && read.some(a => a.name === fallback && a.out)) {
      return { center: usable[0].name, reason: `${fallback}, the default, is out of usage for ${modelName}; ${missing}`, fellBack: false }
    }
    return { center: fallback, reason: `${missing}, so the default account`, fellBack: true }
  }
  if (usable.length) {
    return { center: usable[0].name, reason: `has usage for ${modelName} and its week ends first (${when(usable[0].atMs)})`, fellBack: false }
  }
  const first = read.sort(soonest)[0]
  return { center: first.name, reason: `every account is out of usage for ${modelName}; this one is back first (${when(first.atMs)})`, fellBack: false, waits: true }
}

/**
 * The account of the person a start is for, in the shape above. It is theirs
 * whatever its usage; when it is out, the start waits for it.
 */
export function personClaudeAccount({ center, accounts, home = os.homedir(), model, seats, fresh = false, now = Date.now() }) {
  const account = claudeAccounts({ accounts, home }).values.find(row => row.name === center)
  const read = account && allowance(account, { seats, fresh, model, now })
  if (!read?.out) return { center, reason: "the person's own account", fellBack: false }
  return { center, reason: `out of usage for ${model?.alias || model?.id || 'this model'} (${when(read.atMs)})`, fellBack: false, waits: true }
}

/** What a start says when its account is out and it will wait for the reset. */
export function claudeWaitWarning({ center, reason }) {
  return `⚠️ Claude account ${center}: ${reason}. The agent starts now and works once it resets.`
}
