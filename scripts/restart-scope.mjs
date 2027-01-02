#!/usr/bin/env node
// What an update has to restart, worked out from the paths it changes.
//
//   node scripts/restart-scope.mjs <git-dir> <running-sha> <candidate-sha> <server|daemon|release>
//
// prints one JSON line, {"part","restart","why":[...]}. An update that changes
// only the page leaves the server and every machine daemon running; whatever
// cannot be shown to be unused by a running part restarts it. A caller that
// gets no answer (an error, an unknown sha) restarts too.
//
// `running-sha` is the revision the running part was STARTED from, not the last
// one pushed: updates that kept it running add up until one restarts it.
//
// The answer has two halves.
//   1. Where a path lives. Documentation and tests are never run. Page source
//      (src/, public/, the root HTML pages) is used through the built client.
//      Each part also lists the directories judged by half 2. Anything else
//      restarts.
//   2. Whether the running part reaches the path. Starting at its entry points,
//      follow every file name written in its code (imports, workers, spawned
//      scripts, files it reads), by relative path or by path ending. This finds
//      more than is used, never less for a file named in code.
//
// It reads Git objects and uses only node's own modules, so a deploy hook can
// run it from any checkout or bare repository that holds both revisions:
//   git show <candidate>:scripts/restart-scope.mjs
import { execFileSync } from 'node:child_process'
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'

const CODE = /\.(?:mjs|cjs|js|mts|ts|tsx|sh)$/
const TEST = /(?:^|\/)tests?\/|\.(?:test|browser)\.[a-z]+$/
const NOT_RUN = path => /^docs\/|^\.github\/|^[^/]+\.md$/.test(path) || TEST.test(path)
const PAGE = path => /^(?:src|public)\/|^[^/]+\.html$/.test(path)
// A machine's release does not run a server.
const SERVER_ENTRY = /^server\/(?:unified-server|classroom-server|classroom-app|serve-static-dir)\.mjs$/
// Used only by the server role's own machine, its images, or the class's extension.
const ROLE_ONLY = path => /^(?:scripts\/imac-role|extensions)\//.test(path) || /^(?:Dockerfile[^/]*|\.dockerignore)$/.test(path)

export const PARTS = {
  // The role's server processes, all started from one checkout.
  server: {
    entry: path => /^server\/[^/]+\.mjs$/.test(path)
      || ['bin/build-executor.mjs', 'bin/preview-integration-watch.mjs', 'scripts/hosted-front-door.mjs', 'scripts/imac-role/role-start.sh'].includes(path),
    judged: PAGE,
  },
  // The daemon process on a machine. It starts its helpers from its own release
  // directory, which stays for as long as it runs.
  daemon: {
    entry: path => path === 'bin/fleet-daemon.mjs' || /^(?:daemon|agent-launch|agent-runtime|migrations)\//.test(path),
    // Named in the daemon's code to be started by others: the server, the
    // command line, and the tools an agent's own process runs.
    elsewhere: path => SERVER_ENTRY.test(path) || /^cli\//.test(path) || path === 'mcp-server/index.mjs',
    judged: path => PAGE(path) || ROLE_ONLY(path) || /^(?:server|shared|cli|mcp-server|packages|scripts|bin)\//.test(path),
  },
  // A machine's installed release as a whole: what the daemon runs, and the
  // command line and tools its agents run from the same directory.
  release: {
    entry: path => path === 'bin/fleet-daemon.mjs' || /^(?:daemon|agent-launch|agent-runtime|migrations|mcp-server|cli)\//.test(path),
    elsewhere: path => SERVER_ENTRY.test(path),
    judged: path => PAGE(path) || ROLE_ONLY(path) || /^(?:server|shared)\//.test(path),
  },
}

function gitIn(dir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')
    // A receiving hook sees the pushed objects only through these.
    || ['GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH'].includes(key)))
  return (args, input) => execFileSync('git', ['-C', dir, ...args], { env, input, maxBuffer: 1024 ** 3, stdio: ['pipe', 'pipe', 'pipe'] })
}

function readFiles(git, sha, paths) {
  const texts = new Map()
  if (!paths.length) return texts
  const out = git(['cat-file', '--batch'], paths.map(path => `${sha}:${path}\n`).join(''))
  let at = 0
  for (const path of paths) {
    const end = out.indexOf(10, at)
    const size = Number(out.toString('utf8', at, end).split(' ')[2])
    if (!Number.isInteger(size)) throw new Error(`git could not read ${path} at ${sha}: ${out.toString('utf8', at, end)}`)
    texts.set(path, out.toString('utf8', end + 1, end + 1 + size))
    at = end + 1 + size + 1
  }
  return texts
}

/** Every tracked file the part's code names, starting at its entry points. */
export function reachedFiles({ git, sha, entry, elsewhere = () => false }) {
  const tracked = git(['ls-tree', '-r', '-z', '--name-only', sha]).toString('utf8').split('\0').filter(Boolean)
    .filter(path => !NOT_RUN(path) && !elsewhere(path))
  const known = new Set(tracked)
  const byName = new Map()
  for (const path of tracked) {
    const name = posix.basename(path)
    byName.set(name, [...(byName.get(name) || []), path])
  }
  const named = (from, token) => {
    const relative = posix.normalize(posix.join(posix.dirname(from), token))
    for (const path of [relative, `${relative}.ts`, `${relative}.tsx`, `${relative}.mjs`, `${relative}.js`, `${relative}/index.ts`, relative.replace(/\.js$/, '.ts'), relative.replace(/\.js$/, '.tsx')]) {
      if (known.has(path)) return [path]
    }
    const tail = token.replace(/^(?:\.{0,2}\/)+/, '')
    return (byName.get(posix.basename(tail)) || []).filter(path => path === tail || path.endsWith(`/${tail}`))
  }
  const reached = new Set(tracked.filter(entry))
  if (!reached.size) throw new Error(`${sha} has none of the entry points`)
  let pending = [...reached]
  while (pending.length) {
    const next = []
    for (const [from, text] of readFiles(git, sha, pending.filter(path => CODE.test(path)))) {
      const tokens = new Set()
      for (const line of text.split('\n')) {
        if (/^\s*(?:\/\/|\/?\*)/.test(line) || (from.endsWith('.sh') && /^\s*#/.test(line))) continue
        for (const [token] of line.matchAll(/(?:\.{1,2}\/[\w@./-]+|[\w@./-]+\.[A-Za-z]\w{0,7})/g)) tokens.add(token)
      }
      for (const token of tokens) for (const path of named(from, token)) {
        if (!reached.has(path)) { reached.add(path); next.push(path) }
      }
    }
    pending = next
  }
  return reached
}

export function restartScope({ dir, running, candidate, part }) {
  const rule = PARTS[part]
  if (!rule) throw new Error(`no part named ${part}; one of ${Object.keys(PARTS).join(', ')}`)
  for (const sha of [running, candidate]) if (!/^[0-9a-f]{40}$/.test(sha || '')) throw new Error(`not a full commit sha: ${sha}`)
  const git = gitIn(dir)
  const changed = git(['diff', '--name-only', '--no-renames', '-z', running, candidate]).toString('utf8').split('\0').filter(Boolean)
  const run = changed.filter(path => !NOT_RUN(path))
  let why = run.filter(path => !rule.judged(path))
  if (!why.length && run.length) {
    const reached = reachedFiles({ git, sha: running, entry: rule.entry, elsewhere: rule.elsewhere })
    why = run.filter(path => reached.has(path))
  }
  return { part, restart: why.length > 0, why, changed: changed.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, running, candidate, part] = process.argv.slice(2)
  try {
    const { why, ...answer } = restartScope({ dir, running, candidate, part })
    console.log(JSON.stringify({ ...answer, why: why.slice(0, 20), paths: why.length }))
  } catch (error) {
    console.error(`restart-scope: ${error.stderr?.toString().trim() || error.message}`)
    process.exitCode = 1
  }
}
