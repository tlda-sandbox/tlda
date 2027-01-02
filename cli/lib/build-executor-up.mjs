import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { CONFIG_DIR, loadServerConfig } from '../../shared/config.mjs'
import { readBuildInfo } from '../../server/lib/build-info.mjs'
import { EXECUTOR_PROTOCOL_VERSION } from '../../server/lib/build-executor-protocol.mjs'

export const buildExecutorUpUsage = 'tlda build-executor up'
const roleUsage = 'tlda build-executor up <account@cluster-host> <cluster-main-checkout> <cluster-scratch> <rsync-port> <partition> <minutes>'
const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'"
const sshHost = value => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/.test(value)
const absolutePath = value => typeof value === 'string' && isAbsolute(value) && !/[\0\r\n]/.test(value)

function parseClusterArgs([host, remoteCheckout, scratch, rsyncPortArg, partition, minutes, extra]) {
  const rsyncPort = Number(rsyncPortArg)
  if (extra !== undefined || !sshHost(host) || !absolutePath(remoteCheckout) || !absolutePath(scratch)
    || !/^\d+$/.test(rsyncPortArg) || rsyncPort < 1024 || rsyncPort > 65535
    || typeof partition !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(partition) || !/^[1-9]\d{0,3}$/.test(minutes)) {
    throw new Error(roleUsage)
  }
  return { host, remoteCheckout, scratch, rsyncPort, partition, minutes }
}

export function configuredBuildExecutorCommand({ imac, cluster, identityFile } = {}) {
  if (!sshHost(imac?.host)) throw new Error('imac.host must be an SSH host or alias')
  for (const [label, path] of Object.entries({
    identityFile,
    'imac.checkout': imac.checkout,
    'imac.configDir': imac.configDir,
    'imac.node': imac.node,
    'imac.sshBin': imac.sshBin,
  })) {
    if (!absolutePath(path)) throw new Error(`${label} must be an absolute path`)
  }
  if (typeof imac.serverUrl !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(imac.serverUrl)) {
    throw new Error('imac.serverUrl must be a loopback HTTP origin with a port')
  }
  const clusterArgs = [cluster?.host, cluster?.checkout, cluster?.scratch, cluster?.rsyncPort, cluster?.partition, cluster?.minutes]
  parseClusterArgs(clusterArgs)
  const remote = [
    `export PATH=${shellQuote(`${imac.sshBin}:${dirname(imac.node)}`)}:$PATH`,
    `export TLDA_CONFIG_DIR=${shellQuote(imac.configDir)}`,
    `exec ${[imac.node, join(imac.checkout, 'cli/tlda.mjs'), 'build-executor', 'up', ...clusterArgs, '--server', imac.serverUrl].map(shellQuote).join(' ')}`,
  ].join('; ')
  return ['sh', '-c', 'ssh-add -q "$1" && shift && exec ssh "$@"', 'tlda-build-executor', identityFile,
    '-A', '-tt', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8', '--', imac.host, remote]
}

export async function runBuildExecutorUp(args, serverUrl) {
  if (!process.stdin.isTTY) throw new Error('the attended build executor requires an attended terminal')
  if (args.length === 0) {
    const file = join(CONFIG_DIR, 'build-executor.json')
    let launchArgs
    try {
      launchArgs = configuredBuildExecutorCommand(JSON.parse(readFileSync(file, 'utf8')))
    } catch (error) {
      throw new Error(`Cannot load the attended build executor settings at ${file}: ${error.message}`)
    }
    // The private agent owns just this identity and exits with the attached SSH session.
    const child = spawn('ssh-agent', launchArgs, { stdio: 'inherit' })
    return await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)))
    })
  }
  const { host, remoteCheckout, scratch, rsyncPort, partition, minutes } = parseClusterArgs(args)

  const root = fileURLToPath(new URL('../../', import.meta.url))
  const git = (...gitArgs) => execFileSync('git', ['-C', root, ...gitArgs], { encoding: 'utf8' }).trim()
  const info = readBuildInfo(join(root, 'server/build-info.json'))
  if (!info.ok || git('branch', '--show-current') !== 'main' || git('rev-parse', 'HEAD') !== info.buildInfo.gitSha) {
    throw new Error('the iMac checkout must be the installed canonical main revision with matching build info')
  }
  // The revision the server takes builds from: its own code's, which a page-only
  // update leaves behind the installed main.
  const revision = info.buildInfo.serverSha
  const served = await fetch(new URL('/api/build-info', serverUrl), { signal: AbortSignal.timeout(1500) })
  const servedInfo = await served.json()
  if (!served.ok || servedInfo.gitSha !== info.buildInfo.gitSha) {
    throw new Error(`the selected server reports revision ${servedInfo.gitSha || 'unknown'}. The installed main revision is ${info.buildInfo.gitSha}`)
  }
  const config = loadServerConfig()
  const executor = config.attendedBuildExecutor
  if (!executor) throw new Error('the server config has no attendedBuildExecutor')
  const executorPort = Number(new URL(executor.url).port)
  const clusterGitPort = Number(new URL(executor.git.url).port)
  if (new Set([executorPort, rsyncPort, executor.git.listenPort]).size !== 3 || new Set([executorPort, rsyncPort, clusterGitPort]).size !== 3) {
    throw new Error('the WebSocket, rsync and Git listener ports must be distinct on each host')
  }
  const gateway = `http://127.0.0.1:${executor.git.listenPort}`
  for (const [path, status] of [
    [`/git/attended-executor-probe/info/refs?service=git-upload-pack`, 401],
    [`/git/attended-executor-probe/info/refs?service=git-receive-pack`, 403],
    ['/api/health', 403],
  ]) {
    const response = await fetch(gateway + path, { signal: AbortSignal.timeout(1500) })
    if (response.status !== status) throw new Error(`Git listener ${path} returned HTTP ${response.status}; expected HTTP ${status}`)
    await response.body?.cancel()
  }

  return attendBuildExecutor({ host, remoteCheckout, scratch, partition, minutes, revision, executorPort,
    rsyncPort, clusterGitPort, gatewayPort: executor.git.listenPort })
}

export async function attendBuildExecutor({ host, remoteCheckout, scratch, partition, minutes, revision, executorPort,
  rsyncPort, clusterGitPort, gatewayPort }) {
  const remote = `
set -eu
checkout=$1
scratch=$2
revision=$3
cd "$checkout"
test "$(git branch --show-current)" = main
test "$(git rev-parse HEAD)" = "$revision"
test -z "$(git status --porcelain --untracked-files=no)"
set -a
. "$scratch/attended-build-executor.env"
set +a
export TLDA_BUILD_EXECUTOR_PORT=$4 TLDA_BUILD_EXECUTOR_RSYNC_PORT=$5 TLDA_BUILD_EXECUTOR_HOST=127.0.0.1
export TLDA_BUILD_EXECUTOR_ROOT="$scratch/executor"
: "\${TLDA_BUILD_EXECUTOR_TOKEN:?missing TLDA_BUILD_EXECUTOR_TOKEN in attended-build-executor.env}"
node --input-type=module -e 'import {readBuildInfo} from "./server/lib/build-info.mjs"; const i=readBuildInfo("server/build-info.json"); if (!i.ok || i.buildInfo.gitSha!==process.argv[1]) process.exit(1)' "$revision"
runner=
cleanup() {
  trap - EXIT HUP INT TERM
  if [ -n "$runner" ]; then
    kill -TERM "$runner" 2>/dev/null || true
    wait "$runner" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
srun --immediate=20 --nodes=1 --nodelist="$(hostname -s)" --ntasks=1 --cpus-per-task=4 --mem=8G --gres=none --partition="$6" --time="$7" --kill-on-bad-exit=1 sh -c "$8" attended-build-task "$revision" &
runner=$!
wait "$runner"
`
  const task = `
set -eu
allocation=$(scontrol show job -o "$SLURM_JOB_ID")
for field in $allocation; do
  case "$field" in
    EndTime=*) printf 'TLDA_ALLOCATION %s %s\\n' "$SLURM_JOB_ID" "\${field#EndTime=}" ;;
  esac
done
revision=$1
stamp=dist/.attended-executor-client-revision
has_notebook_assets() {
  test -s dist/classroom-notebook.js &&
    test -s dist/assets/pdfjs/pdf.min.mjs &&
    test -s dist/assets/pdfjs/pdf.worker.min.mjs
}
if [ ! -f "$stamp" ] || [ "$(cat "$stamp")" != "$revision" ] || ! has_notebook_assets; then
  printf 'TLDA_ATTENDED_CLIENT_BUILD\\n'
  printf 'Building the attended executor client at %s\\n' "$revision"
  rm -f "$stamp"
  env -u TLDA_BUILD_EXECUTOR_TOKEN -u TLDA_BUILD_EXECUTOR_GIT_TOKEN npm run build
  if ! has_notebook_assets; then
    printf 'The client build at %s omitted the homework notebook JavaScript or PDF.js assets.\\n' "$revision" >&2
    exit 1
  fi
  printf '%s\\n' "$revision" > "$stamp"
fi
printf 'TLDA_ATTENDED_CLIENT_READY\\n'
exec node bin/build-executor.mjs
`
  const child = spawn('ssh', [
    '-n', '-tt', '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ForwardAgent=no',
    '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
    '-L', `127.0.0.1:${executorPort}:127.0.0.1:${executorPort}`,
    '-L', `127.0.0.1:${rsyncPort}:127.0.0.1:${rsyncPort}`,
    '-R', `127.0.0.1:${clusterGitPort}:127.0.0.1:${gatewayPort}`,
    '--', host, ['sh', '-c', remote, 'attended-build-executor', remoteCheckout, scratch,
      revision, executorPort, rsyncPort, partition, minutes, task].map(shellQuote).join(' '),
  ], { stdio: ['ignore', 'pipe', 'inherit'] })

  let allocation = null
  let exit = null
  let interrupted = null
  let buildingClient = false
  let deadline = Date.now() + 45_000
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    const marker = line.match(/^TLDA_ALLOCATION (\d+) (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)$/)
    if (marker) allocation = { jobId: marker[1], end: marker[2] }
    else if (line === 'TLDA_ATTENDED_CLIENT_BUILD') buildingClient = true
    else if (line === 'TLDA_ATTENDED_CLIENT_READY') {
      buildingClient = false
      deadline = Date.now() + 45_000
    }
    else console.error(line)
  })
  const closed = new Promise(resolve => {
    child.once('error', error => { exit = { error }; resolve(exit) })
    child.once('close', (code, signal) => { exit ||= { code, signal }; resolve(exit) })
  })
  const stop = signal => {
    interrupted ||= signal
    child.kill('SIGHUP')
  }
  const interrupt = () => stop('SIGINT')
  const terminate = () => stop('SIGTERM')
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  try {
    const healthUrl = `http://127.0.0.1:${executorPort}/health`
    let lastHealth = 'waiting for a Slurm job and its health reply'
    let ready = false
    // The allocation bounds the build. The listener timeout starts once the
    // assets it needs have been prepared.
    while (!exit && !interrupted && (buildingClient || Date.now() < deadline)) {
      if (allocation && !buildingClient) {
        try {
          const response = await fetch(healthUrl, { signal: AbortSignal.timeout(700) })
          const health = await response.json()
          ready = response.ok && health.ok && health.revision === revision && health.protocol === EXECUTOR_PROTOCOL_VERSION
            && health.rsync?.port === rsyncPort
          if (ready) break
          lastHealth = `health returned HTTP ${response.status}, revision ${health.revision}, protocol ${health.protocol}, rsync port ${health.rsync?.port}`
        } catch (error) {
          lastHealth = error.message
        }
      }
      await delay(250)
    }
    if (ready && !interrupted && !exit) {
      console.log(`QTM executor ready for builds until ${allocation.end} cluster time (Slurm job ${allocation.jobId})`)
      const result = await closed
      if (!interrupted) {
        if (result.error) throw result.error
        if (result.code !== 0) throw new Error(`QTM Slurm job ${allocation.jobId} ended with ${result.signal || `exit ${result.code}`}`)
        return 0
      }
    }
    if (interrupted) return interrupted === 'SIGINT' ? 130 : 143
    if (exit?.error) throw exit.error
    throw new Error(exit ? `QTM allocation stopped before health was ready (${exit.signal || `exit ${exit.code}`})`
      : `QTM allocation did not become healthy within 45s. Last observation was ${lastHealth}`)
  } finally {
    if (!exit) child.kill('SIGHUP')
    await closed
    lines.close()
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  }
}
