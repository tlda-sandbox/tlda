import path from 'node:path'
import realFs from 'node:fs'

// The `fs` and `child_process` of an agent's tools in the shared process. They
// reach the folders tlda itself works from, which every fenced agent can read
// as well, and nothing else: no file of an agent, and no command. A call that
// needs more belongs in the agent's own process (tool-route.mjs).
export class OutsideSharedTools extends Error {
  constructor(what) {
    super(`The shared tlda process does not open ${what}: that belongs in the agent's own process.`)
    this.code = 'EOUTSIDESHAREDTOOLS'
  }
}

const WITH_TWO_PATHS = new Set(['rename', 'copyFile', 'cp', 'link', 'symlink'])
const within = (file, root) => file === root || file.startsWith(root + path.sep)

// A link inside an allowed folder must not lead out of it.
function realPathOf(file) {
  for (let at = file, rest = ''; ; rest = path.join(path.basename(at), rest), at = path.dirname(at)) {
    try { return path.join(realFs.realpathSync(at), rest) } catch { if (at === path.dirname(at)) return file }
  }
}

// `roots` are open with all they hold; `itself` names folders that may be made
// or looked at, but not entered.
export function guardedFs({ roots, itself = [], cwd, refused = () => {} }) {
  const allowed = roots.flatMap(root => [path.resolve(root), realPathOf(path.resolve(root))])
  const check = value => {
    if (typeof value === 'number') return
    const file = path.resolve(cwd, value instanceof URL ? value.pathname : String(value))
    if (allowed.some(root => within(file, root)) && allowed.some(root => within(realPathOf(file), root))) return
    if (itself.includes(file)) return
    refused(file)
    throw new OutsideSharedTools(file)
  }
  const guard = target => {
    const guarded = {}
    for (const key of Object.keys(target)) {
      const value = target[key]
      if (key === 'promises') { guarded.promises = guard(value); continue }
      // Classes and constants open nothing.
      if (typeof value !== 'function' || /^[A-Z]/.test(key)) { guarded[key] = value; continue }
      const paths = WITH_TWO_PATHS.has(key.replace(/Sync$/, '')) ? 2 : 1
      const wrapped = (...args) => {
        // An open file is a number; everything else named first is a path.
        for (const value of args.slice(0, paths)) check(value)
        return value.apply(target, args)
      }
      guarded[key] = wrapped
      if (value.native) wrapped.native = (...args) => { check(args[0]); return value.native(...args) }
    }
    return guarded
  }
  const fs = guard(realFs)
  // These take no path first.
  for (const key of ['createReadStream', 'createWriteStream']) {
    fs[key] = (file, options) => { if (options?.fd == null) check(file); return realFs[key](file, options) }
  }
  fs.default = fs
  return fs
}

export function guardedChildProcess(refused = () => {}) {
  const refuse = name => (...args) => {
    const command = `${name} ${String(args[0])}`
    refused(command)
    throw new OutsideSharedTools(command)
  }
  const names = ['exec', 'execFile', 'execFileSync', 'execSync', 'fork', 'spawn', 'spawnSync']
  const guarded = Object.fromEntries(names.map(name => [name, refuse(name)]))
  guarded.default = guarded
  return guarded
}
