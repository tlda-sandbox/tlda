// @ts-ignore — shared vanilla module used by server + frontend.
import { isMintPlace } from '../../shared/web-chat.mjs'

export type MintInput = {
  project: string
  name: string | undefined
  model: string | undefined
  options: Record<string, string>
  effort: string | undefined
}

/** Python-call-like mint grammar: three positional tokens, then key:value tokens. */
export function parseMintInput(raw: string): MintInput {
  const tokens = raw.trim().split(/\s+/).filter(Boolean)
  const positional = tokens.filter(token => !token.includes(':'))
  const keywords = new Map(tokens
    .filter(token => token.includes(':'))
    .map(token => {
      const colon = token.indexOf(':')
      return [token.slice(0, colon), token.slice(colon + 1)]
    }))
  const project = positional[0] || ''
  const name = positional[1] || undefined
  const model = positional[2] || undefined
  const options = Object.fromEntries(keywords)
  return { project, name, model, options, effort: keywords.get('effort') || undefined }
}

export function activeMintToken(input: string): { pos: number; prefix: string } {
  const trailingSpace = /\s$/.test(input)
  const tokens = input.trim().split(/\s+/).filter(Boolean)
  const current = trailingSpace ? '' : tokens[tokens.length - 1] || ''
  if (current.includes(':')) return { pos: 4, prefix: current }
  const positionalBefore = (trailingSpace ? tokens : tokens.slice(0, -1))
    .filter(token => !token.includes(':')).length
  // Past the three positionals every word is an option: a bare one is an
  // option name being typed (`eff` completes to `effort:`).
  if (positionalBefore >= 3) return { pos: 4, prefix: current }
  return { pos: positionalBefore + 1, prefix: current }
}

export function applyMintCandidate(input: string, candidate: string): string {
  const { pos, prefix } = activeMintToken(input)
  const tokens = input.trim().split(/\s+/).filter(Boolean)
  if (pos === 4) {
    const hasPrefixKey = prefix.includes(':')
    const key = hasPrefixKey
      ? prefix.slice(0, prefix.indexOf(':'))
      : (candidate.includes(':') ? candidate.slice(0, candidate.indexOf(':')) : '')
    const next = hasPrefixKey
      ? `${key}:${candidate}`
      : (candidate.includes(':') ? candidate : `${key}:${candidate}`)
    // The word being typed is what the candidate replaces.
    if (prefix && !/\s$/.test(input)) tokens.pop()
    const existingIndex = key ? tokens.findIndex(token => token.startsWith(`${key}:`)) : -1
    if (existingIndex >= 0) tokens[existingIndex] = next
    else tokens.push(next)
    return tokens.join(' ')
  }
  const positionalIndices = tokens
    .map((token, index) => ({ token, index }))
    .filter(({ token }) => !token.includes(':'))
  const target = positionalIndices[pos - 1]
  if (target) tokens[target.index] = candidate
  else tokens.push(candidate)
  return tokens.join(' ')
}

// ---- Mint options: machine, the model's own options (effort, ...), seat ----
//
// Machine, effort and seat are each a labelled `key: value` choice in one row,
// effort no longer a bare value. All three are `key:value` tokens in the mint
// text; machine and seat route the launch and never reach the daemon as model
// options.

export type MintOptionSpec = { default: string; values: Record<string, { options?: Record<string, MintOptionSpec> }> }
export type MintOptionSpecs = Record<string, MintOptionSpec>

/** What the project field holds when an agent outside the connected machines gets no project label. */
export const NO_PROJECT = 'no-project'

/** The keys that route a mint rather than configure the model. */
export const MINT_ROUTING_OPTIONS = ['machine', 'seat'] as const

/**
 * Map connected daemon keys (e.g. `["air:testing", "mini:testing"]`) to short
 * host names (`"air"`, `"mini"`) whenever each host prefix (before `:`) is
 * unique among the connected daemons. Falls back to the full `machine:env` key
 * only for daemons whose host prefix appears more than once.
 */
export function mintMachineDisplayNames(daemonKeys: readonly string[]): Map<string, string> {
  const hostCounts = new Map<string, number>()
  for (const key of daemonKeys) {
    const colon = key.indexOf(':')
    const host = colon > 0 ? key.slice(0, colon) : key
    hostCounts.set(host, (hostCounts.get(host) || 0) + 1)
  }
  const displayByKey = new Map<string, string>()
  for (const key of daemonKeys) {
    const colon = key.indexOf(':')
    const host = colon > 0 ? key.slice(0, colon) : key
    displayByKey.set(key, (hostCounts.get(host) || 0) === 1 ? host : key)
  }
  return displayByKey
}

/**
 * Resolve a typed `machine:` value (either a short host name like `"air"` or a
 * full daemon key like `"air:testing"`) back to the exact connected daemon key,
 * or `null` if it does not match any connected daemon unambiguously.
 */
export function resolveMintMachineKey(typed: string | null | undefined, daemonKeys: readonly string[]): string | null {
  if (!typed) return null
  if (daemonKeys.includes(typed)) return typed
  const displayByKey = mintMachineDisplayNames(daemonKeys)
  for (const [key, display] of displayByKey) {
    if (display === typed) return key
  }
  return null
}

/** Every option a mint offers, in row order: machine, the model's options, seat. */
export function mintOptionSpecs({ modelOptions = {}, machines = [], machineTyped = false, defaultMachine = '', accounts = [], defaultAccount = '' }: {
  modelOptions?: MintOptionSpecs
  machines?: string[]
  machineTyped?: boolean
  defaultMachine?: string | null
  accounts?: string[]
  defaultAccount?: string | null
}): MintOptionSpecs {
  const out: MintOptionSpecs = {}
  if (machineTyped || machines.length > 1 || machines.some(isMintPlace)) {
    const displayByKey = mintMachineDisplayNames(machines)
    const displayMachines = machines.map(m => displayByKey.get(m) || m)
    const resolvedDefault = defaultMachine ? (displayByKey.get(defaultMachine) || defaultMachine) : ''
    out.machine = { default: resolvedDefault, values: Object.fromEntries(displayMachines.map(m => [m, {}])) }
  }
  for (const [key, spec] of Object.entries(modelOptions)) if (!(MINT_ROUTING_OPTIONS as readonly string[]).includes(key)) out[key] = spec
  if (accounts.length) out.seat = { default: defaultAccount || '', values: Object.fromEntries(accounts.map(a => [a, {}])) }
  return out
}

/**
 * Format a pos-4 option candidate for display in the choices list.
 * Only strips `key:` when the active prefix has no colon yet and `candidate` is
 * an unfolded `${knownKey}:${value}` entry; colons inside a bare option value
 * (e.g. `mini:stable` after typing `machine:`) are never stripped.
 */
export function mintCandidateDisplayLabel(
  candidate: string,
  activePrefix: string,
  specs: MintOptionSpecs,
): { text: string; isUnfoldedValue: boolean } {
  if (!activePrefix.includes(':')) {
    const colon = candidate.indexOf(':')
    if (colon > 0 && colon < candidate.length - 1) {
      const key = candidate.slice(0, colon)
      if (Object.prototype.hasOwnProperty.call(specs, key)) {
        return { text: candidate.slice(colon + 1), isUnfoldedValue: true }
      }
    }
  }
  return { text: candidate, isUnfoldedValue: false }
}

/** A mint's typed options split into its routing (machine, seat) and the model's own. */
export function splitMintOptions(options: Record<string, string>): { machine: string | undefined; seat: string | undefined; modelOptions: Record<string, string> } {
  const { machine, seat, ...modelOptions } = options
  return { machine: machine || undefined, seat: seat || undefined, modelOptions }
}

/**
 * The option a pos-4 prefix is typing: the key before its colon, or — before
 * any colon — the one option the prefix uniquely names (`eff` is effort).
 */
export function mintActiveOptionKey(prefix: string, specs: MintOptionSpecs): string | null {
  if (!prefix) return null
  const colon = prefix.indexOf(':')
  if (colon >= 0) {
    const key = prefix.slice(0, colon)
    return Object.prototype.hasOwnProperty.call(specs, key) ? key : null
  }
  const lower = prefix.toLowerCase()
  const keys = Object.keys(specs).filter(name => name.toLowerCase().startsWith(lower))
  return keys.length === 1 ? keys[0] : null
}

/**
 * The labelled row: each option with the value it will use, typed or default.
 * An option being typed shows what is typed — including nothing yet after its
 * colon — never its default: the default only reads as chosen once the token
 * is left alone.
 */
export function mintOptionLabels(specs: MintOptionSpecs, options: Record<string, string>, activePrefix = ''): Array<{ key: string; value: string; typed: boolean }> {
  const activeKey = mintActiveOptionKey(activePrefix, specs)
  const activeValue = activePrefix.includes(':') ? activePrefix.slice(activePrefix.indexOf(':') + 1) : ''
  return Object.entries(specs).map(([key, spec]) => {
    if (key === activeKey) return { key, value: activeValue, typed: true }
    const present = Object.prototype.hasOwnProperty.call(options, key)
    return { key, value: present ? options[key] : spec.default || '', typed: present }
  })
}

/**
 * Completion for an option token. Before the colon it offers option names; once
 * what is typed names exactly one option, that option's values unfold beneath
 * it (typing `eff` unfolds the effort levels). After the colon it offers that
 * option's values.
 */
export function mintOptionCandidates(prefix: string, specs: MintOptionSpecs): string[] {
  const colon = prefix.indexOf(':')
  if (colon < 0) {
    const lower = prefix.toLowerCase()
    const keys = Object.keys(specs).filter(name => !prefix || name.toLowerCase().startsWith(lower))
    if (prefix && keys.length === 1) return [`${keys[0]}:`, ...Object.keys(specs[keys[0]].values || {}).map(value => `${keys[0]}:${value}`)]
    return keys.map(name => `${name}:`)
  }
  const key = prefix.slice(0, colon)
  const typed = prefix.slice(colon + 1).toLowerCase()
  return Object.keys(specs[key]?.values || {}).filter(value => !typed || value.toLowerCase().startsWith(typed))
}

export function mintSelection(text: string, start = text.length, end = start) {
  return { text, start, end }
}

/** Complete just the token under the cursor, retaining any fields after it. */
export function completeMintToken(input: string, start: number, candidate: string) {
  const prefix = applyMintCandidate(input.slice(0, start), candidate)
  const suffix = input.slice(start).replace(/^\S*/, '')
  return mintSelection(prefix + suffix, prefix.length)
}

/** Select the effective value so the choices open without erasing it. */
export function focusMintOption(input: string, key: string, defaults: [string, string, string]) {
  const token = Array.from(input.matchAll(/\S+/g)).reverse().find(match => match[0].startsWith(`${key}:`))
  if (token) return mintSelection(input, token.index + key.length + 1, token.index + token[0].length)
  const parsed = parseMintInput(input)
  return mintSelection([...filledPositional(parsed, 3, defaults), ...optionTokens(parsed), `${key}:`].join(' '))
}

/** Select an existing field in place. Only a missing field needs preceding defaults. */
export function moveToMintField(input: string, pos: number, defaults: [string, string, string]) {
  const tokens = Array.from(input.matchAll(/\S+/g))
  if (pos > 3) {
    const last = tokens.reverse().find(match => match[0].includes(':'))
    return focusMintOption(input, last?.[0].split(':')[0] || 'effort', defaults)
  }
  const token = tokens.filter(match => !match[0].includes(':'))[pos - 1]
  if (token) return mintSelection(input, token.index, token.index + token[0].length)
  const parsed = parseMintInput(input)
  return mintSelection([...optionTokens(parsed), ...filledPositional(parsed, pos - 1, defaults), ''].join(' '))
}

function optionTokens(parsed: MintInput): string[] {
  return Object.entries(parsed.options).map(([key, value]) => `${key}:${value}`)
}

// The first `count` fields, typed or default. A field is known only by its
// place, so nothing may follow one that is still empty: a name without a
// project before it would be read as the project.
function filledPositional(parsed: MintInput, count: number, defaults: [string, string, string]): string[] {
  const fields = [parsed.project || defaults[0], parsed.name || defaults[1], parsed.model || defaults[2]].slice(0, count)
  const empty = fields.indexOf('')
  return empty < 0 ? fields : fields.slice(0, empty)
}
