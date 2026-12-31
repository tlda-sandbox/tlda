// Explicit picker order: primary fleets first, never accidental alphabetical
// order where `agy` (`opus-agy`) floats above everything else.
const GROUP_ORDER = ['muse', 'claude', 'codex', 'gemini', 'agy', 'deepseek', 'goose']

function groupRank(group) {
  const idx = GROUP_ORDER.indexOf(String(group || '').toLowerCase())
  return idx >= 0 ? idx : GROUP_ORDER.length
}

export function flattenAvailableSpawnModels(capabilities) {
  const harnesses = capabilities?.harnesses || {}
  const seen = new Set()
  const models = []

  for (const harness of Object.values(harnesses)) {
    if (!harness?.available) continue
    for (const model of harness.models || []) {
      if (!model?.alias) continue
      if (model.verified === false || model.available === false) continue
      if (seen.has(model.alias)) continue
      seen.add(model.alias)
      models.push({
        alias: model.alias,
        id: model.id || model.model || '',
        kind: harness.kind || null,
        group: model.group || harness.kind || null,
        level: typeof model.level === 'number' ? model.level : null,
        description: typeof model.description === 'string' ? model.description : '',
        aliasOf: typeof model.aliasOf === 'string' && model.aliasOf ? model.aliasOf : null,
        aliasedBy: typeof model.aliasedBy === 'string' && model.aliasedBy ? model.aliasedBy : null,
        pinned: model.pinned === true,
        options: model.options && typeof model.options === 'object' ? model.options : {},
        // Per-model quota bucket when present (e.g. opus-agy -> agy 3p), else the harness seat.
        usage: model.usage || harness.usage || null,
        // The Claude account a mint naming none uses for this model.
        ...(model.account ? { account: model.account } : {}),
        // Set when every account is out: what a mint naming none says and does.
        ...(model.waits ? { waits: model.waits } : {}),
      })
    }
  }

  models.sort((a, b) => (
    groupRank(a.group) - groupRank(b.group)
    || String(a.group || '').localeCompare(String(b.group || ''))
    || (a.level ?? 0) - (b.level ?? 0)
    || a.alias.localeCompare(b.alias)
  ))
  const aliases = models.map(model => model.alias)

  const preferredDefault = capabilities?.default?.alias || ''
  const defaultAlias = preferredDefault && seen.has(preferredDefault)
    ? preferredDefault
    : ''

  // The Claude accounts a launch from this lane can bill to, each with its seat
  // reading, and the one a launch selecting none uses. Empty off a lane.
  const claude = harnesses.claude
  const claudeAccounts = claude?.available ? (claude.accounts || [])
    .filter(account => account?.name)
    .map(account => ({ name: account.name, ok: account.ok !== false, usage: account.usage || null, reason: account.reason || null, owners: account.owners || [] })) : []

  // On the machine "cloud", the Google accounts a Gemini agent can run on.
  const geminiAccounts = harnesses.agy?.available ? harnesses.agy.accounts || [] : []

  return {
    aliases,
    geminiAccounts,
    defaultGeminiAccount: geminiAccounts.length ? (harnesses.agy.defaultAccount || null) : null,
    claudeAccounts,
    defaultClaudeAccount: claudeAccounts.length ? (claude.defaultAccount || null) : null,
    models,
    defaultAlias,
    machine: capabilities?.machine || null,
    generated_at: capabilities?.generated_at || null,
  }
}

export function spawnModelsFromCapabilitiesResponse(data) {
  if (!data?.ok || !data.capabilities) {
    return {
      aliases: [],
      geminiAccounts: [],
      defaultGeminiAccount: null,
      claudeAccounts: [],
      defaultClaudeAccount: null,
      models: [],
      defaultAlias: '',
      machine: data?.machine_id || null,
      daemonKey: data?.daemon_key || null,
      route: data?.route || null,
      ok: false,
      error: data?.error || null,
    }
  }

  return {
    ...flattenAvailableSpawnModels(data.capabilities),
    machine: data.machine_id || data.capabilities.machine || null,
    daemonKey: data.daemon_key || null,
    route: data.route || null,
    ok: true,
    error: null,
  }
}

function untilText(targetMs, nowMs) {
  const totalMin = Math.max(0, Math.round((targetMs - nowMs) / 60_000))
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${mins}m` : `${mins}m`
}

const WINDOW_ORDER = ['5h', 'window', 'weekly', 'weekly opus', 'weekly sonnet']

function windowRank(name) {
  const idx = WINDOW_ORDER.indexOf(String(name || '').toLowerCase())
  return idx >= 0 ? idx : WINDOW_ORDER.length
}

function formatSeatWindow(w, now) {
  const left = Math.max(0, Math.round(100 - w.usedPercent))
  const label = w.name ? `${w.name} ` : ''
  const reset = Number.isFinite(w.resetsAtMs) && w.resetsAtMs > 0 ? ` (resets in ${untilText(w.resetsAtMs, now)})` : ''
  return `${label}${left}% left${reset}`
}

// A weekly limit that one model family has to itself (`weekly fable`), which
// says nothing about an agent on another model.
const modelOfWindow = w => /^weekly (.+)$/.exec(String(w?.name || '').toLowerCase())?.[1] || null
const usedUp = w => w.usedPercent >= 100

/** Whether a limit that every model shares is used up. */
export function sharedWindowUsedUp(windows) {
  return (windows || []).some(w => !modelOfWindow(w) && usedUp(w))
}

/**
 * A Claude reading as one model meets it: the limits every model shares and
 * the model's own, with `status` worked out from those alone. `model` is
 * `{ id, alias }`. Another harness's reading comes back as it was.
 */
export function claudeUsageForModel(usage, model) {
  if (usage?.harness !== 'claude' || !usage.windows?.length || !(model?.id || model?.alias)) return usage
  const name = `${model.id || ''} ${model.alias || ''}`.toLowerCase()
  const windows = usage.windows.filter(w => !modelOfWindow(w) || name.includes(modelOfWindow(w)))
  if (!windows.length) return { ...usage, status: 'unknown', reason: 'the reading has no limit that applies to this model', windows }
  return { ...usage, status: windows.some(usedUp) ? 'exhausted' : 'ok', windows }
}

// What to tell a person or agent choosing a seat, from `spawn-availability`'s
// per-seat `usage` (agent-launch/provider-usage.mjs). Every active quota window
// (e.g. both 5h and weekly) is shown with its remaining share and reset time;
// `leftPercent` tracks the tightest window for low-seat policy. A limit that
// belongs to one model counts only in that model's reading (claudeUsageForModel).
// `exhausted` is true only on a reading, never on an unknown.
export function seatUsageSummary(usage, now = Date.now()) {
  if (!usage) return null
  if (usage.status !== 'ok' && usage.status !== 'exhausted') {
    return { exhausted: false, known: false, text: 'usage unknown', detail: usage.reason || 'usage unknown' }
  }
  const read = Array.isArray(usage.windows) ? usage.windows : []
  // A window whose reset time has passed says nothing about the seat now: its
  // allowance has come back since the reading. When that leaves an exhausted
  // reading with no exhausted window (or any reading with no window), the seat
  // reads as unknown, which never refuses a mint, until it is read again.
  // Epoch 0 (e.g. agy's 1970-01-01T00:00:00Z on an unused 100% bucket) means
  // no active reset window, not a past reset time.
  const active = read.filter(w => !(Number.isFinite(w?.resetsAtMs) && w.resetsAtMs > 0 && w.resetsAtMs <= now))
  if (active.length < read.length && (usage.status === 'exhausted' ? !active.some(usedUp) : !active.length)) {
    return { exhausted: false, known: false, text: 'usage unknown', detail: 'the last reading is past its reset time; it is being read again' }
  }
  const windows = active
    .map((w, idx) => ({ w, idx }))
    .sort((a, b) => windowRank(a.w?.name) - windowRank(b.w?.name) || a.idx - b.idx)
    .map(entry => entry.w)
  const shared = windows.filter(w => !modelOfWindow(w))
  const counted = shared.length && windows.some(w => modelOfWindow(w) && usedUp(w)) && usage.status !== 'exhausted' ? shared : windows
  const tightest = counted.reduce((worst, w) => (!worst || w.usedPercent > worst.usedPercent ? w : worst), null)
  const stale = usage.stale
    ? (Number.isFinite(usage.observedAt)
        ? ` · as of ${now - usage.observedAt < 60_000 ? '<1m' : untilText(now, usage.observedAt)} ago`
        : ' · last good reading')
    : ''
  const exhausted = usage.status === 'exhausted'
  const leftPercent = exhausted ? 0 : tightest ? Math.max(0, 100 - tightest.usedPercent) : 100
  const windowText = windows.length ? windows.map(w => formatSeatWindow(w, now)).join(' · ') : ''
  const body = exhausted
    ? (windowText ? `exhausted · ${windowText}` : 'exhausted')
    : (windowText || 'no usage this window')
  return { exhausted, known: true, leftPercent, text: `${body}${stale}`, detail: windows.map(w => `${w.name} ${w.usedPercent}% used`).join(', ') }
}

// One line per seat on a machine's `spawn-availability` reply (asked with usage):
// each available harness, any distinct model-level quota bucket (e.g. agy 3p),
// and each declared Claude account under it.
export function seatUsageLines(capabilities, now = Date.now()) {
  const lines = []
  const line = (label, usage) => {
    const s = seatUsageSummary(usage, now)
    if (s) lines.push(`- ${label}: ${s.text}${s.exhausted ? ' ⚠️' : ''}${s.known ? '' : ` — ${s.detail}`}`)
  }
  for (const [kind, harness] of Object.entries(capabilities?.harnesses || {})) {
    if (!harness?.available) continue
    const claudeAccountNames = new Set((harness.accounts || []).map(a => a?.name).filter(Boolean))
    const mirrorsDeclaredAccount = kind === 'claude' && harness.usage?.account && claudeAccountNames.has(harness.usage.account)
    if (!mirrorsDeclaredAccount) {
      line(kind === 'claude' ? 'claude (login in place)' : kind, harness.usage)
    }
    const seenModelBuckets = new Set()
    for (const model of harness.models || []) {
      const mu = model?.usage
      if (!mu || mu === harness.usage) continue
      const bucketKey = `${mu.harness || kind}:${mu.account || mu.label || ''}`
      if (seenModelBuckets.has(bucketKey)) continue
      seenModelBuckets.add(bucketKey)
      line(mu.label || `${kind} (${mu.account || model.alias})`, mu)
    }
    for (const account of harness.accounts || []) line(`claude account ${account.name}`, account.usage)
  }
  return lines
}

// The same lines from a daemon's held seat reading (the `seat-usage` reply):
// one per seat, each declared Claude account by name.
export function seatUsageLinesFromSeats(seats, now = Date.now()) {
  const lines = []
  for (const seat of seats || []) {
    const s = seatUsageSummary(seat, now)
    if (!s) continue
    const label = seat.harness === 'claude'
      ? (seat.account ? `claude account ${seat.account}` : 'claude (login in place)')
      : (seat.account ? (seat.label || `${seat.harness} (${seat.account})`) : seat.harness)
    lines.push(`- ${label}: ${s.text}${s.exhausted ? ' ⚠️' : ''}${s.known ? '' : ` — ${s.detail}`}`)
  }
  return lines
}

// What a mint onto a seat does : warn when it is low, and refuse when it is
// empty unless force is passed.
//   exhausted            -> refused, unless the caller passes force
//   at most this % left  -> mints, with a warning
//   unknown, or no seat  -> mints silently: an unread seat is never a refusal
export const LOW_SEAT_PERCENT_LEFT = 10

export function seatMintVerdict(seat, { force = false, label = 'this', now = Date.now() } = {}) {
  const s = seatUsageSummary(seat, now)
  if (!s?.known) return null
  if (s.exhausted) {
    const text = `${label} seat is exhausted (${s.detail}; ${s.text}). An agent minted on it cannot work until it resets.`
    return force ? { warn: `⚠️ ${text} Minted anyway (force).`, seat: s } : { refuse: `${text} Pass force to mint anyway.`, seat: s }
  }
  if (s.leftPercent <= LOW_SEAT_PERCENT_LEFT) return { warn: `⚠️ ${label} seat is low (${s.text}).`, seat: s }
  return null
}
