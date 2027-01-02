// The daemon's part for agents: starting and watching them, reading what they
// do, their messages, their windows, and what they may do. It is a process of
// its own, which the daemon starts (bin/fleet-daemon.mjs, daemon/part.mjs).
//
// JSONL byte offsets are kept in daemon-cursors.json by session, with the
// file's inode: after a restart reading goes on from there if the inode is
// still the same, because a compaction replaces the file. A session seen for
// the first time is read from its end.
import { retiredRefusal } from './retired-refusal.mjs'
import { chooseClaudeAccount, claudeWaitWarning, personClaudeAccount, personDefaultModel } from '../agent-launch/claude-account-choice.mjs'
import { claudeAccountApplies, claudeLaneAccount, resolveMintClaudeCenter } from '../agent-launch/claude-center.mjs'
import { mintLaneWarning } from '../agent-launch/paper-lane.mjs'
import { agentAccountChoices, automaticWakeAccount, mintForPerson, recordWakeClaudeCenter, resolveWakeClaudeCenter, wakeLaunchConfig } from './wake-center.mjs'
import { createRestart } from './restart-core.mjs'
import { readAppSurface } from './app-surface.mjs'
import { createTransportProgress } from './transport-progress.mjs'
import { resolveSurfaceForPath } from '../shared/agent-surface.mjs'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'url'
import { daemonStateSuffix } from '../shared/daemon-socket-path.mjs'
import {
  CONFIG_DIR as _SHARED_CONFIG_DIR,
  getMachineId,
  getStatusScanMs,
  getJsonlTailIdleMs,
  getMintRegistrationDeadlineMs,
  getNotificationWakeMaxAgeMs,
  getSuggestRestartCooldownMs,
  getFleetServerUrl,
  getServerUrl,
  getActiveEnvName,
} from '../shared/config.mjs'
import { terminalInputAllowedFromConfig } from '../shared/terminal-input-policy.mjs'
import { createLogger } from '../shared/logger.mjs'
import { sendActivityEvents } from '../agent-runtime/activity-send.mjs'
import { createActivityDeliveryCounters, ACTIVITY_DELIVERY_STAGES } from '../shared/activity-delivery-counters.mjs'
import {
  ACTIVITY_HEALTH_BOUNDARIES,
  ACTIVITY_HEALTH_OK,
} from '../shared/activity-health.mjs'
import {
  THINKING_SPINNER_RE, INTERRUPT_HINT_RE, THINKING_SCAN_LINES,
} from '../agent-runtime/status-classifier.mjs'
import {
  decideTerminalWatchExit,
} from '../agent-runtime/daemon-guards.mjs'
import { joinDaemon } from './part.mjs'
import { createPapers } from './papers-client.mjs'
import { createDaemonGitExecutor } from './git-executor.mjs'
import { setProgramRunner } from '../shared/run-program.mjs'
import { checkoutDestination, linkMintCheckout } from './mint-checkout.mjs'
import { resolveMintCwd } from './mint-cwd.mjs'
import { prepareProjectAgentDirectoryMove } from './project-agent-directory-move.mjs'
import { createAgentProjectMove } from './agent-project-move.mjs'
import { claudeSessionHome, createAgentMoveRpc, validateMove } from './agent-move-rpc.mjs'
import { createJsonlIngestor } from './jsonl-ingestor.mjs'
import { actionForSymptom, notificationIsStale, performNotificationSymptomAction, suggestRestartDue } from './notification-symptom-action.mjs'
import { createDeferredNotificationWakes, DEFERRED_WAKE_CAUSE } from './deferred-notification-wakes.mjs'
import { clearChannelGap, noteChannelGapNoOp } from './channel-unreachable.mjs'
import { createNotificationStarts } from './notification-starts.mjs'
import {
  createJsonlProcessBindingReconciler,
  oncePerTurn,
  projectJsonlAgentsFromProcessBindings,
} from './jsonl-local-bindings.mjs'
import { createTerminalRpc } from './terminal-rpc.mjs'
import { createMuseServeSend } from '../agent-runtime/muse-serve-send.mjs'
import { createMuseServeIngest } from '../agent-runtime/muse-serve-ingest.mjs'
import { createAgentRouteResolver } from './agent-route.mjs'
import { createProjectWorkingAgents } from './project-working-agents.mjs'
import { createDaemonApi, observeDaemonHttp2 } from './server-http.mjs'
import { createLocalArtifacts } from './local-artifacts.mjs'
import { createPromptPlan } from './prompt-plan.mjs'
import { createAgentStatus } from './agent-status.mjs'
import { createAgentLiveness, PROCESS as LIVENESS_PROCESS } from './agent-liveness.mjs'
import { createEvidenceAdmission } from './agent-evidence.mjs'
import { createRemoteEvidence } from './remote-evidence.mjs'
import { examineNeverJoinedRow, neverJoinedCutoffIso } from './never-joined.mjs'
import { createAgySupervisor } from './agy-supervisor.mjs'
import { agyCloudStartHandlers } from './agy-cloud-start.mjs'
import { createGooseSupervisor } from './goose-supervisor.mjs'
import { ACTIVITY_NOISE } from '../shared/activity-tool-classification.mjs'
import { createHarnessRuntime } from './harness-runtime.mjs'
import { BUFFER_BACKPRESSURE_PAUSE_AT } from './broker-transport.mjs'
import { EditOperationStore } from './edit-operation-store.mjs'
import { reconcileDaemonRoster } from './roster-reconcile.mjs'
import { createAgentLauncher } from '../agent-launch/agent-launch.mjs'
import { seatInUse } from './harness-background-work.mjs'
import { launchMetadataFromRecipe, launchMintProcess, spawnOptionMetadata } from '../agent-launch/index.mjs'
import { permissionMetadata } from '../agent-launch/permissions.mjs'
import { ensureModesForLiveAgents, rebuildModeFiles, removeModeFiles, setModeForAgent } from '../agent-launch/agent-mode-file.mjs'
import { createCourseLockMirror, removeCourseLockFiles } from '../agent-launch/course-lock-file.mjs'
import { createLocalAgentLedger } from '../agent-launch/local-agent-ledger.mjs'
import { isEnforcedHarness } from '../shared/agent-mode.mjs'
import { exitedPaneOutput, findLiveSessionProcess, listRuntimeSessionNames, listRunningSessionNames, listSessionNames, sessionConfirmedDead, sessionRuntimeState, terminateOwnedTmuxPane, terminateTmuxSession } from '../agent-launch/tmux.mjs'
import { mintSessionName, repoRoot } from '../agent-launch/identity.mjs'
import { resolvePartialMintRuntime } from './partial-mint-runtime-recovery.mjs'
import { resolvePartialMintPermissionAuthority } from './partial-mint-permission-authority.mjs'
import { markAgentDead, wsMintShell } from '../agent-launch/register.mjs'
import { resolveLaunchModelSpec } from '../agent-launch/models.mjs'
import { compilePermissionGrant, normalizePermissionGrant, permissionClampLine, permissionGrantProfileName, resolveSpawnGrant } from '../server/lib/permission-grants.mjs'
import { bindAgentRoute } from '../agent-launch/route-binding.mjs'
import { liveIdentityResolverMap } from '../agent-launch/live-identity-resolvers.mjs'
import { resolveIdentityUntil } from '../agent-launch/resolve-identity-until.mjs'
import { claudeProjectsBaseForConfig, relocateClaudeSession } from '../agent-launch/resume.mjs'
import {
  applyDaemonGrants,
  createPermissionLedger,
  defaultDaemonConfigPath,
  permissionLedgerPathFromDaemonConfig,
  readDaemonConfig,
  readDaemonConfigForCwd,
  resolveSpawnerGrant,
  withDaemonModelAliases,
} from '../agent-launch/permission-ledger.mjs'
import { createDaemonMintCore, launchNeedsIdentityDiscovery, recordedMintIdentity } from './mint-core.mjs'
import { MintStore } from './mint-store.mjs'
import { createDaemonWakeCore } from './wake-core.mjs'
import { assertWakePermissionChangeAllowed, compileWakePermissionProfile } from './wake-permission-profile.mjs'
import { resolveWakeModelOverride, assertWakeModelGrant, validateWakeModelContinuation } from './wake-model.mjs'
import { createLagProfiler } from '../server/lib/lag-profiler.mjs'
import { createContinuousProfiler } from '../server/lib/continuous-profiler.mjs'
import {
  projectWorldsPath,
} from '../shared/project-worlds.mjs'
import { createSharedToolsClient } from './shared-tools-client.mjs'
import { sharedToolsFor } from '../agent-launch/shared-tools.mjs'
import { agentCapFromConfig, askedByPerson, createAgentCapGate, fromThisMachine } from './agent-cap.mjs'
import { createLaunchPressureThrottle, mintPressureReporter } from './launch-pressure-throttle.mjs'
import { recipeForWake } from '../shared/bot-declaration.mjs'
import { cachedSeatUsage, observeClaudeUsage } from '../agent-launch/availability.mjs'
import { claudeSessionLogin, mintSeatVerdictFrom } from './mint-seat-verdict.mjs'
const log = createLogger('daemon')
// Waits here until the daemon has said what this part works with, and until an
// earlier process of this part has ended: two would read and save the same
// progress files.
const part = await joinDaemon({ name: 'agents', log })

// CONFIG_DIR holds daemon configuration, cursors, PID and log files. Defaults to
// ~/.config/tlda. TLDA_CONFIG_DIR plus PROJECTS_DIR lets tests/dev rigs
// start a second daemon without clobbering the live daemon's PID file or JSONL
// tails.
const CONFIG_DIR = _SHARED_CONFIG_DIR
const PROJECT_WORLDS_FILE = projectWorldsPath(_SHARED_CONFIG_DIR)
const DAEMON_CONFIG_FILE = defaultDaemonConfigPath(CONFIG_DIR)
const daemonSpawnConfig = readDaemonConfig(DAEMON_CONFIG_FILE)
const TERMINAL_INPUT_ALLOWED = terminalInputAllowedFromConfig(daemonSpawnConfig)
const BOT_MODEL_SPEC = {
  alias: 'bot',
  id: 'bot',
  model: 'bot',
  harness: 'bot',
  kind: 'bot',
  provider: 'bot',
  group: 'bot',
  level: null,
  description: 'local JavaScript bot harness',
  options: {},
  tags: [],
  available: true,
  verified: true,
}
function getDaemonFleetServerUrl() {
  return getFleetServerUrl()
}
function getDaemonStoreUrl() {
  return getServerUrl()
}
const ACTIVE_ENV = getActiveEnvName()
const MACHINE_ID = getMachineId()
const DAEMON_STATE_SUFFIX = daemonStateSuffix(ACTIVE_ENV)
const CURSORS_FILE = path.join(CONFIG_DIR, `daemon-cursors${DAEMON_STATE_SUFFIX}.json`)
const MUSE_HISTORY_FILE = path.join(CONFIG_DIR, `daemon-muse-history${DAEMON_STATE_SUFFIX}.json`)
// Where a kickoff that never landed leaves its stage and pane tail: the same
// per-agent spawn crash log the CLI launch writes. This is not `crashLogPath`,
// which would also move the launch onto the shell route with crash capture.
const kickoffLogPath = id => path.join(CONFIG_DIR, 'spawn-crashes', `${String(id || 'unknown').replace(/[^A-Za-z0-9_.:-]/g, '_')}.log`)
const SOURCE_BINDINGS_FILE = path.join(CONFIG_DIR, `source-bindings${DAEMON_STATE_SUFFIX}.json`)
const PERMISSION_LEDGER_FILE = permissionLedgerPathFromDaemonConfig(daemonSpawnConfig, CONFIG_DIR)
let _onPermissionLedgerProcessBindingChange = null
let _processBindingEpoch = 0
let _cachedJsonlBindingAgents = null
let _cachedJsonlBindingEpoch = -1
const permissionLedger = createPermissionLedger(PERMISSION_LEDGER_FILE, {
  onProcessBindingChange: event => {
    _processBindingEpoch++
    _cachedJsonlBindingAgents = null
    _onPermissionLedgerProcessBindingChange?.(event)
  },
})
applyDaemonGrants(permissionLedger, daemonSpawnConfig)
const resolveAgentRoute = createAgentRouteResolver({
  permissionLedger,
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
})

// Every window written to disk as a `.cpuprofile`, quiet windows included, so a
// question about any recent interval can be answered afterwards.
const continuousProfiler = createContinuousProfiler({
  dir: path.join(CONFIG_DIR, `profiles-daemon${DAEMON_STATE_SUFFIX}`),
})
continuousProfiler.start().catch(e => {
  console.error('[profiler] FAILED TO START — no daemon profile will be recorded:', e?.message || e)
})

// Supplemental to the profile above: samples on V8's sampler thread and writes a
// ranked report when the event loop stalls past its threshold. It answers what
// was on the stack when the loop jammed, not where the time went.
const lagProfiler = createLagProfiler({
  dir: path.join(CONFIG_DIR, `lag-profiles-daemon${DAEMON_STATE_SUFFIX}`),
})
lagProfiler.start().catch(e => {
  console.error('[lag-profiler] FAILED TO START — daemon stalls will not be captured:', e?.message || e)
})

const EDIT_OPERATION_STORE_FILE = path.join(CONFIG_DIR, `edit-operations${DAEMON_STATE_SUFFIX}.sqlite`)
const PROJECTS_DIR = process.env.PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects')

// The daemon config (fence profiles + model aliases) is re-read from daemon.yaml
// fresh on every loadDaemonLaunchConfig() call — including per-spawn reads in the agent-launch
// module — so edits to daemon.yaml take effect on the NEXT spawn without a daemon restart. Both levers
// ride this single read: withDaemonModelAliases injects daemonConfig.profiles
// (fence) AND daemonConfig.models (aliases) into the config that permission grant
// resolution consumes. Keep-last-good: a malformed daemon.yaml (readDaemonConfig throws) must
// never half-apply — fall back to the last successfully parsed config and warn.
// Running agents' leases are untouched; only new spawns re-read. The startup const
// daemonSpawnConfig still seeds the ledger path + startup grants (those must not
// move without a restart), and seeds _lastGoodDaemon here.
let _lastGoodDaemon = daemonSpawnConfig
function loadDaemonLaunchConfig() {
  let freshDaemon
  try {
    freshDaemon = readDaemonConfig(DAEMON_CONFIG_FILE)
    _lastGoodDaemon = freshDaemon
  } catch (e) {
    log.warn(`daemon config re-read failed, using last good: ${e.message}`)
    freshDaemon = _lastGoodDaemon
  }
  return withDaemonModelAliases({}, freshDaemon)
}

const config = loadDaemonLaunchConfig()
// The daemon is the local relay for the active named environment. The
// environment name selects the complete database/store authority; TLDA_SERVER is
// not a second selector.
const SERVER = getDaemonFleetServerUrl()
const http2Recovery = observeDaemonHttp2({ servers: [SERVER, getDaemonStoreUrl()], log })
const DAEMON_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const daemonApi = createDaemonApi({ server: SERVER, token: part.settings.token })
const TMUX_SOCKET = config.tmuxSocket || null
const launchThrottle = createLaunchPressureThrottle({
  log: message => log.warn(`[launch-throttle] ${message}`),
})
// Reserve where a new process is needed, after existing-runtime recovery.
// A wake for a still-running process must not be refused at the RPC door.
const launchCap = createAgentCapGate({
  readCap: () => agentCapFromConfig(readDaemonConfig(DAEMON_CONFIG_FILE)),
  probe: () => listRuntimeSessionNames({ tmuxSocket: TMUX_SOCKET }),
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  launchThrottle,
  runtimeTimeoutMs: () => getMintRegistrationDeadlineMs(),
  terminate: ownership => terminateOwnedTmuxPane(ownership, { tmuxSocket: TMUX_SOCKET }),
})
const TMUX_ARGS = TMUX_SOCKET ? ['-L', TMUX_SOCKET] : []

const BOOT_ID = part.settings.bootId

let jsonlIngestor
let daemonMintCore

// ---------- daemon state ----------

let _serverReady = false
let agents = []                   // current agent list
let projects = []                 // the projects linked here, as the papers' part last said
let _lastSessionWatcherRosterSig = ''
let jsonlBindingReconciler
let terminalRpc
let activityDeliveryMetricsTimer = null
const desiredTailReconcileTimer = setInterval(() => {
  jsonlIngestor?.reconcileDesiredTails?.()
    .catch(error => log.error(`desired JSONL tail reconciliation failed: ${error?.stack || error?.message || error}`))
}, 30_000)
desiredTailReconcileTimer.unref?.()

const TERMINAL_SIZE_POLL_MS = parseInt(process.env.TLDA_TERMINAL_SIZE_POLL_MS, 10) || 5000

const harnessRuntime = createHarnessRuntime({
  tmuxArgs: TMUX_ARGS,
  log,
})

const daemonActivityDeliveryCounters = createActivityDeliveryCounters({
  origin: 'daemon',
  onChange: () => scheduleActivityDeliveryMetrics(),
})

function scheduleActivityDeliveryMetrics() {
  if (activityDeliveryMetricsTimer) return
  activityDeliveryMetricsTimer = setTimeout(() => {
    activityDeliveryMetricsTimer = null
    sendActivityDeliveryMetrics('counter-change')
  }, 1000)
  activityDeliveryMetricsTimer?.unref?.()
}

function sendActivityDeliveryMetrics(reason = 'snapshot') {
  if (!part.server.connected) return false
  // The broker buffer's depth rides inside metrics: the server stores metrics
  // opaquely per daemon and /api/diagnostics/live-perf serves it back.
  let outbox = null
  try {
    outbox = { pending: part.server.bufferDepth(), warnAt: BUFFER_BACKPRESSURE_PAUSE_AT }
  } catch {
    outbox = null
  }
  return part.server.send({
    type: 'activity-delivery-metrics',
    reason,
    machine_id: MACHINE_ID,
    env_name: ACTIVE_ENV,
    boot_id: BOOT_ID,
    metrics: {
      ...daemonActivityDeliveryCounters.snapshot(),
      ...(outbox ? { outbox } : {}),
    },
  })
}

// ---------- activity event buffer ----------

function bufferActivity(agentId, evts) {
  const daemonReceivedAtMs = Date.now()
  const activeDaemonKey = `${MACHINE_ID}:${ACTIVE_ENV}`
  const activeBinding = permissionLedger.getProcessBinding(agentId, activeDaemonKey)
  // Resolve this batch's source paths from its one binding. Projecting the
  // entire fleet per event blocks source saves behind activity ingestion.
  const agent = projectJsonlAgentsFromProcessBindings(activeBinding ? [activeBinding] : [], {
    daemonKey: activeDaemonKey,
  })[0] || agents.find(item => item.id === agentId)
  const cwd = agent?.cwd || agent?.metadata?.cwd
  daemonActivityDeliveryCounters.record(
    ACTIVITY_DELIVERY_STAGES.JSONL_EXTRACTED,
    { type: 'activity-event' },
    evts.length,
    { agent: agentId }
  )
  const stampedEvents = evts.map(evt => {
    const existing = evt?.daemonReceivedAtMs == null || evt.daemonReceivedAtMs === ''
      ? null
      : Number(evt.daemonReceivedAtMs)
    const stamped = Number.isFinite(existing) ? evt : {
      ...evt,
      daemonReceivedAt: new Date(daemonReceivedAtMs).toISOString(),
      daemonReceivedAtMs,
    }
    const filePath = stamped?.input?.file_path || stamped?.input?.path
    const absolutePath = filePath && (path.isAbsolute(filePath) ? filePath : (cwd ? path.resolve(cwd, filePath) : null))
    const source = absolutePath ? sourceSync.sourceFileForAbsolutePath(absolutePath) : null
    const operation = stamped?.input?.edit_operation
    const files = operation?.files?.map(file => {
      const absolute = path.isAbsolute(file.path) ? file.path : (cwd ? path.resolve(cwd, file.path) : null)
      return absolute ? sourceSync.sourceFileForAbsolutePath(absolute)?.file : null
    }).filter(Boolean)
    const normalizedOperation = operation && files?.length ? {
      ...operation, operation_id: `${agentId}:${operation.operation_id}`, files: [...new Set(files)].map(file => ({ path: file })),
      ...(operation.changes ? { changes: operation.changes.map(change => {
        const absolute = change.path && (path.isAbsolute(change.path) ? change.path : (cwd ? path.resolve(cwd, change.path) : null))
        return { ...change, ...(absolute ? { path: sourceSync.sourceFileForAbsolutePath(absolute)?.file || change.path } : {}) }
      }) } : {}),
    } : null
    if (absolutePath && normalizedOperation) jsonlIngestor.recordEdit(agentId, absolutePath, normalizedOperation)
    const normalized = normalizedOperation ? { ...stamped, input: { ...stamped.input, edit_operation: normalizedOperation } } : stamped
    const surface = (absolutePath && resolveSurfaceForPath(absolutePath)) || (cwd && resolveSurfaceForPath(cwd)) || null
    return {
      ...normalized,
      ...(source ? { project: source.project, sourceFile: source.file } : {}),
      ...(surface ? { surface } : {}),
    }
  })
  // A JSONL line is a per-turn heartbeat. Warm the liveness cache keyed by
  // tmux_session so rpcCheckAlive / wake read "alive" from observed activity,
  // without a fleet-wide background demotion sweep.
  if (activeBinding?.tmuxSession) alivenessCache.set(activeBinding.tmuxSession, true)
  const toolActivity = [...stampedEvents].reverse().find(event =>
    event?.tool && !String(event.tool).startsWith('_'))
  if (activeBinding) {
    const sourceTimes = stampedEvents.map(event => Date.parse(event.ts)).filter(Number.isFinite)
    admitEvidence({
      agentId,
      source: 'transcript',
      atMs: sourceTimes.length ? Math.max(...sourceTimes) : daemonReceivedAtMs,
      activity: 'active',
      ...(toolActivity && typeof toolActivity.tool === 'string' ? { tool: toolActivity.tool } : {}),
    })
  }
  sendMsg({
    type: 'activity-health',
    agent_id: agentId,
    state: ACTIVITY_HEALTH_OK,
    boundary: ACTIVITY_HEALTH_BOUNDARIES.LAST_ACTIVITY,
    reason: 'activity extracted from harness stream',
    ts: new Date(daemonReceivedAtMs).toISOString(),
    last_known_good_at: new Date(daemonReceivedAtMs).toISOString(),
    last_activity_at: new Date(daemonReceivedAtMs).toISOString(),
  })
  return sendActivityEvents(agentId, stampedEvents, sendMsg)
}

function bufferHistoricalActivity(agentId, evts) {
  daemonActivityDeliveryCounters.record(
    ACTIVITY_DELIVERY_STAGES.JSONL_EXTRACTED,
    { type: 'activity-event' },
    evts.length,
    { agent: agentId }
  )
  return sendActivityEvents(agentId, evts.map(event => ({ ...event, historical: true })), sendMsg)
}

// ---------- JSONL ingestion ----------
function currentJsonlBindingAgents() {
  if (_cachedJsonlBindingAgents && _cachedJsonlBindingEpoch === _processBindingEpoch) {
    return _cachedJsonlBindingAgents
  }
  // Summaries, not grants: this is the daemon's hot read, and nothing
  // downstream of it looks at a permission grant.
  const epoch = _processBindingEpoch
  const projected = Object.freeze(
    projectJsonlAgentsFromProcessBindings(permissionLedger.listProcessBindingSummaries(), {
      daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    }),
  )
  if (epoch === _processBindingEpoch) {
    _cachedJsonlBindingAgents = projected
    _cachedJsonlBindingEpoch = epoch
  }
  return projected
}

const editOperationStore = new EditOperationStore(EDIT_OPERATION_STORE_FILE)
jsonlIngestor = createJsonlIngestor({
  configDir: CONFIG_DIR,
  cursorsFile: CURSORS_FILE,
  museHistoryFile: MUSE_HISTORY_FILE,
  projectsDir: PROJECTS_DIR,
  jsonlTranscriptRoots: daemonSpawnConfig.jsonlTranscriptRoots,
  accounts: daemonSpawnConfig.accounts,
  daemonDir: path.join(DAEMON_ROOT, 'bin'),
  log,
  sendMsg,
  sendMsgWithReply,
  isConnected: () => part.server.connected,
  isServerReady: () => _serverReady,
  getAgents: currentJsonlBindingAgents,
  listSessions: rpcListSessions,
  selectAgentKind: harnessRuntime.resolveAgentKind,
  harnessAdapters: harnessRuntime.harnessAdapters,
  permissionLedger,
  bufferActivity,
  getAdmit: () => admitEvidence,
  onClaudeUsage,
  onWatcherCaughtUp: agentId => agentStatus?.armAgent?.(agentId),
  bufferHistoricalActivity,
  getOutboxDepth: () => part.server.bufferDepth(),
  extractActivityEvents: harnessRuntime.extractActivityEvents,
  activityDeliveryCounters: daemonActivityDeliveryCounters,
  editOperationStore,
  jsonlTailIdleMs: getJsonlTailIdleMs(),
  recordMintMarker: marker => {
    if (!daemonMintCore) throw new Error('daemon mint core is not initialized')
    Promise.resolve()
      .then(async () => {
        if (marker.fleet_id) {
          await daemonMintCore.recordSeat(marker.mint_id, {
            fleet_id: marker.fleet_id,
            friendly_name: marker.friendly_name,
          })
        }
        await daemonMintCore.recordSession(marker.mint_id, marker)
      })
      .catch(error => log.error(`mint marker fact write failed for ${marker.mint_id}: ${error.message}`))
  },
  resolveMintFacts: marker => mintStore.get(marker?.mint_id) || mintStore.getByFleetId(marker?.fleet_id),
  machineId: MACHINE_ID,
  envName: ACTIVE_ENV,
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
})

jsonlBindingReconciler = createJsonlProcessBindingReconciler({
  listProcessBindings: () => permissionLedger.listProcessBindingSummaries(),
  sync: agents => jsonlIngestor.sync(agents),
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  log,
})

// Muse serve-mode finished-turn feed: the bridge appends raw view
// notifications to `<stateDir>/view.jsonl`; this tails that file per
// serve-mode muse agent through the same mapping + parser + extractor as the
// durable path. Finished turns only — live progress stays out of scope.
// The durable tail owns an agent's rows while it watches the durable session
// file, so the serve feed advances past (without emitting) any view.jsonl
// bytes for a durable-tailed agent and covers only the rest. Every serve row
// carries a stable muse-serve: operation identity for the server duplicate
// guard; the durable/backfill muse-history: keyspace is untouched.
const museServeIngest = createMuseServeIngest({
  bufferActivity,
  log,
  isDurableTailed: agent => {
    try {
      return !!jsonlIngestor?.hasWatcherForAgent?.(agent, 'muse')
    } catch {
      // Watcher lookup failure must not suppress the serve feed; fall back
      // to emitting (a duplicate row dedupes server-side, a dropped row is
      // lost).
      return false
    }
  },
})

// Programs are started on a worker thread, because starting one holds up the
// thread that does it (shared/run-program.mjs).
const daemonProgramExecutor = createDaemonGitExecutor({ niced: false })
setProgramRunner(daemonProgramExecutor.execFile)

// The linked folders are the papers' part's. What only reads the list of them
// is answered here at once; anything else is a call to that part.
const sourceSync = createPapers({
  settings: { bindingsFile: SOURCE_BINDINGS_FILE, daemonId: `${MACHINE_ID}:${ACTIVE_ENV}`, server: SERVER, token: part.settings.token },
  ask: (...args) => daemon.ask('papers', ...args),
  log,
})

const localArtifacts = createLocalArtifacts({
  getServerUrl: () => getDaemonStoreUrl(),
  getFleetServerUrl: () => getDaemonFleetServerUrl(),
  resolveAgentCwd: agentId => permissionLedger.get(agentId)?.cwd || jsonlIngestor.nativeSubagentCwd(agentId)
    || agySupervisor?.nativeSubagentCwd(agentId),
  resolveCheckout: file => sourceSync.sourceFileForAbsolutePath(file, { forClick: true }),
})

// ---------- terminal RPC facades ----------

function checkSession(session) {
  return terminalRpc.checkSession(session)
}

async function tmux(...args) {
  return terminalRpc.tmux(...args)
}

async function rpcListSessions() {
  return terminalRpc.listSessions()
}

async function gooseKickSend(args) {
  return terminalRpc.gooseKickSend(args)
}

async function rpcCheckAlive(args) {
  return terminalRpc.checkAlive(args)
}

// Step 3 of the notification proposal. The server tells this daemon what it
// observed on its own socket to one of our agents' MCPs — "this is your machine,
// look into it". It carries no remedy and no text to deliver, which is the whole
// point: choosing the remedy is this daemon's job and delivering the
// notification is nobody's job but the channel's.
//
// **This is now where the remedy is chosen**, and it had to become so in the
// same change that deleted the sideband: until that deletion the old path acted
// and this one only recorded, because two live remedies would mean restarting
// agents that are running perfectly well. Delete the old path without this and
// nothing acts at all — a wedged MCP would be observed, recorded, and left
// wedged.
//
// The two jobs, and there are only two. Start a process where there is none, and
// restart one that is unresponsive.
//
//   no process            -> make one            (wake)
//   process, no channel   -> suggest an explicit restart in the live session
//   explicit refusal      -> nothing             (not a liveness fault)
//
// Both actions are idempotent, which is why the server keeps no memory of having
// reported: a process that is already there makes `wake` a no-op, and
// hibernate-and-wake loses nothing — "it's just a blip in the agent's running
// process." `suggest-restart` is the exception this paragraph used to miss: a
// typed notice is a turn, not a no-op, so repeating it re-interrupts an agent
// that is already told. That repeat is gated on a per-agent cooldown below.
//
// It delivers nothing. There is no text in the message and none is constructed
// here: the agent comes up, calls `login()`, and the SERVER hands over the mail.
// That is the whole reason the daemon is out of the notification path.

// Last suggest-restart notice typed per agent id (ms epoch). In-memory by
// design: a daemon restart clears it, and one extra notice per agent after a
// restart is the bounded worst case.
const lastSuggestRestartByAgent = new Map()
// Consecutive no-op remedies for channel-gap symptoms per agent id (see
// daemon/channel-unreachable.mjs). In-memory by design, same as the suggest
// cooldown above: a daemon restart clears it, and the bounded worst case is
// a continuing gap re-firing after two more symptoms.
const channelGapByAgent = new Map()
const notificationStarts = createNotificationStarts({
  readExit: pane => exitedPaneOutput(pane, { tmuxSocket: TMUX_SOCKET }),
  send: sendMsg,
  stopping: () => shutdownStarted,
  log: message => log.warn(`[notification-symptom] ${message}`),
})
function wakeForNotice(agentId, notice, cause = DEFERRED_WAKE_CAUSE) {
  return rpcWake({ fleet_id: agentId, agent_id: agentId, pressureMaxWaitMs: 0 }, { cause, notice })
}
// Notification wakes refused at the agent cap, served when a slot frees
// (daemon/deferred-notification-wakes.mjs). In memory, like the maps above.
const deferredWakes = createDeferredNotificationWakes({
  census: () => launchCap.census(),
  checkPressure: () => launchThrottle.inspectPressure(),
  wake: wakeForNotice,
  sessionOf: agentId => mintStore.resolve(agentId)?.processState?.tmux_session || null,
  maxAgeMs: () => getNotificationWakeMaxAgeMs(),
  log: message => log.warn(`[notification-symptom] ${message}`),
})
// A census every 30 s while a wake is waiting; nothing at all otherwise.
const DEFERRED_WAKE_CENSUS_MS = 30_000
setInterval(() => {
  if (!deferredWakes.size()) return
  deferredWakes.serve().catch(error => log.warn(`[notification-symptom] deferred notification wakes: census failed: ${error?.message || error}`))
}, DEFERRED_WAKE_CENSUS_MS).unref?.()
async function rpcNotificationSymptom({ agent_id, symptom, observed_at, detail, trace_id, sender, by_person = false }) {
  if (!agent_id) throw new Error('missing agent_id')
  if (!symptom) throw new Error('missing symptom')
  log.warn(`[notification-symptom] ${agent_id}: ${symptom}` +
    `${observed_at ? ` observed_at=${observed_at}` : ''}` +
    `${detail?.reason ? ` reason=${detail.reason}` : ''}` +
    `${detail?.deadline_ms ? ` deadline_ms=${detail.deadline_ms}` : ''}`)

  // Whether to act at all. `null` means record and stop — a refusal (the MCP
  // answered, so nothing on this machine is wrong) or a symptom this daemon does
  // not recognise, which must never be guessed into a restart.
  if (!actionForSymptom(symptom)) {
    // A refusal is the MCP answering, so whatever gap was counted is over.
    // An unrecognised symptom is not evidence either way and leaves the
    // count alone.
    if (symptom === 'channel-refused') clearChannelGap(channelGapByAgent, agent_id)
    return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null }
  }

  // An old notice does not justify starting a process. The agent's mail is
  // already in its inbox and the server hands it over at login, so a stale wake
  // buys nothing, and a backlog of them is a wake storm with a delay on it.
  const wakeMaxAgeMs = getNotificationWakeMaxAgeMs()
  if (notificationIsStale(observed_at, Date.now(), wakeMaxAgeMs)) {
    log.warn(`[notification-symptom] ${agent_id}: ${symptom} -> not acted (observed_at ${observed_at} older than ${Math.round(wakeMaxAgeMs / 60000)}m)`)
    return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null, stale: true }
  }

  // A suggest-restart is a typed turn, not a no-op: repeating it faster than
  // the agent can act re-interrupts an agent that is already told. The server
  // reports channel-silent in bursts under load, so without this gate every
  // burst types a notice into every slow pane. Daemon restart clears the map;
  // worst case is one extra notice per agent after a restart.
  if (actionForSymptom(symptom) === 'suggest-restart') {
    const cooldownMs = getSuggestRestartCooldownMs()
    const lastSuggestMs = lastSuggestRestartByAgent.get(agent_id) || 0
    if (!suggestRestartDue(lastSuggestMs, Date.now(), cooldownMs)) {
      const agoMin = Math.round((Date.now() - lastSuggestMs) / 60000)
      log.warn(`[notification-symptom] ${agent_id}: ${symptom} -> not acted (suggest-restart on cooldown, last suggest ${agoMin}m ago)`)
      return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null, cooldown: true }
    }
    lastSuggestRestartByAgent.set(agent_id, Date.now())
  }

  // `by_person`: somebody wrote to this agent and to nobody else, and is waiting.
  const notice = { sender, trace_id, by_person: by_person === true }
  if (actionForSymptom(symptom) === 'ensure-process' && notificationStarts.paused(agent_id)) {
    return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null, paused: true }
  }
  if (actionForSymptom(symptom) === 'ensure-process' && !notice.by_person && deferredWakes.refreshIfPending(agent_id, observed_at, notice)) {
    log.warn(`[notification-symptom] ${agent_id}: ${symptom} -> not acted (its wake is deferred until a slot frees)`)
    return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null, deferred: true }
  }

  try {
    // `ensure-process` converges by being a no-op when the process is already
    // there, and that no-op is the overwhelmingly common outcome for
    // `no-channel`: the agent is sitting in a live tmux session and it is the
    // SOCKET that is gone, not the process. `wakeMint` returns
    // `{ alreadyAlive: true }` and logs nothing, so the log showed 42
    // `no-channel` lines for one agent on 2026-08-27 with no record beside any
    // of them of what this machine did about it — reading as a daemon that
    // ignored the report rather than one whose remedy did not apply.
    //
    // Saying so is not a change of remedy. Whether a live process with no
    // channel should escalate past `ensure-process` is a behaviour question and
    // belongs to docs/notifications-and-liveness.md §"What is not settled".
    let wakeResult = null
    const performed = await performNotificationSymptomAction({
      symptom,
      ensureProcess: async () => { wakeResult = await wakeForNotice(agent_id, notice, `notification with no reader (${symptom})`); return wakeResult },
      suggestRestart: () => terminalRpc.notifyConnectionDisconnected({ agent_id }),
    })
    if (performed) {
      log.warn(`[notification-symptom] ${agent_id}: ${symptom} -> ${performed}`
        + (performed === 'wake' ? ` (${wakeResult?.alreadyAlive ? 'no-op: process already alive' : 'started a process'}`
          + `${wakeResult?.incomplete ? `, but it will not log in: ${wakeResult.incomplete}` : ''})` : ''))
      if (performed === 'wake' && wakeResult?.alreadyAlive) {
        // The gap signature: a live process with no usable channel, and the
        // notification that prompted this report went nowhere. A lone one is
        // a reconnect window; a repeat is emitted so the silence ends here.
        // The remedy is unchanged — still a no-op, correctly — only the
        // visibility is new.
        const gap = noteChannelGapNoOp(channelGapByAgent, agent_id, Date.now())
        if (gap.emit) {
          const since = new Date(gap.sinceMs).toISOString()
          log.warn(`[notification-symptom] ${agent_id}: ${symptom} sustained: live process, no channel (${gap.count} consecutive since ${since})`)
          sendMsg({
            type: 'channel-unreachable',
            agent_id,
            symptom,
            consecutive: gap.count,
            since,
            observed_at: observed_at || null,
            trace_id: trace_id || null,
          })
        }
      } else {
        // A started process, or a socket that exists (suggest-restart runs
        // only for channel-silent), ends any counted gap.
        clearChannelGap(channelGapByAgent, agent_id)
      }
    }
    return { ok: true, agent_id, symptom, recorded: true, acted: true, action: performed, already_alive: wakeResult?.alreadyAlive ?? null }
  } catch (e) {
    if ((e?.code === 'cap-refused' || e?.code === 'memory-pressure-held') && actionForSymptom(symptom) === 'ensure-process') {
      deferredWakes.defer(agent_id, { observedAt: observed_at || null, census: e.census, reason: e.reason || e.message, notice })
      return { ok: true, agent_id, symptom, recorded: true, acted: false, action: null, deferred: true, ...(e.code === 'memory-pressure-held' ? { reason: e.reason || e.message } : {}) }
    }
    // Reported, not thrown, and NOT death. The server is not waiting on this and
    // decides nothing from it; a remedy that failed is this machine's problem to
    // show in its own log. Three pre-login exits also pause message wakes.
    log.warn(`[notification-symptom] ${agent_id}: remedy failed: ${e?.message || e}`)
    return { ok: false, agent_id, symptom, recorded: true, acted: false, error: e?.message || String(e) }
  }
}

let gooseSupervisor
let agySupervisor
const alivenessCache = new Map()

function statusProcessBinding(row) {
  return row ? {
    id: row.id,
    daemonKey: row.daemonKey,
    friendly_name: row.friendlyName,
    tmux_session: row.tmuxSession,
    session_id: row.sessionId,
    runtimeKind: row.sessionKind,
    metadata: { kind: row.sessionKind, model: row.model },
  } : null
}

function onClaudeUsage(agentId, evidence) {
  const facts = mintStore.getByFleetId(agentId)
  if (facts?.processState?.daemon_key !== `${MACHINE_ID}:${ACTIVE_ENV}`) return
  const login = claudeSessionLogin(facts, evidence, _lastGoodDaemon.accounts)
  if (login) observeClaudeUsage(login, evidence)
}

const agentStatus = createAgentStatus({
  tmuxArgs: TMUX_ARGS,
  sendMsg,
  log,
  listSessions: rpcListSessions,
  getAgents: () => permissionLedger.listProcessBindingSummaries()
    .filter(row => row.daemonKey === `${MACHINE_ID}:${ACTIVE_ENV}`)
    .map(statusProcessBinding),
  getAgent: agentId => statusProcessBinding(permissionLedger.getProcessBindingSummary(agentId, `${MACHINE_ID}:${ACTIVE_ENV}`)),
  harnessForAgent: harnessRuntime.harnessForAgent,
  isConnected: () => _serverReady && part.server.connected,
  statusScanMs: getStatusScanMs(),
  onClaudeUsage,
  getAdmit: () => admitEvidence,
  // Each harness answers for the store it actually reads. The JSONL ingestor
  // watches Claude sessions only, so asking it about an agy agent returns an
  // unbound hold and no agy agent could ever present idle evidence.
  getTranscriptEvidence: agentId => agySupervisor && isAgyAgent(agentId)
    ? agySupervisor.inspectIdleEvidence(agentId)
    : jsonlIngestor.inspectIdleEvidence(agentId),
  // Both Claude (JSONL) and agy (SQLite unsettled schedule/background tool rows)
  // report active background tasks and scheduled wakeups to the idle guard.
  getBackgroundWork: (agentId, nowMs) => agySupervisor && isAgyAgent(agentId)
    ? agySupervisor.inspectBackgroundWork(agentId, nowMs)
    : jsonlIngestor.inspectBackgroundWork(agentId, nowMs),
})

function isAgyAgent(agentId) {
  return permissionLedger.getProcessBindingSummary(agentId, `${MACHINE_ID}:${ACTIVE_ENV}`)?.sessionKind === 'agy'
}

// Process liveness: the daemon decides, the server writes down. Every bound
// session is checked, armed or not — bots included — against one tmux probe
// per sweep. Transitions emit `process-liveness`; steady state is silent.
const agentLiveness = createAgentLiveness({
  log,
  sendMsg,
  getBindings: () => permissionLedger.listProcessBindingSummaries()
    .filter(row => row.daemonKey === `${MACHINE_ID}:${ACTIVE_ENV}`)
    .map(row => ({ id: row.id, tmuxSession: row.tmuxSession })),
  checkProcesses: async bindings => {
    const observed = new Map()
    const { probed, names } = await listRunningSessionNames({ tmuxSocket: TMUX_SOCKET })
    if (!probed) return observed
    const running = new Set(names || [])
    await notificationStarts.sweep(running)
    for (const binding of bindings) {
      if (!binding.tmuxSession) {
        observed.set(binding.id, LIVENESS_PROCESS.UNKNOWN)
        continue
      }
      observed.set(binding.id, running.has(binding.tmuxSession) ? LIVENESS_PROCESS.ALIVE : LIVENESS_PROCESS.DEAD)
      if (!running.has(binding.tmuxSession)) void agentMoves.asleep(binding.id)
    }
    return observed
  },
  getAdmit: () => admitEvidence,
  getLaunchMetadata: agentId => launchMetadataForAgent(agentId),
})

// One input path for all status evidence. The probe, transcript tails and
// pane scans admit envelopes; the machines decide; the server is told
// verdicts. Hook and harness-event sources join the same function later.
const admitEvidence = createEvidenceAdmission({ liveness: agentLiveness, activity: agentStatus, log })

// Evidence forwarded from elsewhere: hook bodies the server routes here
// without reading, and server-observed acts (chat, delegate sends). Only
// bound agents are admitted; anything else declines with a reason.
const remoteEvidence = createRemoteEvidence({
  log,
  admit: admitEvidence,
  isBound: agentId => Boolean(permissionLedger.getProcessBindingSummary(agentId, `${MACHINE_ID}:${ACTIVE_ENV}`)),
})

const promptPlan = createPromptPlan({
  tmuxArgs: TMUX_ARGS,
  log,
  sendMsg,
  getAgents: currentJsonlBindingAgents,
  isArmed: agentStatus.isArmed,
  hasActiveTerminalWatch: tmuxSession => terminalRpc?.hasActiveWatch(tmuxSession),
  autoAcceptPrompt: (tmuxSession, reason, acceptKey) => terminalRpc.autoAcceptPrompt(tmuxSession, reason, acceptKey),
})

// Muse serve-mode send routing: serve-bound muse agents take the MSP turn
// path over the bridge socket; every other agent keeps the pty/tmux path.
// The adapter returns null for agents it does not own — never a silent
// fallback — and throws an exact protocol-limitation error when its owner is
// down. Lookup goes through the ledger row (same derivation the reconciler
// feeds the ingestor), never an inferred harness.
const resolveMuseServeSend = createMuseServeSend({
  resolveAgent: ({ agentId } = {}) => {
    const row = agentId ? permissionLedger.get(agentId) : null
    if (!row || row.daemonKey !== `${MACHINE_ID}:${ACTIVE_ENV}`) return null
    if (!row.tmuxSession) return null
    return {
      id: row.id,
      tmux_session: row.tmuxSession,
      metadata: { kind: row.sessionKind, model: row.model },
    }
  },
  log,
})

async function guardAutomaticHibernation({ agentId, tmuxSession, thresholdSeconds }) {
  const hold = (reason, detail = {}) => ({ held: true, reason, observedAtMs: Date.now(), ...detail })
  if (!_serverReady) return hold('transport-reconciling')
  const transport = transportProgress.inspect()
  if (!transport.usable) return hold(transport.reason, { transport })
  const process = await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET })
  // A harness that exited and left its pane at a bare shell is already down.
  // Launches never replace a live pane, so without this the session sits
  // forever: every wake fails on it and every hibernation holds
  // (classroom-deputy-sol, 2026-12-05: 125 failed wakes in one night).
  if (process.probed && !process.runtime && process.shellOnly) {
    return { held: false, reason: 'shell-only-session', terminal: process.terminal, observedAtMs: Date.now() }
  }
  if (!process.probed || !process.runtime) return hold('working-process-unconfirmed')
  if ((process.fleetId && process.fleetId !== agentId) ||
      (process.daemonKey && process.daemonKey !== `${MACHINE_ID}:${ACTIVE_ENV}`)) {
    return hold('working-process-owner-mismatch', { pid: process.runtimePid })
  }
  const activity = await agentStatus.inspectIdle(agentId, thresholdSeconds, tmuxSession)
  if (activity.held) return activity
  const inUse = seatInUse(process, activity.idleSeconds)
  if (inUse) return hold(inUse, { pid: process.workPid ?? null, idleSeconds: activity.idleSeconds })
  const latestTransport = transportProgress.inspect()
  if (!_serverReady || !latestTransport.usable) return hold(latestTransport.reason, { transport: latestTransport })
  return { ...activity, runtimePid: process.runtimePid, terminal: process.terminal }
}

terminalRpc = createTerminalRpc({
  tmuxArgs: TMUX_ARGS,
  log,
  sendMsg,
  resolveMuseServeSend,
  // A kill reaches past the binding only to sessions whose processes are
  // observed carrying the agent's fleet id (terminal-rpc observedExtraSessions).
  observeSessionOwner: async ({ tmuxSession }) => {
    const state = await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET })
    return state.probed && state.runtime ? { fleetId: state.fleetId || null, daemonKey: state.daemonKey || null } : null
  },
  guardAutomaticHibernation,
  pendingMove: id => mintStore.getByFleetId(id)?.launchRecipe?.move?.id,
  detectPrompt: promptPlan.detectPrompt,
  stripAnsi: promptPlan.stripAnsi,
  promptCooldowns: promptPlan.promptCooldowns,
  surfacedPrompts: promptPlan.surfacedPrompts,
  alivenessCache,
  thinkingSpinnerRe: THINKING_SPINNER_RE,
  interruptHintRe: INTERRUPT_HINT_RE,
  thinkingScanLines: THINKING_SCAN_LINES,
  terminalSizePollMs: TERMINAL_SIZE_POLL_MS,
  terminalInputAllowed: TERMINAL_INPUT_ALLOWED,
  decideTerminalWatchExit,
  resolveAgentRoute,
  onArmAgent: agentStatus.armAgent,
  onArmBySession: agentStatus.armBySession,
  onSessionInventoryChanged: reason => agentStatus.scanStatus(reason),
  onSessionKilled: agentId => {
    agentLiveness.noteSessionKilled(agentId)
    void agentMoves.asleep(agentId)
  },
  onPlanModeSeen: promptPlan.scheduleCheckForPlanModePrompt,
  onPlanModeGone: promptPlan.clearPlanMode,
  hasPlanMode: promptPlan.hasPlanMode,
  validateTmuxOwner: ({ agentId, sessionId, tmuxSession }) => {
    const row = permissionLedger.get(agentId)
    if (!row) throw new Error(`tmux endpoint ownership rejected: no daemon ledger row for ${agentId}`)
    if (sessionId && row.sessionId && row.sessionId !== sessionId) {
      throw new Error(`tmux endpoint ownership rejected for ${agentId}: session ${sessionId} does not match ${row.sessionId}`)
    }
    if (!row.tmuxSession) throw new Error(`tmux endpoint ownership rejected: no tmux session recorded for ${agentId}`)
    if (row.tmuxSession !== tmuxSession) {
      throw new Error(`tmux endpoint ownership rejected for ${agentId}: tmux ${tmuxSession} does not match ${row.tmuxSession}`)
    }
    return true
  },
  resolveTerminalAgent: ({ agentId }) => (
    (() => {
      const row = permissionLedger.get(agentId)
      return row?.daemonKey === `${MACHINE_ID}:${ACTIVE_ENV}` ? row : null
    })()
  ),
  // F2 mint-row kill fallback: when no ledger binding exists, kill-session
  // resolves the target from the durable mint row. Ownership is checked
  // against the row's own daemon_key at the kill site.
  daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  resolveMintSession: ({ agentId }) => {
    if (!agentId) return null
    const facts = mintStore.getByFleetId(agentId)
    const state = facts?.processState
    if (!state || typeof state !== 'object') return null
    return {
      tmuxSession: state.tmux_session || null,
      daemonKey: state.daemon_key || null,
      sessionId: facts?.sessionId || state.session_id || null,
      mintId: facts?.mintId || state.mint_id || null,
      harness: state.harness || facts?.launchRecipe?.kind || null,
    }
  },
})

gooseSupervisor = createGooseSupervisor({
  transcriptPathAllowed: jsonlIngestor.transcriptPathAllowed,
  tmuxArgs: TMUX_ARGS,
  log,
  getAgents: currentJsonlBindingAgents,
  harnessForAgent: harnessRuntime.harnessForAgent,
  bufferActivity,
  isNoise: base => ACTIVITY_NOISE.has(base),
  sendText: gooseKickSend,
})
agySupervisor = createAgySupervisor({
  observeChild: jsonlIngestor.observeAgyChild,
  sendNativeEvent: event => sendMsg({ type: 'native-subagent-event', ...event }),
  transcriptPathAllowed: jsonlIngestor.transcriptPathAllowed,
  log,
  getAgents: currentJsonlBindingAgents,
  getBindingEpoch: () => _processBindingEpoch,
  bufferActivity,
  indexEntries: entries => sendMsg({ type: 'jsonl-index', entries }),
  submitStatus: envelope => admitEvidence(envelope),
  recordCommand: (agentId, command, workdir) => jsonlIngestor.recordCommand(agentId, command, workdir),
  isNoise: base => ACTIVITY_NOISE.has(base),
})

const agentLauncher = createAgentLauncher({
  onBeforeLaunch: launch => launchCap.reserve('spawn', { ...launch, byPerson: askedByPerson(launch.requester) }),
  activeEnvName: ACTIVE_ENV,
  configDir: CONFIG_DIR,
  loadDaemonLaunchConfig,
  log,
  machineId: MACHINE_ID,
  permissionLedger,
  sendMsg,
  getProjects: () => projects.map(project => ({
    ...project,
    sourceDir: sourceSync.getSourceDir(project.name),
  })),
  tmux,
  tmuxArgs: TMUX_ARGS,
  tmuxSocket: TMUX_SOCKET,
  // Live session identity resolvers are derived inside the launcher from what
  // harness adapters export. A pending launch has no durable resume identity
  // until its runtime record exists: resolve only the launched runtime's
  // record, never infer identity from the globally newest rollout.
})

const mintStore = new MintStore(path.join(CONFIG_DIR, 'daemon-mints.sqlite'), { defaultEnvName: ACTIVE_ENV })
function stripCompiledPermissionSet(processFact = {}) {
  const { permission_set: _permissionSet, ...rest } = processFact || {}
  return rest
}

async function bindMintSeat(facts, processFact = facts?.processState || {}, createdSource = 'daemon-mint-join') {
  if (!facts?.fleetId) return
  await permissionLedger.set(facts.fleetId, {
    permissionGrant: processFact.permission_grant,
    source: createdSource,
  })
  // No observed session yet: bind the process location WITHOUT a session
  // identity. The liveness machine observes bindings by tmux session, and a
  // grant-only row is invisible to it — without this, unjoined rows are
  // machine-blind and the never-joined sweep (which reads the machine, never
  // probes) stays silent for exactly the class it exists for. Session fields
  // stay null until an observation fills them; every session-reader already
  // gates on sessionId, so the location alone changes no routing.
  if (!facts.sessionId) {
    if (!processFact.tmux_session) return
    permissionLedger.setSessionSync(facts.fleetId, {
      sessionKind: processFact.harness,
      tmuxSession: processFact.tmux_session,
      model: processFact.model,
      machineId: MACHINE_ID,
      envName: ACTIVE_ENV,
      daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
      cwd: processFact.cwd,
      friendlyName: facts.friendlyName,
    })
    return
  }
  permissionLedger.setSessionSync(facts.fleetId, {
    sessionId: facts.sessionId,
    sessionKind: processFact.harness,
    // A wake's launch result says where the session is now; the mint row is
    // updated from it only after this bind, and may still name the old path.
    sessionPath: processFact.session_path || facts.sessionPath,
    tmuxSession: processFact.tmux_session,
    model: processFact.model,
    machineId: MACHINE_ID,
    envName: ACTIVE_ENV,
    daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    cwd: processFact.cwd,
    friendlyName: facts.friendlyName,
  })
}

// Route publication for the mint path. `createAgentLauncher` publishes at its
// own launcher level (`emitAgentRoute`, agent-launch.mjs); `launchMintProcess`
// had no equivalent, so a minted agent got a name, a fleet id and a mailbox
// with nothing routable behind it -- `chat()` reported "recipient has no daemon
// route" and `dismiss` answered "No agent found" by name AND by fleet id.
//
// An addressable agent without a daemon route must not be possible.
//
// DELIBERATELY OUTSIDE `bindMintSeat`, and this is the part to read before
// moving it. That function is local-only by design: `0cb405f00` stripped
// terminal-capability rotation out of it and a durability guard now asserts its
// body contains no `terminalCapability|daemonApi|sendMsg`. Publishing from
// inside it fires that guard, correctly. This sits at the composition point
// instead -- the daemon's own wiring, where MACHINE_ID, ACTIVE_ENV and sendMsg
// already live -- which mirrors where the other launcher publishes.
//
// Checked before writing it, because the guard reads like it forbids exactly
// this: `bindMintSeat` never contained `sendMsg` at any point, and neither
// `agent-launch/index.mjs` nor `daemon/mint-core.mjs` has ever contained
// `agent-route` in any commit in this repository (`agent-launch.mjs`, the
// positive control, has three). So the guard protects the terminal-capability
// deletion, and the mint path's missing route is a gap rather than a decision.
//
// Called from both seat-binding sites so mint and wake cannot drift apart.
// `facts.fleetId` is guaranteed here and is NOT available when
// `launchMintProcess` returns -- `processState.fleet_id` is still null at that
// point, which is why this is not at the launch call sites.
function launchMetadataForAgent(agentId, factsOverride = null) {
  const facts = factsOverride || (agentId ? mintStore.getByFleetId(agentId) : null)
  const ledgerGrant = agentId ? (permissionLedger.get(agentId)?.permissionGrant || null) : null
  if (!facts?.launchRecipe && !ledgerGrant) return null
  return launchMetadataFromRecipe(facts?.launchRecipe || {}, { permissionGrant: ledgerGrant })
}

async function bindMintSeatAndPublishRoute(facts, processFact, createdSource) {
  await bindMintSeat(facts, processFact, createdSource)
  if (!facts?.fleetId) return
  const launchMeta = launchMetadataForAgent(facts.fleetId, facts)
  await bindAgentRoute({
    agentId: facts.fleetId,
    daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    submit: async payload => sendMsg({ type: 'agent-route', ...payload, ...(launchMeta ? { launch_metadata: launchMeta } : {}) }),
  })
}

async function mintProcessAlive(facts) {
  const tmuxSession = facts?.processState?.tmux_session
  if (!tmuxSession) return false
  // A session the ledger binds to other identities and not to this one holds
  // their process, not this mint's. A wake that read it as alive answered
  // "already awake" for an agent with no process.
  if (sessionBoundOnlyToOthers(tmuxSession, facts.fleetId)) return false
  return (await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET })).runtime
}

function sessionBoundOnlyToOthers(tmuxSession, fleetId) {
  if (!fleetId) return false
  const owners = permissionLedger.listProcessBindingSummaries()
    .filter(row => row.tmuxSession === tmuxSession && row.daemonKey === `${MACHINE_ID}:${ACTIVE_ENV}`)
  return owners.length > 0 && !owners.some(row => row.id === fleetId)
}

// The same probe, but reporting whether it managed to look. `mintProcessAlive`
// folds "no runtime" and "could not tell" into one `false`, which is right for a
// caller that will retry and wrong for one that is about to retire an identity.
async function mintProcessConfirmedDead(facts) {
  const tmuxSession = facts?.processState?.tmux_session
  if (!tmuxSession) return true
  return sessionConfirmedDead(await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET }))
}

// P1 never-joined sweep state: (mint_id, verdict) pairs emitted this daemon
// lifetime. Spares re-sends only — server admission is durably idempotent,
// so a restart re-emitting is harmless (acknowledged without re-notice).
const neverJoinedEmitted = new Set()

async function examineOneNeverJoinedRow(facts, source, liveSessionSet = null) {
  // Precondition repair, once per row: rows bound before the sessionless
  // location bind carry a grant-only ledger row the machine cannot observe.
  // Completing the binding is what makes the machine reading below exist;
  // without it the sweep would stay silent for stranded rows forever. Local
  // only — no route publication; the row is unjoined and nothing routes to it.
  if (facts?.fleetId && facts?.processState?.tmux_session) {
    try {
      const binding = permissionLedger.get(facts.fleetId)
      if (binding && !binding.tmuxSession) {
        await bindMintSeat(facts, facts.processState, 'daemon-sweep-rebind')
      }
    } catch (error) {
      // A failed repair defers, never misleads: the row is re-examined (and
      // the repair retried) on the next sweep, and a failed bind must not
      // read as an examined row.
      log.warn(`never-joined rebind failed for ${facts.mintId}: ${error?.message || error}`)
    }
  }
  // The resolver is derived the same way as the wake repair path: an unjoined
  // row's late transcript is found by the same adapter that would have found
  // it at mint. Single attempt — the sweep itself is the retry loop, which is
  // what keeps a discovery deadline from converting "not yet" into "never".
  const harness = facts?.processState?.harness || null
  const lateResolver = harness ? liveIdentityResolverMap()[harness] || null : null
  return examineNeverJoinedRow({
    facts,
    livenessState: agentId => agentLiveness.stateFor(agentId),
    resolveIdentity: lateResolver ? async row => {
      const tmuxSession = row.processState?.tmux_session || null
      if (liveSessionSet && tmuxSession && !liveSessionSet.has(tmuxSession)) return null
      const full = row.launchRecipe ? row : (mintStore.get(row.mintId) || row)
      return lateResolver({
        agent: {
          id: full.fleetId || null,
          mint_id: full.mintId || null,
          friendly_name: full.friendlyName || null,
          session_id: full.sessionId || full.provisionalSessionId || null,
          cwd: full.processState?.cwd || full.launchRecipe?.cwd || null,
          registered_at: full.createdAt || null,
        },
        tmuxSession,
        tmuxArgs: TMUX_ARGS,
        tmuxSocket: TMUX_SOCKET,
        projectsBase: claudeProjectsBaseForConfig(full.launchRecipe?.config || {}),
        accounts: full.launchRecipe?.config?.accounts,
        processOwnedOnly: true,
      })
    } : null,
    adoptIdentity: session => daemonMintCore.recordSession(facts.mintId, session),
    emit: msg => sendMsg(msg),
    emitted: neverJoinedEmitted,
    daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    source,
  })
}

async function sweepNeverJoinedMints() {
  let rows = []
  try {
    rows = mintStore.unjoinedOlderThan(neverJoinedCutoffIso())
  } catch (error) {
    log.warn(`never-joined sweep failed to list mints: ${error?.message || error}`)
    return
  }
  let liveSessionSet = null
  try {
    const listed = await listSessionNames({ tmuxSocket: TMUX_SOCKET })
    if (listed.probed) liveSessionSet = new Set(listed.names)
  } catch { /* fallback to per-row probe */ }
  let emitted = 0
  let joined = 0
  for (const facts of rows) {
    try {
      const verdict = await examineOneNeverJoinedRow(facts, 'daemon-never-joined-sweep', liveSessionSet)
      if (verdict === 'absent' || verdict === 'leaked-alive') emitted += 1
      else if (verdict === 'joined') joined += 1
    } catch (error) {
      // One bad row must not abort the sweep for every other unjoined mint.
      log.warn(`never-joined sweep failed for ${facts?.mintId}: ${error?.message || error}`)
    }
  }
  if (emitted || joined) log.info(`never-joined sweep: examined ${rows.length}, emitted ${emitted}, joined ${joined}`)
}

// F3(a) receive leg: the server declared a launch failed. Examine this
// daemon's mint row for that agent now rather than waiting for the sweep —
// subject to the same launch-latency grace (a +4s failure races the spawn,
// and an absent verdict on a process still starting would be a false
// failure). A live process emits the P1 leaked-alive verdict through the
// normal path; nothing else here kills, fails, or retires anything.
async function rpcLaunchFailedServerSide({ agent_id, agentId } = {}) {
  const fleetId = agent_id || agentId
  if (!fleetId) throw new Error('launch-failed-server-side requires agent_id')
  const facts = mintStore.getByFleetId(fleetId)
  if (!facts || facts.joinedAt) return { ok: true, examined: false, verdict: null }
  if ((facts.createdAt || '') >= neverJoinedCutoffIso()) return { ok: true, examined: false, verdict: null, reason: 'within launch-latency grace' }
  // Late-adopt failures propagate out of the examination (a failed bind must
  // not read as a completed join); the sweep will re-examine the row, so a
  // failure here is a deferred examination, not a lost one.
  try {
    const verdict = await examineOneNeverJoinedRow(facts, 'daemon-launch-failed-notice')
    return { ok: true, examined: true, verdict }
  } catch (error) {
    log.warn(`launch-failed-server-side examination failed for ${fleetId}: ${error?.message || error}`)
    return { ok: true, examined: false, verdict: null, reason: 'examination-failed' }
  }
}

// The bounded evidence a partial mint row can be checked against, in the order
// the daemon already trusts it: the seat's own process binding, any binding
// recorded under the same friendly name, and the tmux session the launch recipe
// would have produced. Each entry names a session to look at; none of them is
// itself permission to adopt one.
function partialMintCandidateSessions(facts) {
  const candidates = []
  const add = (tmuxSession, source, binding = null) => {
    if (tmuxSession) candidates.push({ tmuxSession, source, binding })
  }
  if (facts.fleetId) {
    const row = permissionLedger.get(facts.fleetId)
    if (row) add(row.tmuxSession, 'ledger-fleet-id', row)
  }
  if (facts.friendlyName) {
    for (const row of permissionLedger.listProcessBindings()) {
      if (row.friendlyName === facts.friendlyName) add(row.tmuxSession, 'ledger-friendly-name', row)
    }
    add(mintSessionName(facts.friendlyName, facts.mintId), 'launch-recipe-session')
  }
  return candidates
}

function partialMintExpectedIdentity(facts) {
  const recipe = facts.launchRecipe || {}
  return {
    fleetId: facts.fleetId || null,
    mintId: facts.mintId || null,
    sessionId: facts.sessionId || facts.provisionalSessionId || null,
    friendlyName: facts.friendlyName || null,
    cwd: recipe.cwd || null,
    harness: recipe.kind || null,
    model: recipe.modelSpec?.alias || recipe.model || null,
    envName: facts.envName || ACTIVE_ENV,
    daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  }
}

// What the running process says about itself, not what the mint hopes. The
// probe reads FLEET_ID, TLDA_ENV and FLEET_DAEMON_KEY off the runtime's own
// argv; the harness resolver reads the session the process has open, PID-owned
// rather than by launch window; the ledger row supplies the fields neither of
// those carries. A field nobody observed stays null, so it compares as unknown
// instead of as agreement.
async function partialMintObservedIdentity(facts, candidate) {
  // A ledger row speaks for a runtime only while it is the one row bound to it.
  // Two rows naming the same tmux session, or a row whose session is not the
  // one being adopted, is a ledger that has drifted from the box -- and a fleet
  // id taken from it is then a claim about bookkeeping rather than about the
  // process. It is still compared, so it can still refuse; it just stops being
  // able to authorize the adoption by itself.
  const rowsForSession = permissionLedger.listProcessBindings()
    .filter(row => row.tmuxSession && row.tmuxSession === candidate.tmuxSession)
  const binding = candidate.binding || rowsForSession[0] || null
  const ledgerBindsSingleRuntime = !!binding
    && rowsForSession.length === 1
    && binding.tmuxSession === candidate.tmuxSession
  const harness = binding?.sessionKind || facts.launchRecipe?.kind || null
  const agent = {
    id: candidate.probe?.fleetId || binding?.id || facts.fleetId || null,
    mint_id: facts.mintId || null,
    friendly_name: binding?.friendlyName || facts.friendlyName || null,
    cwd: binding?.cwd || facts.launchRecipe?.cwd || null,
    registered_at: facts.createdAt || null,
  }
  // The resolver comes from what harness adapters export; no harness is named
  // here. Adapters without the export (goose today) resolve nothing, and
  // processOwnedOnly is accepted by every resolver signature (codex honors
  // it; the rest ignore the extra argument).
  let live = null
  const liveResolver = liveIdentityResolverMap()[harness] || null
  if (liveResolver) {
    live = await liveResolver({
      agent,
      tmuxSession: candidate.tmuxSession,
      tmuxArgs: TMUX_ARGS,
      tmuxSocket: TMUX_SOCKET,
      processOwnedOnly: true,
    })
  }
  return {
    fleetId: candidate.probe?.fleetId || binding?.id || null,
    mintId: null,
    sessionId: live?.sessionId || binding?.sessionId || null,
    sessionPath: live?.jsonlPath || binding?.sessionPath || null,
    ledgerBindsSingleRuntime,
    strongFieldSources: {
      fleetId: candidate.probe?.fleetId ? 'runtime-argv' : (binding?.id ? 'ledger' : null),
      sessionId: live?.sessionId ? 'harness-runtime' : (binding?.sessionId ? 'ledger' : null),
    },
    friendlyName: binding?.friendlyName || null,
    cwd: binding?.cwd || null,
    harness,
    model: binding?.model || null,
    envName: candidate.probe?.envName || binding?.envName || null,
    daemonKey: candidate.probe?.daemonKey || binding?.daemonKey || null,
    permissionGrant: binding?.permissionGrant || null,
  }
}

// The one write this path performs, and it is the write the mint was missing:
// the process facts of a runtime that is already up. `recordProcess` is the
// same call the launcher's result goes through, so the session facts and the
// seat binding follow the existing join. Nothing here spawns a process,
// requests a seat, or asks for a session name.
// The grant this runtime is bound under, resolved from the two authorities and
// normalized against this daemon's configuration -- before any write. The
// ordering matters as much as the answer: `recordProcess` persists the process
// fact and only then does `bindSeat` read the grant, so a grant rejected after
// the fact is rejected after the row has already been changed.
function partialMintPermissionGrant(facts, observed = {}) {
  const cwd = observed.cwd || facts.processState?.cwd || facts.launchRecipe?.cwd || null
  const config = withDaemonModelAliases(loadDaemonLaunchConfig(), readDaemonConfigForCwd(cwd))
  return resolvePartialMintPermissionAuthority({
    ledgerGrant: observed.permissionGrant || null,
    ledgerBindsSingleRuntime: !!observed.ledgerBindsSingleRuntime,
    // The recipe recorded on THIS mint row. `persistentLaunchRecipe` keeps
    // `permissionGrant` across restarts precisely so a wake can replay the
    // permissions the mint was issued under.
    recipeGrant: facts.launchRecipe?.permissionGrant ?? null,
    normalizeGrant: grant => normalizePermissionGrant(grant, config),
  })
}

async function recoverPartialMintRuntime(facts) {
  const decision = await resolvePartialMintRuntime({
    facts,
    expectedIdentity: partialMintExpectedIdentity,
    candidateSessions: partialMintCandidateSessions,
    listSessions: () => listSessionNames({ tmuxSocket: TMUX_SOCKET }),
    probeSession: session => sessionRuntimeState(session, { tmuxSocket: TMUX_SOCKET }),
    observeRuntimeIdentity: candidate => partialMintObservedIdentity(facts, candidate),
  })
  const adopting = decision.action === 'rebind' || decision.action === 'enrich'
  if (!adopting) {
    if (decision.action === 'hold') {
      log.warn(`mint ${facts.friendlyName || facts.mintId}: partial-mint recovery held (${decision.reason})`)
    }
    return decision
  }
  const observed = decision.observed || {}

  // Before the write, and it refuses rather than defaulting. A runtime nobody
  // can say what permissions it holds is not one to bind an identity to.
  const authority = partialMintPermissionGrant(facts, observed)
  if (!authority.ok) {
    log.warn(`mint ${facts.friendlyName || facts.mintId}: partial-mint recovery held (${authority.reason})`)
    return {
      action: 'hold',
      reason: authority.reason,
      session: decision.session,
      detail: authority.detail || null,
      examined: decision.examined,
    }
  }

  const expected = partialMintExpectedIdentity(facts)
  const recorded = facts.processState || {}
  // An enrich fills gaps in the fact that is already there. Every identity
  // field is taken from the record first, so completing the binding cannot
  // move the agent onto a different mint, fleet id, name, session or tmux --
  // and `updateProcessState` replaces the stored JSON wholesale, which is why
  // the untouched fields have to be carried through explicitly rather than
  // omitted.
  const enriching = decision.action === 'enrich'
  const processFact = {
    ...recorded,
    mint_id: recorded.mint_id || facts.mintId,
    fleet_id: recorded.fleet_id || expected.fleetId || observed.fleetId || null,
    name: recorded.name || facts.friendlyName || observed.friendlyName || null,
    tmux_session: enriching ? recorded.tmux_session : decision.session,
    cwd: recorded.cwd || observed.cwd || expected.cwd || null,
    harness: recorded.harness || observed.harness || expected.harness || null,
    model: recorded.model || observed.model || expected.model || null,
    session_id: recorded.session_id || observed.sessionId || facts.sessionId || null,
    session_path: recorded.session_path || observed.sessionPath || facts.sessionPath || null,
    permission_grant: authority.grant,
    machine_id: recorded.machine_id || MACHINE_ID,
    env_name: recorded.env_name || ACTIVE_ENV,
    daemon_key: recorded.daemon_key || `${MACHINE_ID}:${ACTIVE_ENV}`,
    alive: true,
  }
  const rebound = await daemonMintCore.recordProcess(facts.mintId, processFact)
  log.info(
    `mint ${facts.friendlyName || facts.mintId}: ${enriching ? 'completed' : 'rebound'} live runtime `
    + `${processFact.tmux_session} (${decision.reason}, grant from ${authority.source}) without spawning`,
  )
  return {
    action: enriching ? 'enriched' : 'rebound',
    reason: decision.reason,
    session: processFact.tmux_session,
    grantSource: authority.source,
    facts: rebound,
  }
}

const sendStartupProblem = (agentId, problem) => sendMsg({ type: 'agent-startup-problem', agent_id: agentId, ...problem })

daemonMintCore = createDaemonMintCore({
  store: mintStore,
  getProjectSourceDir: sourceSync.getSourceDir,
  onBeforeLaunch: launch => launchCap.reserve('mint', { ...launch, byPerson: askedByPerson(launch.requester) }),
  onStartupProblem: sendStartupProblem,
  envName: ACTIVE_ENV,
  recoverExistingRuntime: recoverPartialMintRuntime,
  // The session is this mint's own launch, named by its pre-spawn record.
  terminateRetiredLaunch: ({ tmuxSession }) => terminateTmuxSession(tmuxSession, { tmuxSocket: TMUX_SOCKET }),
  registrationDeadlineMs: getMintRegistrationDeadlineMs(),
  processAlive: mintProcessAlive,
  launchProcess: async params => {
    const launchStartedAt = new Date().toISOString()
    const processFact = await launchMintProcess({
      ...params,
      mintId: params.mint_id,
      fleetId: params.fleet_id,
      requestedKind: params.kind,
      activeEnvName: ACTIVE_ENV,
      machineId: MACHINE_ID,
      tmuxSocket: TMUX_SOCKET,
      kickoffLogPath: kickoffLogPath(params.fleet_id || params.mint_id),
    })
    const recorded = stripCompiledPermissionSet(processFact)
    // Derived, not a harness name. This read `processFact.harness !== 'codex'`,
    // so muse returned here: no discovery, no recordSession(), facts.sessionId
    // stayed null, and mint-core deferred the route forever. The same file
    // already derives this way a hundred lines up.
    const deferredIdentityResolver = liveIdentityResolverMap()[processFact.harness] || null
    if (!launchNeedsIdentityDiscovery(processFact, deferredIdentityResolver)) return recorded
    // A fresh process can be alive before the file that names its session
    // exists: Codex and Muse open it after launch, and claude writes its
    // transcript -- under an isolated CLAUDE_CONFIG_DIR the ingestor never
    // scans -- only on its first turn. Persist the process and grant now;
    // discovery completes the join later. In particular, do not put the
    // global session-tree fallback on the mint's commit path: under machine
    // load that synchronous walk held process_state and the permission grant
    // unwritten for minutes after the agent logged in.
    void resolveIdentityUntil({
      resolve: (opts) => {
        const latest = params.mint_id ? mintStore.get(params.mint_id) : null
        return deferredIdentityResolver({
          ...opts,
          agent: {
            ...opts.agent,
            id: latest?.fleetId || opts.agent.id,
            friendly_name: latest?.friendlyName || opts.agent.friendly_name,
            mint_id: params.mint_id || null,
          },
        })
      },
      agent: {
        id: processFact.fleet_id || params.fleet_id || null,
        mint_id: params.mint_id || null,
        friendly_name: processFact.name || params.name || null,
        session_id: processFact.session_id || processFact.provisional_session_id || null,
        cwd: processFact.cwd,
        registered_at: launchStartedAt,
      },
      tmuxSession: processFact.tmux_session,
      tmuxArgs: TMUX_ARGS,
      tmuxSocket: TMUX_SOCKET,
      // Read only by the claude adapter's exact session-file lookup; every other
      // resolver ignores the extra argument, like processOwnedOnly below.
      projectsBase: claudeProjectsBaseForConfig(params.config || {}),
      accounts: params.config?.accounts,
      processOwnedOnly: true,
      deadlineMs: getMintRegistrationDeadlineMs(),
      isProcessAlive: () => mintProcessAlive({ processState: processFact }),
    }).then(async live => {
      if (!live?.sessionId) return
      await daemonMintCore.recordSession(params.mint_id, {
        session_id: live.sessionId,
        session_path: live.jsonlPath || null,
      })
    }).catch(error => {
      log.warn(`mint ${processFact.name || params.name || params.mint_id}: deferred ${processFact.harness} session discovery failed: ${error.message}`)
    })
    return recorded
  },
  requestSeat: ({ mint_id, name, metadata, launch, fail_if_not_fresh }) => wsMintShell({
    localAgentId: mint_id,
    name,
    tmuxSession: null,
    cwd: launch.cwd,
    // The resolved alias, not the requested string: a mint that names no model
    // still runs on one, and `register.mjs` only writes metadata.model when it
    // is given a value. Sending the request meant every default-model agent
    // reached the roster with no model at all — the agents panel expansion has
    // a model chip and simply had nothing to show. `kind` below already takes
    // the resolved harness for the same reason.
    model: launch.modelSpec?.alias || launch.model,
    effort: launch.effort,
    permissionGrant: launch.permissionGrant,
    kind: launch.kind || 'codex',
    metadata: {
      ...permissionMetadata(launch.permissionGrant),
      ...spawnOptionMetadata(launch, launch.modelSpec),
      ...(metadata || {}),
    },
    failIfNotFresh: fail_if_not_fresh,
    machineId: MACHINE_ID,
    envName: ACTIVE_ENV,
    daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  }),
  bindSeat: async facts => {
    const processFact = facts.processState || {}
    await bindMintSeatAndPublishRoute(facts, processFact, 'daemon-mint-join')
  },
})

const wakeMint = createDaemonWakeCore({
  store: mintStore,
  targetDaemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
  recoverExistingRuntime: recoverPartialMintRuntime,
  retryPolicy: facts => ({
    attempts: 6,
    delayMs: 100,
    confirmExisting: (facts.processState?.harness || facts.launchRecipe?.kind) === 'bot',
  }),
  processAlive: async facts => {
    const tmuxSession = facts.processState?.tmux_session
    if (!tmuxSession) return false
    const state = await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET })
    return state.runtime
  },
  processDaemonKey: async facts => {
    const tmuxSession = facts.processState?.tmux_session
    if (!tmuxSession) return null
    const runtime = await sessionRuntimeState(tmuxSession, { tmuxSocket: TMUX_SOCKET })
    return runtime.daemonKey || facts.processState?.daemon_key || null
  },
  replaceProcess: async facts => {
    const tmuxSession = facts.processState?.tmux_session
    if (!tmuxSession) return false
    return terminateTmuxSession(tmuxSession, { tmuxSocket: TMUX_SOCKET })
  },
  resumeSession: (facts, wakeParams = {}) => launchCap.run('wake', {
    name: facts.friendlyName,
    kind: facts.launchRecipe?.kind,
    harness: facts.launchRecipe?.modelSpec?.harness,
    byPerson: wakeParams.notice?.by_person === true || askedByPerson(wakeParams.requester),
    onRuntimeExited: () => notificationStarts.exited(facts.fleetId, wakeParams.notice),
    onLifecycleEvent: wakeParams.onLifecycleEvent,
    checkWaiting: () => {
      const retired = retiredRefusal(mintStore.get(facts.mintId), facts.mintId)
      if (retired) throw Object.assign(retired, { permanent: true })
    },
    ...(wakeParams.pressureMaxWaitMs !== undefined ? { pressureMaxWaitMs: wakeParams.pressureMaxWaitMs } : {}),
  }, async slot => {
    const ledgerGrant = facts.fleetId ? (permissionLedger.get(facts.fleetId)?.permissionGrant || null) : null
    const wakePermission = compileWakePermissionProfile({
      facts,
      wakeParams,
      ledgerGrant,
      loadDaemonLaunchConfig,
      readDaemonConfigForCwd,
      withDaemonModelAliases,
      compilePermissionGrant,
    })
    const modelOverride = resolveWakeModelOverride({ facts, requestedModel: wakeParams.model, config: wakePermission.config })
    assertWakeModelGrant({ ...wakePermission, override: modelOverride, permissionGrant: ledgerGrant })
    let trackPane
    const processFact = await launchMintProcess({
      ...recipeForWake(facts.launchRecipe, facts.mintId, { repoRoot: repoRoot() }),
      ...modelOverride,
      claudeCenter: wakeParams.claudeCenter ?? facts.launchRecipe?.claudeCenter,
      config: wakeLaunchConfig(facts, wakePermission.config || facts.launchRecipe?.config),
      // The project's lane now, for a session that has to move into one when
      // the agent is placed on an account. A wake with a grant already carries
      // it in `config`; without one, `config` is the recipe as minted.
      ...((wakeParams.claudeCenter ?? facts.launchRecipe?.claudeCenter) !== undefined && !wakePermission.config
        ? { projectAgentConfigDir: withDaemonModelAliases(loadDaemonLaunchConfig(), readDaemonConfigForCwd(wakePermission.cwd)).agentConfigDir || null }
        : {}),
      mintId: facts.mintId,
      fleetId: facts.fleetId,
      name: facts.friendlyName,
      kickoffLogPath: kickoffLogPath(facts.fleetId || facts.mintId),
      // Observed first, provisional second, with the provenance carried so
      // the launch result keeps it: a wake of a never-joined mint resumes
      // the launch emission, and recording that as observed would launder
      // the provisional value through the wake path.
      resumeId: facts.sessionId || facts.provisionalSessionId || null,
      resumeIdObserved: facts.sessionId != null,
      requestedKind: facts.processState?.harness || facts.launchRecipe?.kind || 'codex',
      permissionGrant: wakePermission.permissionGrant,
      permissionSet: wakePermission.permissionSet,
      activeEnvName: ACTIVE_ENV,
      machineId: MACHINE_ID,
      tmuxSocket: TMUX_SOCKET,
      exactTmuxSession: true,
      // F2 record-at-creation, same invariant as mint: a relaunched process
      // names its session before spawning (no-op when unchanged).
      recordPreSpawnSession: ({ tmuxSession, daemonKey }) => {
        slot?.setSession(tmuxSession)
        return mintStore.recordPreSpawnSession(facts.mintId, tmuxSession, daemonKey)
      },
      onBeforeProcessStart: async ({ tmuxSession }) => {
        if (wakeParams.notice) trackPane = await notificationStarts.begin(facts.fleetId, wakeParams.notice)
        slot?.markStarting(tmuxSession)
      },
      onProcessCreated: pane => { slot?.setPane(pane.paneId); trackPane?.(pane) },
      onProcessNotStarted: () => slot?.markNotStarted(),
      onStartupProblem: problem => facts.fleetId && sendStartupProblem(facts.fleetId, problem),
    })
    facts = {
      ...facts,
      launchRecipe: {
        ...(facts.launchRecipe || {}),
        ...modelOverride,
        permissionGrant: wakePermission.permissionGrant || facts.launchRecipe?.permissionGrant || ledgerGrant || null,
      },
    }
    await bindMintSeatAndPublishRoute({ ...facts, processState: processFact }, processFact, 'daemon-wake')
    return processFact
  }),
})

const projectsHere = () => sourceSync.bindingRecords().map(({ project, sourceDir }) => ({ project, sourceDir }))
const agentMoves = createAgentProjectMove({
  store: mintStore,
  ledger: permissionLedger,
  wake: wakeOnAccount,
  changed: agent_id => sendMsg({ type: 'agent-move-changed', agent_id }),
  validate: move => validateMove(move, projectsHere),
  alive: async facts => {
    const session = facts.processState?.tmux_session
    if (!session || sessionBoundOnlyToOthers(session, facts.fleetId)) return null
    const sessions = await listRuntimeSessionNames({ tmuxSocket: TMUX_SOCKET })
    if (!sessions.probed) return null
    if (sessions.names.includes(session)) return true
    // tmux can be gone while the harness is still exiting. It has to be
    // absent from the process table too, including after a daemon restart.
    try {
      const survivor = await findLiveSessionProcess({
        harness: facts.launchRecipe.kind, sessionId: facts.sessionId, mintId: facts.mintId,
        fleetId: facts.fleetId, daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
      })
      return survivor ? null : false
    } catch { return null }
  },
  sessionHome: (facts, to) => claudeSessionHome(facts, to, readDaemonConfigForCwd(to)),
  moveSession: relocateClaudeSession,
  follow: facts => void jsonlIngestor.sync({ agentList: currentJsonlBindingAgents(), paths: [facts.sessionPath] })
    .catch(error => log.error(`following ${facts.friendlyName} after a move failed: ${error.message}`)),
  log,
})

// What a mint resolves before anything else: where it runs, which model, whose
// agent it is, and so which seat it lands on. rpcMint takes its launch from this,
// and the seat check before a mint (seat-usage with `mint`) reads the same, so
// the two cannot disagree about which seat a mint uses.
function resolveMintPlan(params = {}, projectConfig) {
  const cwd = resolveMintCwd({
    cwd: params.cwd,
    project: params.project,
    checkoutBindingId: params.checkoutBindingId,
    getProjectSourceDir: sourceSync.getSourceDir,
  })
  const daemonConfig = projectConfig ?? readDaemonConfigForCwd(cwd)
  const spawnConfig = withDaemonModelAliases(loadDaemonLaunchConfig(), daemonConfig)
  const explicitKind = String(params.kind || '').trim().toLowerCase()
  const {
    permissionRequest: _permissionRequest,
    delegate: _delegate,
    operation_id: _operationId,
    fleet_operation: _fleetOperation,
    id: _transportId,
    ...requestedModelOptions
  } = params.modelOptions && typeof params.modelOptions === 'object' && !Array.isArray(params.modelOptions)
    ? params.modelOptions
    : {}
  const requester = params.requester || { id: 'localhost', human: true }
  const forPerson = mintForPerson({
    requestedFor: params.for,
    requester,
    recordedFor: id => mintStore.resolve(id)?.launchRecipe?.for || null,
  })
  const modelSpec = explicitKind === 'bot'
    ? BOT_MODEL_SPEC
    : resolveLaunchModelSpec(params.model || (!explicitKind || explicitKind === 'claude' ? personDefaultModel({ config: spawnConfig, forPerson }) : null), {
        config: spawnConfig,
        modelOptions: requestedModelOptions,
        effort: params.effort,
      })
  // Whose agent this is, and so which Claude account a new Claude agent bills:
  // an explicit account, else that person's (accounts.claude.people), else the
  // default. The account is recorded whenever one applies, the default
  // included, so the agent's account is a fact of its mint and not a reading of
  // the default switch (which the owner flips). A default mint records it only
  // when the lane is under a declared account: there the launch picks the same
  // tree either way, and elsewhere no account applies to it.
  const mintCenter = claudeAccountApplies({
    kind: explicitKind || modelSpec.harness,
    model: modelSpec.id || params.model,
    harnessOptions: modelSpec.harnessOptions,
  })
    ? resolveMintClaudeCenter({ requestedCenter: params.claudeCenter, forPerson, accounts: spawnConfig.accounts })
    : { center: params.claudeCenter, source: params.claudeCenter === undefined ? 'default' : 'explicit' }
  const held = cachedSeatUsage({ cwd })
  // Nobody picked an account: the owner's one that resets soonest and has usage
  // for this model, where the launch can be placed on an account at all.
  const usage = { accounts: spawnConfig.accounts, model: modelSpec, seats: held.seats, fresh: held.fresh === true }
  const automatic = mintCenter.source === 'person' ? personClaudeAccount({ ...usage, center: mintCenter.center })
    : mintCenter.source === 'default' && mintCenter.center !== undefined
    && claudeLaneAccount(spawnConfig.agentConfigDir, { accounts: spawnConfig.accounts })
    ? chooseClaudeAccount({ ...usage, agentConfigDir: spawnConfig.agentConfigDir })
    : null
  const mintClaudeCenter = mintCenter.source !== 'default' ? mintCenter.center : automatic?.center
  return { cwd, daemonConfig, spawnConfig, explicitKind, requestedModelOptions, modelSpec, requester, forPerson, mintCenter, mintClaudeCenter, automatic, held }
}

// The seat-usage policy for a planned mint, from the reading this daemon holds:
// never a wait (daemon/mint-seat-verdict.mjs).
// Placing the agent on the default account for want of a reading is said in
// the same warning. With every account out, or the person's own, a start that
// picked none is not refused: the agent waits on the one that is back first.
function mintSeatVerdictFor(plan, { force = false } = {}) {
  const result = mintSeatVerdictFrom(plan, plan.held.seats, { force, fresh: plan.held.fresh === true })
  if (plan.automatic?.waits) return { ...result, verdict: { warn: claudeWaitWarning(plan.automatic) } }
  if (!plan.automatic?.fellBack || result.verdict?.refuse) return result
  const note = `Claude account ${plan.automatic.center}: ${plan.automatic.reason}.`
  return { ...result, verdict: { ...result.verdict, warn: [result.verdict?.warn, note].filter(Boolean).join('\n') } }
}

// The base-lane warning for a planned mint (agent-launch/paper-lane.mjs), read
// by the mint itself and by the seat check before it, like the seat verdict.
function mintLaneWarningFor(plan, params = {}) {
  return mintLaneWarning({
    project: params.project, cwd: plan.cwd, bindings: sourceSync.bindingRecords(),
    agentConfigDir: plan.spawnConfig.agentConfigDir, accounts: plan.spawnConfig.accounts,
    permissionRequest: params.permissionRequest, defaultProfile: plan.daemonConfig?.default || null,
  })
}

function resolveMintGrant({ cwd, daemonConfig, spawnConfig, requester, modelSpec }, permissionRequest) {
  const spawnerGrant = resolveSpawnerGrant({
    permissionLedger,
    requester,
    localDaemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    daemonConfig,
    spawnConfig,
  })
  const defaultProfile = daemonConfig?.default || null
  const grantConfig = defaultProfile
    ? { ...spawnConfig, projectPermissionProfiles: { ...(spawnConfig.projectPermissionProfiles || {}), [cwd]: defaultProfile } }
    : spawnConfig
  return resolveSpawnGrant({
    permissionRequest,
    requester,
    spawnerPermissionSet: compilePermissionGrant(grantConfig, spawnerGrant.permissionGrant, { cwd }),
    spawnerPermissionProfile: permissionGrantProfileName(spawnerGrant.permissionGrant),
    spawnerPermissionGrant: spawnerGrant.permissionGrant,
    model: modelSpec.id,
    kind: modelSpec.harness,
    modelCap: modelSpec.cap || null,
    config: grantConfig,
    cwd,
  })
}

async function rpcMint(params = {}) {
  const plan = resolveMintPlan(params)
  const { cwd, daemonConfig, spawnConfig, explicitKind, requestedModelOptions, modelSpec, requester, forPerson, mintCenter, mintClaudeCenter, automatic } = plan
  if (automatic) log.info(`mint ${params.friendly_name || params.name || '(unnamed)'}: Claude account ${automatic.center}: ${automatic.reason}`)
  const refusal = agentLauncher.mintGuidanceRefusal({ cwd, config: daemonConfig, kind: explicitKind || modelSpec.harness, claudeCenter: mintClaudeCenter })
  if (refusal) return refusal
  const laneWarning = mintLaneWarningFor(plan, params)
  if (laneWarning) log.warn(laneWarning)
  const grant = resolveMintGrant(plan, params.permissionRequest)
  const mintClampLine = permissionClampLine(grant.permissionClamp)
  if (mintClampLine) {
    log.warn(`mint ${params.friendly_name || params.name || '(unnamed)'}: ${mintClampLine}`)
  }
  // An exhausted seat refuses the mint unless the caller passed force; a low one
  // mints with a warning on the reply. Every mint reaches this (delegate, CLI,
  // Mint UI), before anything is reserved or launched.
  const { verdict: seatVerdict } = mintSeatVerdictFor(plan, { force: params.force === true })
  if (seatVerdict?.refuse) {
    log.warn(`mint ${params.friendly_name || params.name || '(unnamed)'} refused: ${seatVerdict.refuse}`)
    return { ok: false, reason: 'seat-exhausted', code: 'seat-exhausted', error: `mint refused: ${seatVerdict.refuse}` }
  }
  const failIfNotFresh = !!params.failIfNotFresh || !!params.fail_if_not_fresh
  let preReservedBotFleetId = null
  const cleanupPreReservedBotSeat = async reason => {
    if (!preReservedBotFleetId) return
    try {
      await markAgentDead(preReservedBotFleetId)
    } catch (e) {
      log.warn(`mint ${params.friendly_name || params.name || '(unnamed)'}: could not mark pre-reserved bot shell ${preReservedBotFleetId} dead after ${reason}: ${e.message}`)
    }
  }
  // A named bot mint that already recorded an identity is the same bot starting
  // again, not a new one, so it launches under the identity it has. mint-core makes
  // exactly this check before requesting a seat; the bot pre-reservation below runs
  // outside it, and without the same check every restart asks the allocator for a
  // fresh agent named after the bot. The shell that request creates then holds the
  // name, so the next restart cannot have it — the launcher competes with its own
  // child, and loses to itself every time.
  const recordedBotMint = explicitKind === 'bot' && !(params.fleet_id || params.agent_id)
    ? recordedMintIdentity(mintStore, params.mint_id)
    : null
  if (recordedBotMint) {
    params = {
      ...params,
      fleet_id: recordedBotMint.fleetId,
      friendly_name: recordedBotMint.friendlyName || params.friendly_name || params.name || null,
      botName: params.botName || params.bot_name || params.name || null,
    }
  }
  if (explicitKind === 'bot' && !(params.fleet_id || params.agent_id)) {
    const requestedName = params.friendly_name || params.name || null
    const mintId = params.mint_id || randomUUID()
    const botSeat = await wsMintShell({
      localAgentId: mintId,
      name: requestedName,
      tmuxSession: null,
      cwd,
      model: 'bot',
      kind: 'bot',
      metadata: params.metadata || null,
      failIfNotFresh,
      machineId: MACHINE_ID,
      envName: ACTIVE_ENV,
      daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`,
    })
    const assignedFleetId = botSeat?.fleet_id || botSeat?.server_agent_id || botSeat?.agent?.id || null
    if (!assignedFleetId) throw new Error('bot mint returned no fleet_id')
    const assignedName = botSeat?.friendly_name || botSeat?.assigned_name || botSeat?.agent?.friendly_name || requestedName
    preReservedBotFleetId = assignedFleetId
    if (failIfNotFresh && requestedName && assignedName !== requestedName) {
      await cleanupPreReservedBotSeat(`name changed to ${assignedName || '(none)'}`)
      throw new Error(`Mint name "${requestedName}" is unavailable: mint-shell assigned "${assignedName || '(none)'}" instead. Wake the existing agent.`)
    }
    params = {
      ...params,
      mint_id: mintId,
      fleet_id: assignedFleetId,
      friendly_name: assignedName,
      botName: params.botName || params.bot_name || requestedName,
    }
  }
  const resolvedEffort = params.effort ?? modelSpec.normalizedOptions?.effort ?? null
  const resolvedOptionMeta = spawnOptionMetadata(
    { effort: resolvedEffort, modelOptions: requestedModelOptions },
    modelSpec,
    spawnConfig,
  )
  const mintMetadata = {
    ...permissionMetadata(grant.permissionGrant),
    ...resolvedOptionMeta,
    ...(params.metadata || {}),
  }
  let facts
  try {
    facts = await daemonMintCore.mint({
      project: params.project,
      checkoutBindingId: params.checkoutBindingId,
      mint_id: params.mint_id || null,
      fleet_id: params.fleet_id || params.agent_id || null,
      name: params.friendly_name || params.name || null,
      metadata: mintMetadata,
      request_seat: !(params.fleet_id || params.agent_id),
      fail_if_not_fresh: failIfNotFresh,
      onLifecycleEvent: params.onLifecycleEvent ?? mintPressureReporter(params, sendMsg),
      launch: {
        name: params.friendly_name || params.name || null,
        model: params.model,
        modelSpec,
        modelOptions: resolvedOptionMeta.modelOptions,
        launchWarnings: resolvedOptionMeta.launchWarnings,
        config: spawnConfig,
        kind: params.kind || modelSpec.harness,
        botScript: params.botScript || params.bot_script || params.script || null,
        botName: params.botName || params.bot_name || null,
        botPidFile: params.botPidFile || params.bot_pid_file || null,
        botHeartbeatFile: params.botHeartbeatFile || params.bot_heartbeat_file || null,
        botWaitChannel: params.botWaitChannel || params.bot_wait_channel || null,
        // The bot's declared `env:`. Both ends of this were already built --
        // agent-launch/index.mjs threads `botEnv` through and the bot harness
        // emits it -- and this object, the transport between them, simply did not
        // list the field. It sits in the launch recipe, so a wake replays the
        // same settings rather than starting the bot unconfigured.
        botEnv: params.botEnv || params.bot_env || null,
        cwd,
        effort: resolvedEffort,
        mode: params.mode,
        permissionRequest: params.permissionRequest,
        permissionGrant: grant.permissionGrant,
        permissionSet: grant.permissionSet,
        acknowledgeNoSecurity: params.acknowledgeNoSecurity,
        requester: params.requester,
        ...(forPerson ? { for: forPerson } : {}),
        ...(mintClaudeCenter !== undefined ? { claudeCenter: mintClaudeCenter, claudeCenterSource: mintCenter.source } : {}),
      },
    })
  } catch (e) {
    await cleanupPreReservedBotSeat(e.message || 'launch failed')
    throw e
  }
  if ((params.failIfNotFresh || params.fail_if_not_fresh) && facts.registrationError) {
    throw new Error(facts.registrationError)
  }
  const joined = !!facts.joinedAt
  const launchedPendingIdentity = !joined && !!facts.fleetId && !!facts.processState
  // A mint that gives up returns; it does not throw. Every cleanup here was
  // written as a `catch`, so the pre-reserved bot shell survived a failure
  // expressed as a return value. That branch was unreachable while both mint
  // retry loops were unbounded -- mint() could not return un-joined -- and
  // bounding them is what makes it reachable, so it is closed in the same
  // change.
  //
  // Only when nothing is running under it. An un-joined mint whose process is
  // alive is an agent that has not bound yet, and it can still bind through the
  // login marker; marking its seat dead would retire a live agent's identity.
  //
  // Confirmed dead, not merely not-confirmed-alive. The probe answers `runtime:
  // false` both when the session is empty and when it could not look -- a missing
  // tmux socket, or `ps` exceeding its 5s timeout, which is likeliest exactly when
  // the box is loaded and mints are already failing. Read as a plain boolean it
  // retires the identity of a live agent on a slow `ps`, which is the outcome the
  // paragraph above exists to prevent. Not looking is not evidence of absence.
  if (!joined && await mintProcessConfirmedDead(facts)) {
    await cleanupPreReservedBotSeat(facts.registrationError || 'launched but never joined the fleet')
  }
  return {
    ok: joined || launchedPendingIdentity,
    pending: launchedPendingIdentity || undefined,
    mint_id: facts.mintId,
    fleet_id: facts.fleetId,
    agent_id: facts.fleetId,
    name: facts.friendlyName,
    // Which daemon prepared this mint. The bot path above already hands these
    // three to wsMintShell, so the daemon has always known them — it just did
    // not say so on the way back. Their absence is why the route-proof gate was
    // reverted twice on 08-11: the real success path returned no proof and so
    // failed identically to the denial path, which no denial test can catch.
    machine_id: MACHINE_ID,
    env_name: ACTIVE_ENV,
    daemon_key: `${MACHINE_ID}:${ACTIVE_ENV}`,
    tmux_session: facts.processState?.tmux_session || null,
    session_id: facts.sessionId,
    provisional_session_id: facts.provisionalSessionId || null,
    joined,
    ...(!joined && !launchedPendingIdentity ? {
      reason: facts.registrationError ? 'registration-deferred' : 'join-failed',
      error: facts.registrationError || `mint ${facts.mintId} launched but never joined the fleet`,
    } : {}),
    registration_deferred: !!facts.registrationError,
    registration_error: facts.registrationError || null,
    permission_grant: grant.permissionGrant,
    permission_clamp: grant.permissionClamp || null,
    // The alias the agent will actually run as, resolved here because this is
    // the side that holds the daemon config. The server stamps the mint row
    // from this; its own resolution can only guess, since it has no config.
    model: modelSpec.alias || null,
    effort: resolvedEffort,
    model_options: resolvedOptionMeta.modelOptions,
    launch_warnings: resolvedOptionMeta.launchWarnings || null,
    seat_warning: seatVerdict?.warn || null,
    lane_warning: laneWarning,
    options_recorded: true,
    launch_metadata: {
      ...(modelSpec.alias ? { model: modelSpec.alias } : {}),
      ...(grant.permissionGrant ? { permissionGrant: grant.permissionGrant } : {}),
      ...resolvedOptionMeta,
    },
  }
}

// A wake that names no account, on the one chosen now when nobody picked the
// agent's (automaticWakeAccount). Choosing never fails a wake: without a
// choice the agent comes back on the account it has.
async function wakeOnAccount(params) {
  const facts = mintStore.resolve(params.mint_id || params.mintId || params.fleet_id || params.fleetId || params.name)
  if (!params.notice) notificationStarts.clear(facts?.fleetId)
  if (params.claudeCenter !== undefined || !facts?.launchRecipe?.claudeCenter) return wakeMint(params)
  const { cwd } = facts.launchRecipe
  let choice = null
  try {
    const config = withDaemonModelAliases(loadDaemonLaunchConfig(), cwd ? readDaemonConfigForCwd(cwd) : {})
    const held = cachedSeatUsage({ cwd })
    choice = automaticWakeAccount({
      facts, accounts: config.accounts, seats: held.seats, fresh: held.fresh === true,
      model: params.model ? resolveLaunchModelSpec(params.model, { config }) : undefined,
    })
  } catch (error) {
    log.warn(`wake ${facts.friendlyName || facts.fleetId}: kept Claude account ${facts.launchRecipe.claudeCenter}; choosing one failed: ${error.message}`)
  }
  if (!choice || (choice.center === facts.launchRecipe.claudeCenter) || await mintProcessAlive(facts)) return wakeMint(params)
  log.info(`wake ${facts.friendlyName || facts.fleetId}: Claude account ${facts.launchRecipe.claudeCenter} -> ${choice.center}: ${choice.reason}`)
  const out = await wakeMint({ ...params, claudeCenter: choice.center })
  if (out?.ok && out.resumed) recordWakeClaudeCenter({ store: mintStore, mintId: facts.mintId, center: choice.center, source: 'default', result: out })
  return out
}

async function rpcWake(params = {}, { cause = 'unstated', local = false, notice = null } = {}) {
  const identifier = params.mint_id || params.mintId || params.fleet_id || params.fleetId || params.name
  const facts = mintStore.resolve(identifier)
  // Every wake says who asked. A wake the log cannot explain is a loop nobody
  // can find: the teacher bot was started 13,356 times from 2026-10-31 and the
  // only trace here was its liveness flapping.
  log.info(`wake requested: agent=${facts?.fleetId || identifier} name=${facts?.friendlyName || '?'} cause=${cause}`)
  // A retired identity does not get a process. Every wake reaches this one
  // function -- the server RPC, the notification-symptom remedy, and the local
  // lifecycle socket -- so refusing here closes all three, and the local socket
  // is the one that mattered: it logs nothing on success, so it once started a
  // process for an agent 40s after a human killed it and left no record at all.
  // That process then ran for 27 minutes looking awake while every login it
  // made was refused and six messages to it were dropped.
  //
  // Named with the verb that resolves it, because the caller cannot see the
  // mint row: a wake refusal that said only "retired" would send the reader
  // looking for a flag they have no way to read.
  const retired = retiredRefusal(facts, identifier)
  if (retired) throw retired
  const claudeCenter = resolveWakeClaudeCenter({ facts, requestedCenter: params.claudeCenter, accounts: loadDaemonLaunchConfig().accounts })
  if (claudeCenter !== undefined && await mintProcessAlive(facts)) {
    throw new Error(`wake refused for "${facts.friendlyName}": the existing runtime is still alive; hibernate it before selecting an account`)
  }
  await assertWakePermissionChangeAllowed({ facts, wakeParams: params, processAlive: mintProcessAlive })
  if (params.model && params.model !== facts?.launchRecipe?.model) {
    const cwd = facts?.launchRecipe?.cwd
    const config = withDaemonModelAliases(loadDaemonLaunchConfig(), readDaemonConfigForCwd(cwd))
    const permissionGrant = facts?.fleetId ? permissionLedger.get(facts.fleetId)?.permissionGrant : null
    await validateWakeModelContinuation({ facts, requestedModel: params.model, wakeParams: params, config, permissionGrant, processAlive: mintProcessAlive })
  }
  // Recovery for an agent that never joined. Was codex-only, which meant a
  // muse agent that missed discovery at mint time could never get it back --
  // waking it did not repair the route. Every muse agent minted before this
  // was therefore a permanent write-off rather than a retry.
  const wakeIdentityResolver = facts?.processState?.harness
    ? liveIdentityResolverMap()[facts.processState.harness] || null
    : null
  if (
    wakeIdentityResolver
    && !facts.joinedAt
    && await mintProcessAlive(facts)
  ) {
    const live = await resolveIdentityUntil({
      resolve: wakeIdentityResolver,
      agent: {
        id: facts.fleetId || null,
        mint_id: facts.mintId || null,
        friendly_name: facts.friendlyName || null,
        session_id: facts.sessionId || facts.provisionalSessionId || null,
        cwd: facts.processState.cwd,
        registered_at: facts.createdAt,
      },
      tmuxSession: facts.processState.tmux_session,
      tmuxArgs: TMUX_ARGS,
      tmuxSocket: TMUX_SOCKET,
      projectsBase: claudeProjectsBaseForConfig(facts.launchRecipe?.config || {}),
      accounts: facts.launchRecipe?.config?.accounts,
      processOwnedOnly: true,
      deadlineMs: getMintRegistrationDeadlineMs(),
      isProcessAlive: () => mintProcessAlive(facts),
    })
    if (live?.sessionId) {
      await daemonMintCore.recordSession(facts.mintId, {
        session_id: live.sessionId,
        session_path: live.jsonlPath || null,
      })
    }
  }
  const previous = facts?.launchRecipe?.claudeCenter
  const started = new Date().toISOString()
  const out = await agentMoves.wake({ ...params, notice })
  recordWakeClaudeCenter({ store: mintStore, mintId: facts?.mintId, center: claudeCenter, result: out })
  // Local wakes bypass the server move route. Only announce a confirmed
  // change, dated before the resume so a fresh refusal survives the reply.
  const account = local && out?.ok && out.resumed && facts?.fleetId
    ? mintStore.get(facts.mintId)?.launchRecipe?.claudeCenter : null
  if (account && previous && account !== previous) {
    try {
      const sent = await sendMsg({ type: 'wake-account-moved', agent_id: facts.fleetId, account, ts: started })
      if (!sent) throw new Error('the daemon transport did not accept the account change')
    } catch (error) {
      out.lifecycle_errors = [...(out.lifecycle_errors || []), {
        event: 'wake-account-moved', error: `${facts.fleetId} resumed on ${account} at ${started}, but the previous limit may still show. ${error.message}`,
      }]
    }
  }
  await announceWakeBaseResolution(out)
  await recordWakeProvisionalSession(facts?.mintId, out)
  const wokenAgentId = out?.fleet_id || out?.fleetId || facts?.fleetId || null
  deferredWakes.noteWoken(wokenAgentId, cause)
  const launchMeta = launchMetadataForAgent(wokenAgentId, mintStore.resolve(identifier) || facts)
  return launchMeta ? { ...out, launch_metadata: launchMeta } : out
}

// A wake that relaunched fresh rotated the provisional identity: the launch
// emission names a new session while the column still holds the abandoned
// one, and the next wake would resume the stale id into a loud stale-session
// failure. wake-core persists the process fact but never touches identity
// columns, so the column update is this post-step. Best effort by the same
// contract as the announcement: the wake already succeeded.
async function recordWakeProvisionalSession(mintId, out) {
  const rotated = out?.provisional_session_id || out?.provisionalSessionId || null
  if (!mintId || !rotated) return
  try {
    mintStore.updateProvisionalSession(mintId, rotated)
  } catch (error) {
    // The wake already succeeded: failing it on a stale bookkeeping column
    // would report a live recovery as a failure. Next wake re-derives.
    log.warn(`wake provisional session record failed for ${mintId}: ${error?.message || error}`)
  }
}

// A wake that resumed under a non-configured base substituted surfaces: the
// agent runs on the base that owns its session, not the lane bundle its
// config names. The substitution must be announced, never silent — push the
// verdict to the server, which parks it where the agent's login hands it
// over and records it on the row. Best effort by contract: the wake already
// succeeded, and a failed announcement must never fail it.
async function announceWakeBaseResolution(out) {
  const agentId = out?.fleetId || out?.fleet_id || null
  if (!out?.session_base_mismatch || !agentId) return
  try {
    await sendMsg({
      type: 'wake-base-resolved',
      agent_id: agentId,
      session_id: out?.sessionId || out?.session_id || null,
      resolved: {
        kind: out.session_base_kind || null,
        name: out.session_base_name || null,
        path: out.session_base || null,
      },
      configured: { path: out.session_base_configured || null },
      daemon_key: `${MACHINE_ID}:${ACTIVE_ENV}`,
      ts: new Date().toISOString(),
    })
  } catch (error) {
    // The wake already succeeded: failing it on a lost announcement would
    // report a delivered recovery as a failure.
    log.warn(`wake-base-resolved push failed for ${agentId}: ${error?.message || error}`)
  }
}

// The server's retirement verdict, applied to this box's processes.
//
// When an agent is killed, any process still running for it is stopped too.
// Death already meant no delivery; it now also means no process, so the
// daemon's "a process exists, therefore awake" and the server's "this identity
// is dead" can no longer disagree forever.
//
// The daemon decides nothing here. The server owns `dead` and this writes down
// what it is told, which is the same contract as the never-joined admission in
// the other direction. Recording before killing is deliberate: the flag is what
// stops the NEXT wake, so a kill that fails must still leave the identity
// refusing to start rather than silently killable-but-wakeable.
function withLocalAgentIdResolver(fn) {
  let ownedLedger = null
  try {
    const ledgerDb = path.join(CONFIG_DIR, 'fleet-daemon.db')
    if (fs.existsSync(ledgerDb)) ownedLedger = createLocalAgentLedger(ledgerDb)
  } catch {
    ownedLedger = null
  }
  const resolveLocalAgentId = fleetId => {
    if (!fleetId) return null
    const fromMint = mintStore.getMintIdByFleetId(fleetId) || null
    if (fromMint) return fromMint
    try { return ownedLedger?.get?.(fleetId)?.localAgentId || null } catch { return null }
  }
  try {
    return fn(resolveLocalAgentId)
  } finally {
    try { ownedLedger?.close?.() } catch { /* already closed */ }
  }
}

function rpcSetAgentInteractionMode({ agent_id, mode, revision, set_by }) {
  if (!agent_id) throw new Error('set-agent-interaction-mode requires agent_id')
  return withLocalAgentIdResolver(resolveLocalAgentId => {
    const localAgentId = resolveLocalAgentId(agent_id)
    const out = setModeForAgent({
      fleetId: agent_id,
      localAgentId,
      mode,
      setBy: set_by || 'server',
      revision: revision ?? null,
    })
    if (out.failed?.length) {
      throw new Error(`interaction mode write failed for ${agent_id}: ${out.failed.map(f => `${f.id}: ${f.error}`).join('; ')}`)
    }
    return { ok: true, mode: out.mode, written: out.written }
  })
}

function rpcSyncAgentInteractionModes({ rows }) {
  const list = Array.isArray(rows) ? rows : []
  const outcome = withLocalAgentIdResolver(resolveLocalAgentId =>
    rebuildModeFiles(list, { setBy: 'daemon-rebuild', resolveLocalAgentId }),
  )
  const wrote = outcome.filter(r => r.ok).length
  const failed = outcome.filter(r => !r.ok).length
  log.info(`interaction modes synced from server: ${list.length} agent rows, ${wrote} files written${failed ? `, ${failed} failed` : ''}`)
  return { ok: true, rows: list.length, wrote, failed }
}

// The course lock (shared/course-lock.mjs). The server says which of this
// daemon's agents belong to the course; the course root is this machine's own
// checkout of the course project, null when it is not linked here.
const courseLockMirror = createCourseLockMirror()
let lastCourseLockSyncSignature = null

async function rpcSyncCourseLock({ courseProject = null, rows = [] } = {}) {
  const courseRoot = courseProject ? sourceSync.getSourceDir(courseProject) || null : null
  const courseOnly = (Array.isArray(rows) ? rows : []).filter(row => row?.course === true && row.fleetId)
  // Reuse the already-open permissionLedger + mintStore rather than opening a
  // fresh SQLite handle and issuing hundreds of synchronous queries on every
  // roster broadcast, and skip unchanged payloads so bursty syncs do not block
  // the daemon event loop behind idle hibernate RPCs.
  const courseRows = courseOnly.map(row => {
    let localAgentId = null
    try {
      localAgentId = mintStore.getMintIdByFleetId(row.fleetId)
        || permissionLedger.get(row.fleetId)?.localAgentId
        || null
    } catch {
      localAgentId = null
    }
    return { ...row, localAgentId }
  })
  const signature = JSON.stringify([
    courseProject,
    courseRoot,
    courseRows.map(row => `${row.fleetId}:${row.localAgentId || ''}`).sort(),
  ])
  if (signature === lastCourseLockSyncSignature) {
    return { ok: true, courseProject, courseRoot, written: 0, removed: 0, failed: [], unchanged: true }
  }
  const outcome = await courseLockMirror.sync({ courseProject, courseRoot, rows: courseRows })
  const { failed } = outcome
  if (failed.length === 0) lastCourseLockSyncSignature = signature
  log.info(`course lock synced from server: ${courseProject || 'no course'} at ${courseRoot || 'no checkout here'}; ${outcome.course} course file(s) for ${Array.isArray(rows) ? rows.length : 0} agent(s); ${outcome.written} written, ${outcome.removed} removed${failed.length ? `, ${failed.length} failed: ${failed.map(row => `${row.id}: ${row.error}`).join('; ')}` : ''}`)
  return { ok: failed.length === 0, courseProject, courseRoot, written: outcome.written, removed: outcome.removed, failed }
}

async function rpcAgentRetired(params = {}) {
  const agentId = params.agent_id || params.agentId
  if (!agentId) throw new Error('agent-retired requires agent_id')
  const retired = params.retired !== false
  const facts = mintStore.getByFleetId(agentId)
  if (!facts?.mintId) {
    // No mint row on this box: nothing to record and nothing of ours to kill.
    // Reported rather than swallowed, because the server chose this daemon from
    // a route and a route pointing at a box with no row is worth seeing.
    if (retired) {
      removeModeFiles({ fleetId: agentId })
      removeCourseLockFiles({ fleetId: agentId })
    }
    log.warn(`agent-retired ${agentId}: no mint row on ${MACHINE_ID}:${ACTIVE_ENV}, nothing recorded`)
    return { ok: true, unknown_agent: true }
  }
  mintStore.setRetired(facts.mintId, retired)
  if (!retired) {
    log.info(`agent-retired cleared: ${facts.friendlyName || agentId} may be woken again`)
    return { ok: true, retired: false }
  }
  removeModeFiles({ fleetId: agentId, localAgentId: facts.mintId })
  removeCourseLockFiles({ fleetId: agentId, localAgentId: facts.mintId })
  const killed = await terminalRpc.handlers['kill-session']({ agent_id: agentId })
  log.info(
    `agent retired: ${facts.friendlyName || agentId} session=${facts.processState?.tmux_session || '(none recorded)'} `
    + `kill=${killed?.already_unavailable ? 'already-absent' : 'sent'}${params.reason ? ` reason=${params.reason}` : ''}`
    + `${params.cause ? ` cause=${JSON.stringify(String(params.cause))}` : ''}`
  )
  return { ok: true, retired: true, killed }
}

// Kill the agent's session and bring it back, entirely inside the daemon.
//
// This exists so an agent can restart ITSELF. Doing it from the agent's own
// shell cannot work: the hibernate kills the tmux session the CLI is running in,
// so the process that was going to issue the wake dies first and the agent never
// comes back. So the request goes through the daemon.
//
// It matters because MCP-client code reaches an agent only when that agent's
// process restarts — so a fix can be merged, deployed, and invisible to every
// running agent, including the one that shipped it.
//
// Both halves already exist here; this only composes them, so there is no second
// mechanism to keep in step with hibernate or wake.
const rpcRestart = createRestart({
  store: mintStore,
  killSession: args => terminalRpc.handlers['kill-session'](args),
  listSessions: () => terminalRpc.handlers['list-sessions'](),
  wakeMint: agentMoves.wake,
  announceWake: woke => announceWakeBaseResolution(woke),
})

const agentMoveRpc = createAgentMoveRpc({
  store: mintStore,
  projectsHere,
  ledger: permissionLedger,
  cancel: agentMoves.cancel,
  checkIdle: facts => guardAutomaticHibernation({ agentId: facts.fleetId, tmuxSession: facts.processState.tmux_session, thresholdSeconds: 5 }),
  planFor: ({ facts, to, requester }) => {
    const config = readDaemonConfigForCwd(to)
    claudeSessionHome(facts, to, config)
    const plan = resolveMintPlan({ cwd: to, model: facts.launchRecipe.model, kind: facts.launchRecipe.kind, claudeCenter: facts.launchRecipe.claudeCenter, requester }, config)
    return resolveMintGrant(plan)
  },
  move: agentMoves.move,
})

const machineRpc = part.createRpc(sendMsg)
machineRpc.register({
  ...agyCloudStartHandlers({ envName: ACTIVE_ENV, configDir: CONFIG_DIR, log }),
  'resolve-agent-route': resolveAgentRoute,
  'project-working-agents': createProjectWorkingAgents({ permissionLedger, daemonKey: `${MACHINE_ID}:${ACTIVE_ENV}`, log }),
  'hook-evidence': params => remoteEvidence.admitHook(params),
  'server-activity': params => {
    if (!params.login) return remoteEvidence.admitServerActivity(params)
    notificationStarts.clear(params.agent_id)
    return { ok: true }
  },
  'native-subagent-routes': ({ parent_agent_id, child_agent_ids }) =>
    jsonlIngestor.nativeSubagentRoutes(parent_agent_id, child_agent_ids),
  'native-subagent-route-for-tool-use': ({ parent_agent_id, tool_use_id }) =>
    jsonlIngestor.nativeSubagentRouteForToolUse(parent_agent_id, tool_use_id),
  ...terminalRpc.handlers,
  ...agentMoveRpc,
  'launch-failed-server-side': rpcLaunchFailedServerSide,
  'agent-retired': rpcAgentRetired,
  'set-agent-interaction-mode': rpcSetAgentInteractionMode,
  'sync-agent-interaction-modes': rpcSyncAgentInteractionModes,
  'sync-course-lock': rpcSyncCourseLock,
  'notification-symptom': rpcNotificationSymptom,
  ...agentLauncher.handlers,
  // Availability for a project the server names without a directory: probed
  // from the project's own checkout here, so its lane decides the answer.
  'spawn-availability': (params = {}) => agentLauncher.handlers['spawn-availability']({
    ...params,
    cwd: params.cwd || (params.project ? sourceSync.getSourceDir(params.project) || null : null),
  }),
  'mint': rpcMint,
  // The seat reading this daemon holds, answered at once. Given `mint` (the
  // mint's model, kind, cwd, account), also what that mint would do: the same
  // verdict rpcMint enforces, so a caller can refuse before reserving anything.
  'seat-usage': (params = {}) => {
    if (!params?.mint || typeof params.mint !== 'object') return cachedSeatUsage({ cwd: params?.cwd || null })
    try {
      const plan = resolveMintPlan({ ...params.mint, requester: params.mint.requester || undefined })
      const result = mintSeatVerdictFor(plan, { force: params.mint.force === true })
      return { ...plan.held, mint: { ...result, lane_warning: mintLaneWarningFor(plan, params.mint) } }
    } catch (e) {
      // A model this daemon cannot resolve is the mint's own error to report.
      return { ...cachedSeatUsage({ cwd: params.cwd || null }), mint: { seat: null, verdict: null, error: e.message || String(e) } }
    }
  },
  'wake': params => rpcWake(params, { cause: `server request${params?.fleet_operation?.sender ? ` from ${params.fleet_operation.sender}` : ''}` }),
  'app-surface': () => readAppSurface(),
  'agent-accounts': params => {
    const identifier = params.fleet_id || params.fleetId
    const facts = mintStore.resolve(identifier)
    if (!facts) return { ok: false, error: `no mint row for ${identifier} on ${MACHINE_ID}:${ACTIVE_ENV}` }
    return agentAccountChoices({ facts, accounts: loadDaemonLaunchConfig().accounts,
      held: facts.launchRecipe?.kind === 'claude' ? cachedSeatUsage({ cwd: facts.launchRecipe.cwd }) : null })
  },
  ...localArtifacts.handlers,
  'mint-checkout-preview': async params => {
    const { existing } = await checkoutDestination(params, DAEMON_CONFIG_FILE)
    return { ok: true, existing }
  },
  'mint-checkout': params => linkMintCheckout(params, {
    sourceSync, daemonConfigFile: DAEMON_CONFIG_FILE,
    checkPermission(cwd) {
      // The target directory need not exist. The grant comes from this
      // machine and its enclosing project configuration, before any fetch.
      const plan = resolveMintPlan({ project: params.project, cwd, model: params.model, claudeCenter: params.claudeCenter, requester: params.requester })
      resolveMintGrant(plan)
    },
    checkLaunch(cwd) {
      const plan = resolveMintPlan({ project: params.project, cwd, model: params.model, claudeCenter: params.claudeCenter, requester: params.requester })
      if (!plan.daemonConfig.default) throw new Error(`${params.project} has no default permission profile on this machine.`)
      resolveMintGrant(plan)
      const refusal = agentLauncher.mintGuidanceRefusal({
        cwd, config: plan.daemonConfig, checkout: true,
        kind: plan.modelSpec.harness, claudeCenter: plan.mintClaudeCenter,
      })
      if (refusal) throw new Error(refusal.error)
    },
    async linkSource({ project, sourceDir, documentRoots }) {
      const projectMetadata = await daemonApi('GET', `/api/projects/${encodeURIComponent(project)}`)
      if (projectMetadata?.name !== project || projectMetadata.archived || projectMetadata.sourceOwner) {
        throw new Error(`${project} is no longer an active independent project.`)
      }
      return daemon.ask('papers', 'linkProjectSource', { project, sourceDir, documentRoots, projectMetadata }, { fromAcceptedHead: true })
    },
  }),
})

// Whether the server is answering this daemon, for the automatic-hibernation
// hold (daemon/transport-progress.mjs).
const transportProgress = createTransportProgress({
  link: part.server,
  pendingRequests: () => machineRpc.pendingReplyCount(),
  lastMatchedReplyAt: () => machineRpc.lastMatchedReplyAt(),
})

// A live frame sent while the broker is unreachable is not kept; it is counted.
function sendDaemonMessageAttempt(obj) {
  const sent = part.server.send(obj)
  if (!sent) {
    daemonActivityDeliveryCounters.record(ACTIVITY_DELIVERY_STAGES.DAEMON_DROPPED, obj, 1, {
      agent: obj?.agent_id || obj?.agentId || null,
      tool: obj?.tool || null,
    })
  }
  return sent
}

const sendThroughDaemon = part.createSend(sendDaemonMessageAttempt)
function sendMsg(obj) { return sendThroughDaemon(obj) }

function sendMsgWithReply(obj, { timeoutMs = 15000, linkTiming = null } = {}) {
  return machineRpc.requestWithReply(obj, { timeoutMs, linkTiming })
}

function teardownWatchers({ jsonl = true, reason = 'unspecified' } = {}) {
  // This path emitted nothing, so "did teardown actually run?" was unanswerable
  // from the log -- grepping for it returned zero hits from a path that
  // definitely runs, which reads identically to "it never happened."
  //
  // That cost a real answer on 2026-07-28: across a live deploy, whether an
  // established-connection loss still tore down could only be INFERRED from the
  // code, while the never-established case was directly measurable (8 of 10
  // onClose events). Same class as slowquery.log wrapping .all()/.get() and
  // never .run() -- an instrument structurally blind to the thing it is aimed
  // at. `log.info` so it lands with no flag to set.
  log.info(`teardown watchers (${reason})${jsonl ? '' : ' [jsonl retained]'}`)
  if (jsonl) {
    jsonlIngestor.teardown()
    jsonlBindingReconciler.invalidate()
    _lastSessionWatcherRosterSig = ''
  }
  // Source watchers survive WS disconnects — they detect file changes
  // independently and queue them for the next connected window.
  terminalRpc.stopAllTerminalWatches()
}

let connectedAtMs = null
let connectionSeq = 0
// Which welcome is being worked through; a later one, or losing the
// connection, ends the work on it.
let welcomeSeq = 0

function onServerConnected(reconnect) {
  connectedAtMs = Date.now()
  connectionSeq += 1
  daemonActivityDeliveryCounters.record(
    ACTIVITY_DELIVERY_STAGES.DAEMON_WS_CONNECTED,
    { type: 'fleet-daemon-ws' },
    1,
    { error: `connection=${connectionSeq}${reconnect ? ' reconnect' : ''}` }
  )
}

// Losing the broker connection is losing the server: tear down what depends on
// it. Records keep going into the buffer and are published on reconnect.
function onServerDisconnected(reason) {
  const uptimeMs = connectedAtMs == null ? null : Date.now() - connectedAtMs
  connectedAtMs = null
  welcomeSeq += 1
  daemonActivityDeliveryCounters.record(
    ACTIVITY_DELIVERY_STAGES.DAEMON_WS_DISCONNECTED,
    { type: 'fleet-daemon-ws' },
    1,
    { error: `${reason || 'unknown'}${uptimeMs == null ? '' : ` uptimeMs=${uptimeMs}`}` }
  )
  _serverReady = false
  alivenessCache.clear()
  agentStatus.invalidateIdle()
  teardownWatchers({ reason: `connection-lost:${reason || 'unknown'}` })
}

function reconcileRoster(reason) {
  _lastSessionWatcherRosterSig = reconcileDaemonRoster({
    agents,
    signature: _lastSessionWatcherRosterSig,
    reason,
    syncIdentityNames: roster => jsonlIngestor.syncIdentityNames(roster),
    syncIfRosterChanged: options => jsonlIngestor.syncIfRosterChanged(options),
    onChanged: () => {},
  })
}

function reconcileJsonlProcessBindings(reason) {
  return jsonlBindingReconciler.reconcile(reason)
    .catch(e => log.error(`syncSessionWatchers failed: ${e.stack || e.message}`))
    .then(() => {
      try {
        museServeIngest.sync(currentJsonlBindingAgents())
      } catch (e) {
        // Per-agent failures are already isolated inside sync; a throw here is
        // the binding projection itself, reported so the next reconcile retries.
        log.error(`muse serve ingest sync failed: ${e.stack || e.message}`)
      }
    })
}

_onPermissionLedgerProcessBindingChange = oncePerTurn(() => {
  if (!_serverReady) return
  reconcileJsonlProcessBindings('permission-ledger-session-binding')
})

async function handleServerMessage(msg) {
  if (msg.type === 'projects') {
    projects = msg.projects
    return
  }
  if (msg.type === 'daemon-welcome') {
    const welcome = ++welcomeSeq
    _serverReady = true
    applyDaemonGrants(permissionLedger, daemonSpawnConfig)
    log.info(`connected work received: ${projects.length} projects`)
    sendActivityDeliveryMetrics('daemon-welcome')
    // Arm the fleet once live tails have attached. Historical discovery can
    // take minutes on a network mount, even with only one live transcript.
    await jsonlIngestor.reconcileDesiredTails()
      .catch(error => log.error(`desired JSONL tail reconciliation failed: ${error?.stack || error?.message || error}`))
    if (shutdownStarted || !_serverReady || welcome !== welcomeSeq) return
    void reconcileJsonlProcessBindings('daemon-welcome')
    agentMoves.reconnect()
    agentLiveness.declareAll()
    agentStatus.declareActivity()
    await agentLiveness.checkAll()
    if (shutdownStarted) return
    // The status machine's own first sweep, beside liveness's. A welcome
    // arrives on every reconnect as well as at boot, and arming here stamps
    // the linger clock when observation becomes possible rather than before
    // the connection exists.
    log.info(`agent status watcher sync: armed=${await agentStatus.armAllObservable()}`)
    if (shutdownStarted) return
    // Interaction modes: make sure every live enforced agent bound to THIS daemon
    // has a mode file. `daemon-welcome` fires on first connect and on every
    // reconnect, so this covers the launchd restart.
    //
    // This is the LOCAL half of a two-source design, not a fallback standing in
    // for the server: the server's agents row is the authority and overrides
    // whatever this leaves (via sync-agent-interaction-modes), but a daemon can
    // come back before any server-side mode exists, and the gate hook denies
    // every call when the file is absent. Idempotent — an existing mode is kept,
    // so it can never promote an agent out of Talk.
    //
    // Scoped to live tmux sessions and enforced harnesses (`claude`, `codex`,
    // `muse`, `agy`) so historical dead/hibernating bound rows are not swept.
    try {
      const runtimeProbe = await listRuntimeSessionNames({ tmuxSocket: TMUX_SOCKET })
      if (shutdownStarted) return
      if (!runtimeProbe.probed) {
        throw new Error(`live runtime probe failed: ${runtimeProbe.uncertain.join('; ')}`)
      }
      const liveSessions = new Set(runtimeProbe.names)
      const bindings = permissionLedger.listProcessBindingSummaries()
        .filter(row =>
          row.daemonKey === `${MACHINE_ID}:${ACTIVE_ENV}`
          && isEnforcedHarness(row.sessionKind)
          && row.tmuxSession
          && liveSessions.has(row.tmuxSession),
        )
        .map(row => ({ fleetId: row.id, harness: row.sessionKind }))
      const ensured = withLocalAgentIdResolver(resolveLocalAgentId =>
        ensureModesForLiveAgents(bindings, { resolveLocalAgentId }),
      )
      const wrote = ensured.filter(row => row.written?.length).length
      const failed = ensured.filter(row => row.error).length
      const skipped = ensured.filter(row => row.skipped).length
      log.info(`interaction modes: ${ensured.length} live enforced agents on this daemon, ${wrote} mode files written, ${ensured.length - wrote - failed - skipped} already present${skipped ? `, ${skipped} skipped` : ''}${failed ? `, ${failed} failed` : ''}`)
    } catch (error) {
      // Never fatal to the welcome: a daemon that cannot write mode files is a
      // daemon whose agents get a denying gate with a message naming the path
      // and the repair, which is the designed failure. Refusing to come up
      // would turn that into no agents at all.
      log.warn(`interaction modes: re-ensure on welcome failed: ${error?.message || error}`)
    }
    jsonlIngestor.resumeAfterServerReady()
    jsonlIngestor.startMuseHistoricalBackfill()
    jsonlIngestor.retryPendingNativeSubagents()
    gooseSupervisor.startActivityPolling()
    agySupervisor.startActivityPolling()
    promptPlan.startAutoAcceptSweep()
    log.info(`agents-ready pid=${process.pid} server=${SERVER} machine_id=${MACHINE_ID} env_name=${ACTIVE_ENV} projects=${projects.length} watchers=started`)
    return
  }
  // Unknown message — ignore for forward compatibility.
}

// ---------- lifecycle ----------

let shutdownStarted = false
async function shutdown(reason) {
  shutdownStarted = true
  http2Recovery.close()
  _serverReady = false
  log.info(`agents' part stopping (${reason}); saving cursors`)
  let failure = null
  // A program under way may finish and give its result within the time exit has;
  // later ones start directly.
  setProgramRunner(null)
  // Agy's final settled prose reaches the durable buffer before this process ends.
  try { await agySupervisor?.stopActivityPolling?.() } catch (error) {
    failure = error
    log.warn(`agy final activity flush failed: ${error?.message || error}`)
  }
  sharedTools?.stop()
  jsonlIngestor.shutdown()
  editOperationStore.close()
  teardownWatchers({ jsonl: false, reason: 'shutdown' })
  if (failure) throw failure
}

process.on('uncaughtException', (e) => {
  log.error(`uncaught: ${e.stack || e.message}`)
})
process.on('unhandledRejection', (e) => {
  log.error(`unhandled rejection: ${e?.stack || e?.message || e}`)
})

// Bots are independent, launchd-owned services (bots.yaml) — the daemon no
// longer starts a bot-supervisor.
agentStatus.start()
setInterval(() => {
  agentLiveness.checkAll().catch(error => log.warn(`liveness sweep failed: ${error?.message || error}`))
}, getStatusScanMs()).unref?.()
// P1: unjoined mints past the launch-latency grace get a process-grounded
// verdict. Five minutes: the grace is ten, so the first verdict lands within
// ~15min of a mint that never joins; long-unjoined rows emit on the first
// sweep after deploy.
setInterval(() => {
  sweepNeverJoinedMints().catch(error => log.warn(`never-joined sweep failed: ${error?.message || error}`))
}, 5 * 60 * 1000).unref?.()
// The seat reading is read at startup, not on the first request: a mint right
// after a restart then has one to refuse on. In the background; never awaited.
cachedSeatUsage({ startup: true })
transportProgress.start()

// One process with the tlda tools of every agent that `sharedTools` names.
const sharedTools = sharedToolsFor(readDaemonConfig(DAEMON_CONFIG_FILE)).length
  ? createSharedToolsClient({ log: createLogger('shared-tools') })
  : null
sharedTools?.start()

const daemon = part.serve({
  rpc: machineRpc,
  local: {
    mint: params => rpcMint(fromThisMachine(params)),
    wake: params => rpcWake(fromThisMachine(params), { cause: 'local lifecycle socket (tlda agent wake on this machine)', local: true }),
    restart: rpcRestart,
    spawn: params => agentLauncher.handlers.spawn(fromThisMachine(params)),
  },
  // What the papers' part asks here.
  operations: {
    // Commit-time actor stamp, answered from the ingester's edit records: the
    // newest unconsumed record whose content this commit carries
    // (`resolveCommittedEditor`). This also selects what to consume on admission.
    resolveProposalActor: ({ sourceDir, members, readContent }) =>
      jsonlIngestor.resolveCommittedEditor(sourceDir, members, readContent),
    prepareDirectoryMove: move => prepareProjectAgentDirectoryMove({
      ...move, envName: ACTIVE_ENV, mintStore, permissionLedger, projectWorldsFile: PROJECT_WORLDS_FILE,
    }),
  },
  onConnection: ({ connected, reconnect = false, reason }) => connected ? onServerConnected(reconnect) : onServerDisconnected(reason),
  onFrame: handleServerMessage,
  onStop: shutdown,
})
