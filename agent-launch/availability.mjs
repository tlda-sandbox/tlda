import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { listModels } from './models.mjs'
import { readDaemonConfig, readDaemonConfigForCwd, withDaemonModelAliases } from './permission-ledger.mjs'
import { claudeAccountTokens, codexHomeFor } from './launch-credentials.mjs'
import { chooseClaudeAccount, claudeAccountOwners, claudeWaitWarning, personClaudeAccount, personDefaultModel } from './claude-account-choice.mjs'
import { readClaudeCenter } from './claude-center.mjs'
import { claudeUsageForModel } from '../shared/spawn-model-options.mjs'
import { collectSeatUsage, createSeatUsageCache } from './provider-usage.mjs'

// Seat usage is asked of each provider, so it is cached in this daemon's
// memory rather than fetched on every probe, and sanitized last-good readings
// (no credentials) are persisted so restarts do not blank flaky providers.
const DEFAULT_USAGE_CACHE_PATH = path.join(
  process.env.TLDA_CONFIG_DIR || path.join(os.homedir(), '.config', 'tlda'),
  'seat-usage-cache.json',
)
const seatUsage = createSeatUsageCache({
  persistPath: DEFAULT_USAGE_CACHE_PATH,
  getClaudeAccounts: () => readDaemonConfig().accounts,
})

export const observeClaudeUsage = seatUsage.observeClaude

const execFileP = promisify(execFile)
const DEFAULT_TIMEOUT_MS = 2500
const PATHS_TIMEOUT_MS = 10000
const CURSOR_AGENT_COMMAND = path.join(os.homedir(), '.local/bin/cursor-agent')

function okResult(extra = {}) {
  return { ok: true, ...extra }
}

function failResult(reason, detail = null, extra = {}) {
  return { ok: false, reason, ...(detail ? { detail } : {}), ...extra }
}

async function run(command, args = [], { timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  try {
    const r = await execFileP(command, args, {
      timeout: timeoutMs,
      encoding: 'utf8',
      env,
      maxBuffer: 1024 * 1024,
    })
    return { ok: true, stdout: r.stdout || '', stderr: r.stderr || '', status: 0 }
  } catch (e) {
    return {
      ok: false,
      stdout: e.stdout || '',
      stderr: e.stderr || '',
      status: typeof e.code === 'number' ? e.code : null,
      error: e.killed ? `no answer within ${timeoutMs / 1000} seconds` : e.message,
    }
  }
}

// Where the login shell finds each program. One shell for all of them: six at once
// ran out of time together on a busy machine, and every program read as missing.
async function commandPaths(names, deps) {
  const r = await deps.run('zsh', ['-lc', `for name in ${names.join(' ')}; do print -r -- "tlda-path $name $(command -v $name)"; done`], { timeoutMs: PATHS_TIMEOUT_MS })
  const found = new Map([...r.stdout.matchAll(/^tlda-path (\S+) (\S.*)$/gm)].map(([, name, file]) => [name, file]))
  // Not having looked is not the same as not having found it.
  const missing = r.ok ? failResult('binary-missing') : failResult('not-looked-up', `The login shell gave ${(r.error || r.stderr || 'an error').trim()}`.slice(0, 200))
  return { paths: names.map(name => found.get(name) || null), missing }
}

function hasCodexAuth(authFile) {
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(authFile, 'utf8'))
  } catch (e) {
    return failResult(e.code === 'ENOENT' ? 'not-authenticated' : 'auth-unreadable', e.message)
  }
  const hasToken = !!(parsed.OPENAI_API_KEY || parsed.tokens || parsed.last_refresh || parsed.auth_mode)
  return hasToken ? okResult({ authFile }) : failResult('not-authenticated', 'auth file has no recognizable Codex credential fields')
}

function hasMuseAuth(authFile) {
  try {
    const auth = JSON.parse(fs.readFileSync(authFile, 'utf8'))
    return auth.providers?.meta?.storage ? okResult({ authFile }) : failResult('not-authenticated')
  } catch (e) {
    return failResult(e.code === 'ENOENT' ? 'not-authenticated' : 'auth-unreadable')
  }
}

// Each declared account a Claude launch can select, readable or not, so a
// chooser can say why one cannot bill instead of leaving it out. The test is
// the one the launch applies before it bills an account: its token file holds
// a token (claude-center.mjs accountToken).
function claudeAccountAuth(config, readFile) {
  const { accounts, error } = claudeAccountTokens(config)
  if (error) return { accounts: [], error }
  // The account a launch selecting none bills to, so a chooser can say which.
  let defaultAccount = null
  if (accounts.length) {
    try { defaultAccount = readClaudeCenter(os.homedir(), config.accounts) } catch { defaultAccount = null }
  }
  return {
    defaultAccount,
    accounts: accounts.map(({ name, token }) => {
      let held = ''
      try { held = String(readFile(token)).trim() } catch (e) {
        return { name, ...failResult(e.code === 'ENOENT' ? 'not-authenticated' : 'auth-unreadable', `no OAuth token readable at ${token}`) }
      }
      return held ? { name, ...okResult({ tokenFile: token }) } : { name, ...failResult('not-authenticated', `the token file ${token} is empty`) }
    }),
  }
}

async function hasClaudeAuth(deps) {
  const r = await deps.run('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'])
  if (!r.ok) return failResult('not-authenticated', (r.stderr || r.stdout || r.error || '').trim() || null)
  return okResult({ source: 'keychain' })
}

async function loginShellEnv(name, deps) {
  const script = `print -r -- "$${name}"`
  const r = await deps.run('zsh', ['-lc', script])
  return r.ok ? r.stdout.trim() : ''
}

async function hasGooseAuth(deps) {
  const openrouter = await loginShellEnv('OPENROUTER_API_KEY', deps)
  if (openrouter) return okResult({ source: 'OPENROUTER_API_KEY' })
  return failResult('not-authenticated', 'OPENROUTER_API_KEY is absent from login shell environment')
}

async function cursorStatus(binaryPath, deps, missing) {
  if (!binaryPath) return { binary: missing }
  const version = await deps.run(binaryPath, ['--version'])
  const authenticated = version.ok
    ? okResult({ source: 'cursor-agent --version' })
    : failResult('auth-unknown', (version.stderr || version.stdout || version.error || '').trim() || null)
  return {
    binary: okResult({ path: binaryPath }),
    authenticated,
  }
}

function modelRows(kind, config, { cursorAvailable = true } = {}) {
  return listModels(config).models
    .filter((model) => model.kind === kind)
    .map((model) => ({
      alias: model.alias,
      id: model.id,
      available: model.available !== false && (kind !== 'goose' || (model.verified !== false && (!model.id.startsWith('cursor-agent/') || cursorAvailable))),
      verified: model.verified,
      provider: model.provider,
      group: model.group,
      level: model.level,
      description: model.description,
      tags: model.tags,
      ...(model.aliasOf ? { aliasOf: model.aliasOf } : {}),
      ...(model.aliasedBy ? { aliasedBy: model.aliasedBy } : {}),
      ...(model.pinned ? { pinned: true } : {}),
      options: model.options || {},
    }))
}

function harnessAvailable(h) {
  return !!(h.binary?.ok && h.authenticated?.ok)
}

function resolveContextCwd({ cwd } = {}) {
  return typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd) : null
}

// `usage: true` adds each seat's remaining allowance (provider-usage.mjs). It
// is asked for by the surfaces where a person or agent chooses a seat; every
// other caller keeps the probe that reads only local state.
// The Mint UI and `tlda agent models` wait this long for a seat reading when
// none is held yet; the mint path never waits (cachedSeatUsage).
const SEAT_USAGE_WAIT_MS = 3000

// Caches with a refresh scheduled but not yet started.
const refreshing = new WeakSet()

/**
 * The seat reading this daemon holds, answered at once. A missing or stale
 * one starts a background availability probe that refreshes it, so the next
 * read has it. Never waits on a provider or on the local probes.
 */
export function cachedSeatUsage({ cwd = null, cache = seatUsage, probe = probeSpawnAvailability, startup = false } = {}) {
  const held = cache.peek()
  if ((!held || !held.fresh) && !cache.refreshing() && !refreshing.has(cache)) {
    refreshing.add(cache)
    // After this turn, so the probe's synchronous start (config reads) never
    // delays the reply that asked.
    setImmediate(() => {
      const request = { cwd, usage: true, usageWaitMs: Infinity }
      // The automatic read on restart must not install a new harness.
      if (startup) request.env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', MUSE_NO_AUTO_UPDATE: '1' }
      Promise.resolve()
        .then(() => probe(request))
        .catch(() => {})
        .finally(() => refreshing.delete(cache))
    })
  }
  return held ? { ok: true, seats: held.seats, observedAt: held.observedAt, fresh: held.fresh } : { ok: true, seats: null }
}

export async function probeSpawnAvailability({ cwd = null, env = process.env, now = new Date(), forPerson = null, usage = false, usageWaitMs = SEAT_USAGE_WAIT_MS, deps = {} } = {}) {
  const contextCwd = resolveContextCwd({ cwd })
  const daemonConfig = contextCwd ? readDaemonConfigForCwd(contextCwd) : readDaemonConfig()
  const config = deps.config ?? withDaemonModelAliases({}, daemonConfig)
  const runner = {
    // A caller's own env (muse usage under the launch's XDG_CONFIG_HOME) is kept.
    run: deps.run || ((command, args, opts = {}) => run(command, args, { ...opts, env: opts.env || env })),
  }
  const { paths: [claudePath, codexPath, goosePath, cursorPath, musePath, agyPath], missing } = await commandPaths(['claude', 'codex', 'goose', CURSOR_AGENT_COMMAND, 'muse', 'agy'], runner)
  const [claudeAuth, gooseAuth] = await Promise.all([
    claudePath ? hasClaudeAuth(runner) : Promise.resolve(missing),
    goosePath ? hasGooseAuth(runner) : Promise.resolve(missing),
  ])
  // The login a Codex launch from this config reads: its lane's CODEX_HOME.
  const codexAuth = codexPath ? hasCodexAuth(deps.codexAuthFile || path.join(codexHomeFor(config, env), 'auth.json')) : missing
  const claudeAccountsAuth = claudeAccountAuth(config, deps.readFile || (file => fs.readFileSync(file, 'utf8')))
  // agy keeps its token profile under the operator HOME with no documented
  // offline-readable marker, so auth is proven by doing: `agy models` exits 0
  // signed in (silent keyring) and nonzero otherwise. A timeout or failure is
  // auth-unknown, never not-authenticated -- the probe cannot tell offline
  // from signed out.
  const agyAuth = agyPath
    ? await runner.run(agyPath, ['models'], { timeoutMs: 15000 }).then(
      r => r.ok ? okResult({ source: 'agy models' }) : failResult('auth-unknown', (r.stderr || r.stdout || r.error || '').trim().slice(0, 200) || null),
    )
    : missing
  const museConfigHome = listModels(config).models.find(model => model.kind === 'muse')?.harnessOptions?.env?.XDG_CONFIG_HOME || env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  const museApiKey = musePath ? await loginShellEnv('META_API_KEY', runner) : ''
  const museAuth = musePath
    ? (museApiKey ? okResult({ source: 'META_API_KEY' }) : hasMuseAuth(deps.museAuthFile || path.join(museConfigHome, 'muse', 'auth.json')))
    : missing
  const cursor = await cursorStatus(cursorPath, runner, missing)
  const cursorAvailable = !!(cursor.binary?.ok && cursor.authenticated?.ok)
  // Whose each account is, for a chooser: the asker's own first, then those that
  // are nobody else's, then other people's. The default is the asker's own.
  const accountRows = claudeAccountsAuth.accounts.map(account => {
    const ownerIds = claudeAccountOwners({ center: account.name, accounts: config.accounts })
    return ownerIds.length ? { ...account, ownerIds } : account
  })
  const rank = account => (account.ownerIds?.includes(forPerson) ? 0 : account.ownerIds && account.name !== claudeAccountsAuth.defaultAccount ? 2 : 1)
  accountRows.sort((a, b) => rank(a) - rank(b))
  const personAccount = accountRows.find(account => account.ownerIds?.includes(forPerson))?.name || null
  const harnesses = {
    agy: {
      kind: 'agy',
      binary: agyPath ? okResult({ path: agyPath }) : missing,
      authenticated: agyAuth,
      available: !!(agyPath && agyAuth.ok),
      models: modelRows('agy', config),
    },
    muse: {
      kind: 'muse',
      binary: musePath ? okResult({ path: musePath }) : missing,
      authenticated: museAuth,
      available: !!(musePath && museAuth.ok),
      models: modelRows('muse', config),
    },
    claude: {
      kind: 'claude',
      binary: claudePath ? okResult({ path: claudePath }) : missing,
      authenticated: claudeAuth,
      // The declared accounts a launch can select. The login above is the one
      // a launch uses when it selects none.
      accounts: accountRows,
      ...(personAccount || claudeAccountsAuth.defaultAccount ? { defaultAccount: personAccount || claudeAccountsAuth.defaultAccount } : {}),
      ...(claudeAccountsAuth.error ? { accountsError: claudeAccountsAuth.error } : {}),
      available: !!(claudePath && claudeAuth.ok),
      models: modelRows('claude', config),
    },
    codex: {
      kind: 'codex',
      binary: codexPath ? okResult({ path: codexPath }) : missing,
      authenticated: codexAuth,
      available: !!(codexPath && codexAuth.ok),
      models: modelRows('codex', config),
    },
    goose: {
      kind: 'goose',
      binary: goosePath ? okResult({ path: goosePath }) : missing,
      authenticated: gooseAuth,
      available: !!(goosePath && gooseAuth.ok),
      models: modelRows('goose', config, { cursorAvailable }),
    },
  }
  if (usage) {
    const seats = await (deps.usageCache || seatUsage)(previous => (deps.collectSeatUsage || collectSeatUsage)({
      config, env, museConfigHome, musePath, agyPath, previous,
      installed: { claude: !!claudePath, codex: !!codexPath, agy: !!agyPath, muse: !!musePath },
      deps: { run: runner.run },
    }), { waitMs: usageWaitMs })
    // No reading yet (the refresh is still running): no usage on this reply.
    const of = (harness, account = null) => seats?.find(s => s.harness === harness && (s.account || null) === account) || null
    for (const kind of ['codex', 'agy', 'muse']) if (of(kind)) harnesses[kind].usage = of(kind)
    // Non-Gemini models on agy (e.g. opus-agy -> claude-opus-5-5) bill against
    // agy's 3p ("Claude and GPT models") quota group rather than gemini-*.
    const agy3p = of('agy', '3p')
    if (agy3p) {
      harnesses.agy.models = harnesses.agy.models.map(model => (
        !/^gemini/i.test(String(model.id || '')) ? { ...model, usage: agy3p } : model
      ))
    }
    // When a lane selects a default Claude account (e.g. team), a bare Claude
    // mint bills to that account rather than the Keychain login in place.
    const defaultClaudeUsage = of('claude', harnesses.claude.defaultAccount)
    if (defaultClaudeUsage) harnesses.claude.usage = defaultClaudeUsage
    // A mint that names no account gets one per model, so each model shows its own.
    if (harnesses.claude.defaultAccount) {
      harnesses.claude.models = harnesses.claude.models.map(model => {
        const choice = personAccount ? personClaudeAccount({ center: personAccount, accounts: config.accounts, model, seats, fresh: true }) : chooseClaudeAccount({ accounts: config.accounts, agentConfigDir: config.agentConfigDir, model, seats, fresh: true })
        const { center } = choice
        const reading = claudeUsageForModel(of('claude', center), model)
        return { ...model, account: center, ...(choice.waits ? { waits: claudeWaitWarning(choice) } : {}), ...(reading ? { usage: reading } : {}) }
      })
    }
    harnesses.claude.accounts = harnesses.claude.accounts.map(account => (of('claude', account.name) ? { ...account, usage: of('claude', account.name) } : account))
  }
  return {
    schema: 1,
    machine: os.hostname().split('.')[0],
    generated_at: now.toISOString(),
    default: personAccount && personDefaultModel({ config, forPerson }) ? { alias: personDefaultModel({ config, forPerson }) } : config.defaultAlias ? { alias: config.defaultAlias } : (config.modelCatalog?.default ? { alias: config.modelCatalog.default } : null),
    context: {
      cwd: contextCwd,
    },
    harnesses,
  }
}
