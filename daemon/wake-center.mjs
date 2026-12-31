import { existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { chooseClaudeAccount, claudeAccountOwners, claudeAccountOut, isOwnClaudeAccount } from '../agent-launch/claude-account-choice.mjs'
import { claudeAccountApplies, claudeAccounts, claudeCenterChoices, counterpartConfigDirs, validateClaudeCenter } from '../agent-launch/claude-center.mjs'
import { heldClaudeUsage } from '../agent-launch/provider-usage.mjs'
import { claudeUsageForModel, seatUsageSummary } from '../shared/spawn-model-options.mjs'

// A project's account can change while Codex sleeps. Its session stays in
// the original account's copy of the same lane. Keep today's grant and model.
export function wakeLaunchConfig(facts, config) {
  const original = facts.launchRecipe?.config?.agentConfigDir
  const { sessionId, sessionPath } = facts
  if (facts.processState?.harness !== 'codex' || !sessionId || !sessionPath
    || !original || !config?.agentConfigDir || original === config.agentConfigDir) return config
  if (!counterpartConfigDirs(config.agentConfigDir, config).includes(original)
    || !resolve(sessionPath).startsWith(join(original, 'codex', 'sessions') + sep)
    || !sessionPath.endsWith(`-${sessionId}.jsonl`) || !existsSync(sessionPath)) return config
  return { ...config, agentConfigDir: original }
}

function accountSelectionRefusal(facts) {
  const recipe = facts?.launchRecipe
  if (recipe?.kind !== 'claude' || facts?.processState?.harness !== 'claude'
    || !facts?.sessionId || !facts?.sessionPath) {
    return 'Account selection requires an existing Claude-native session'
  }
  return null
}

// The person a new agent is minted for. The app names the person when a human
// mints. An agent minting without naming one passes on the person its own mint
// recorded, so a coordinator working for someone mints that person's agents.
// Who made the request is not who the agent is for, and is never read as it.
export function mintForPerson({ requestedFor, requester, recordedFor } = {}) {
  if (typeof requestedFor === 'string' && requestedFor) return requestedFor
  if (requester?.id && !requester.human) return recordedFor?.(requester.id) || null
  return null
}

export function resolveWakeClaudeCenter({ facts, requestedCenter, accounts } = {}) {
  if (requestedCenter === undefined) return undefined
  const center = validateClaudeCenter(requestedCenter, { accounts })
  const refusal = accountSelectionRefusal(facts)
  if (refusal) throw Object.assign(new Error(refusal), { permanent: true })
  return center
}

// The account a wake uses when it names none: `{ center, reason }`, or null to
// keep the recorded one. Only an agent whose account nobody picked is chosen
// for (agent-launch/claude-account-choice.mjs), and only among the owner's own
// accounts. A mint from before `claudeCenterSource` was recorded does not say
// whether somebody picked, so it moves only off an account that is out.
export function automaticWakeAccount({ facts, model, accounts, home, seats, fresh, now } = {}) {
  const recipe = facts?.launchRecipe
  const current = recipe?.claudeCenter
  if (!current || accountSelectionRefusal(facts)) return null
  const { claudeCenterSource: source } = recipe
  if (source !== undefined && source !== 'default') return null
  const spec = model || recipe.modelSpec || { alias: recipe.model }
  if (!claudeAccountApplies({ model: spec.id, harnessOptions: spec.harnessOptions })) return null
  const context = { accounts, home, model: spec, seats, fresh, now }
  if (recipe.for && claudeAccounts(context).people[recipe.for] !== undefined) return null
  if (!isOwnClaudeAccount({ center: current, accounts, home })) return null
  const choice = chooseClaudeAccount(context)
  if (source === undefined && (choice.fellBack || !claudeAccountOut({ center: current, ...context }))) return null
  return choice
}

// What the agents panel offers for one agent: the accounts it can be moved to
// and the one it runs on now, which is the account its mint or its last move
// recorded. It is never read from the configured default: that is a switch the
// owner flips, so after a flip it named the other account, and the usage-limit
// offer proposed moving a limited agent back onto the account it was limited
// on. An agent with no recorded account is an error, not a guess.
export function agentAccountChoices({ facts, home, accounts, held, now = Date.now() } = {}) {
  const refusal = accountSelectionRefusal(facts)
  if (refusal) return { ok: true, harness: facts?.processState?.harness || facts?.launchRecipe?.kind || null, accounts: [], current: null, reason: refusal }
  const current = facts.launchRecipe.claudeCenter
  if (!current) {
    const who = facts.friendlyName || facts.fleetId || facts.mintId || 'this agent'
    return {
      ok: false,
      harness: 'claude',
      accounts: [],
      current: null,
      error: `${who} has no recorded Claude account: its mint ${facts.mintId || '(unknown)'} has no claudeCenter in launch_recipe, so the account it runs on is unknown. It is not inferred from the default account.`,
    }
  }
  const choices = claudeCenterChoices(home, accounts)
  const { values } = claudeAccounts({ accounts, home })
  const model = facts.launchRecipe.modelSpec || { alias: facts.launchRecipe.model }
  for (const choice of choices) {
    const owners = claudeAccountOwners({ center: choice.name, accounts, home })
    if (owners.length) choice.ownerIds = owners
    if (!held) continue
    // Use the same credential and model windows as the mint check.
    const seat = held.seats?.find(s => s.harness === 'claude' && s.account === choice.name)
    const file = values.find(row => row.name === choice.name).token
    const usage = claudeUsageForModel(heldClaudeUsage(seat, file, now, held.fresh), model)
    const summary = seatUsageSummary(usage, now)
    choice.limited = summary?.known ? summary.exhausted : null
  }
  return {
    ok: true,
    harness: 'claude',
    accounts: choices,
    forPerson: facts.launchRecipe.for || null,
    current,
  }
}

// `source` is how the account was picked: 'explicit' for one a person or agent
// named, which later wakes keep, or 'default' for an automatic one.
export function recordWakeClaudeCenter({ store, mintId, center, source = 'explicit', result } = {}) {
  if (center === undefined) return
  if (!result?.ok || !result.resumed) {
    throw new Error(`Account selection did not occur: wake did not resume mint ${mintId}; the requested account was not saved`)
  }
  const current = store.get(mintId)
  store.updateLaunchRecipe(mintId, { ...current.launchRecipe, claudeCenter: center, claudeCenterSource: source })
}
