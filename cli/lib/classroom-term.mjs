// Local filesystem operations only. No server route or default storage path.
import fs from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { DatabaseSync, backup } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import { isDeepStrictEqual } from 'node:util'

const payload = ['classroom.db', 'files', 'rooms']
const termEntries = [...payload, 'logs', 'backups', 'backup-roots.json']
const dated = /^\d{4}-\d\d-\d\d$/
const fail = message => { throw new Error(message) }
const readJSON = path => JSON.parse(fs.readFileSync(path, 'utf8'))
const mkdir = path => fs.mkdirSync(path, { mode: 0o700 })
const entriesOf = path => fs.readdirSync(path).filter(name => name !== '.DS_Store')

function directory(path) {
  if (!isAbsolute(path) || resolve(path) !== path || path === sep || fs.realpathSync(path) !== path ||
      !fs.lstatSync(path).isDirectory()) fail(`Expected a real, absolute directory without links: ${path}`)
}

function checkEntry(path, device) {
  const stat = fs.lstatSync(path)
  if (stat.isSymbolicLink()) fail(`Link outside the storage rules: ${path} -> ${fs.readlinkSync(path)}`)
  if (stat.dev !== device) fail(`Another volume is mounted at ${path}`)
  if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) fail(`Linked or special file at ${path}`)
  return stat
}

function checkTree(root, device = fs.lstatSync(root).dev) {
  if (checkEntry(root, device).isDirectory()) {
    for (const name of fs.readdirSync(root)) checkTree(join(root, name), device)
  }
}

function layout(root, expected, optional = []) {
  const entries = entriesOf(root)
  for (const name of expected) if (!entries.includes(name)) fail(`Missing ${join(root, name)}`)
  for (const name of entries) {
    if (![...expected, ...optional].includes(name)) fail(`Unexpected entry: ${join(root, name)}`)
  }
}

function termRoots(root) {
  directory(root)
  const term = basename(root)
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(term)) fail(`Invalid term name: ${term}`)
  layout(root, termEntries, ['classroom.db-wal', 'classroom.db-shm'])
  const dev = fs.statSync(root).dev
  for (const name of fs.readdirSync(root)) checkEntry(join(root, name), dev)
  for (const name of termEntries) {
    const path = join(root, name)
    if (checkEntry(path, dev).isDirectory() !== ['files', 'rooms', 'logs', 'backups'].includes(name)) fail(`Wrong file type: ${path}`)
  }
  for (const [setting, name] of Object.entries({
    TLDA_CLASSROOM_DB: 'classroom.db', TLDA_CLASSROOM_FILES_DIR: 'files', TLDA_CLASSROOM_ROOMS_DIR: 'rooms',
  })) {
    if (process.env[setting] && process.env[setting] !== join(root, name)) fail(`${setting} points elsewhere: ${process.env[setting]}`)
  }
  const log = process.env.TLDA_CLASSROOM_CLIENT_LOG
  if (log && dirname(resolve(log)) !== join(root, 'logs')) fail(`Client log outside term logs: ${log}`)
  const extra = readJSON(join(root, 'backup-roots.json'))
  if (!Array.isArray(extra)) fail('backup-roots.json must be an array')
  const roots = [join(root, 'backups')]
  for (const path of extra) {
    directory(path)
    if (basename(path) !== term || [root, ...roots].some(other =>
      path === other || path.startsWith(other + sep) || other.startsWith(path + sep))) fail(`Unsafe extra backup directory: ${path}`)
    roots.push(path)
  }
  return roots
}

// Inspect a stopped database without creating a WAL or shared memory file.
// Stored artifact names are relative to classroom storage, never external paths.
function databaseCounts(root, requireArchives = false) {
  const file = join(root, 'classroom.db')
  const db = new DatabaseSync(pathToFileURL(file).href + '?immutable=1', { readOnly: true })
  try {
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') fail(`SQLite check failed for ${file}`)
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name))
    const paths = {
      submissions: ['content_ref', 'archive_file', 'page_path'],
      hand_ins: ['content_ref', 'archive_file', 'page_path'],
      classroom_draft_library: ['path'],
      assignments: ['solutions_doc_key', 'template_doc_key', 'source_doc_key', 'handout_doc_key',
        'template_file', 'template_source_file', 'template_archive_file', 'book_page_file', 'template_build_tree',
        'handout_filter', 'solution_filter'],
    }
    for (const [table, columns] of Object.entries(paths)) {
      if (table === 'hand_ins' && !tables.has(table)) continue
      for (const row of db.prepare(`SELECT ${columns.join(',')} FROM ${table}`).iterate()) {
        for (const [column, value] of Object.entries(row)) {
          if (value && (typeof value !== 'string' || /^(?:\/|[a-z]+:)|\\|\0|(?:^|\/)\.\.(?:\/|$)/i.test(value))) {
            fail(`Unsafe path in ${file} ${table}.${column}: ${value}`)
          }
        }
        if (requireArchives && row.archive_file) {
          const archive = join(root, 'files', row.content_ref, 'received', row.archive_file)
          if (!fs.statSync(archive).isFile()) fail(`Missing hand-in: ${archive}`)
        }
      }
    }
    const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n
    return {
      courses: count('courses'), students: count('students'), instructors: count('instructors'),
      assignments: count('assignments'), handIns: count(tables.has('hand_ins') ? 'hand_ins' : 'submissions'),
      marks: count('feedback_marks'), draftItems: count('classroom_draft_library'),
      passkeys: count('classroom_passkeys'), devices: count('student_device_credentials'),
      sessions: count('instructor_browser_sessions'), challenges: count('classroom_webauthn_challenges'),
      handoffs: count('instructor_browser_handoffs'), roster: tables.has('class_list') ? count('class_list') : 0,
    }
  } finally { db.close() }
}

function inspect(root, hashes = false) {
  const counts = { ...databaseCounts(root, hashes), drafts: 0, inkSnapshots: 0, histories: 0, recordings: 0, files: 0, bytes: 0 }
  const checksums = Object.create(null)
  const buffer = Buffer.alloc(256 * 1024)
  const device = fs.statSync(root).dev
  function visit(name) {
    const path = join(root, name)
    const stat = checkEntry(path, device)
    if (stat.isDirectory()) {
      if (name.endsWith('/draft.git')) counts.drafts++
      for (const child of entriesOf(path)) visit(join(name, child))
      return
    }
    counts.files++
    counts.bytes += stat.size
    if (basename(name) === 'sync-snapshot.json') counts.inkSnapshots++
    if (basename(name) === 'changelog.jsonl.gz') counts.histories++
    if (/\/recordings\/[^/]+\.json$/.test(name)) counts.recordings++
    if (hashes) {
      const hash = createHash('sha256')
      const fd = fs.openSync(path, 'r')
      try {
        let length
        while ((length = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, length))
      } finally { fs.closeSync(fd) }
      checksums[name] = hash.digest('hex')
    }
  }
  payload.forEach(visit)
  return { counts, checksums: { ...checksums } }
}

function copyTree(source, target, device = fs.statSync(source).dev) {
  if (checkEntry(source, device).isDirectory()) {
    mkdir(target)
    for (const name of entriesOf(source)) copyTree(join(source, name), join(target, name), device)
  } else {
    // Copy on write where available. Every copy has its own inode.
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
  }
}

function verify(root, expected) {
  if (!isDeepStrictEqual(inspect(root, true), expected)) fail(`Counts or SHA-256 checksums differ at ${root}`)
}

function writeStatus(file, status) {
  const flags = fs.constants.O_NOFOLLOW | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY
  const fd = fs.openSync(file, flags, 0o644)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) fail(`Unsafe status file: ${file}`)
    fs.fchmodSync(fd, 0o644)
    fs.writeSync(fd, JSON.stringify(status) + '\n')
  } finally { fs.closeSync(fd) }
}

function removeUnfinished(parent) {
  for (const name of entriesOf(parent)) {
    const match = /^\.night-(?:(\d+)-)?[A-Za-z0-9]{6}$/.exec(name)
    if (!match) continue
    if (match[1]) {
      try {
        process.kill(Number(match[1]), 0)
        fail(`Another backup is running under ${parent}`)
      } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    const path = join(parent, name)
    directory(path)
    checkTree(path, fs.statSync(parent).dev)
    layout(path, [], [...payload, 'checksums.json', 'classroom.db-journal', 'classroom.db-shm', 'classroom.db-wal'])
    fs.rmSync(path, { recursive: true })
  }
}

function backupPaths(parent) {
  return entriesOf(parent).sort().map(name => {
    const path = join(parent, name)
    if (!dated.test(name)) fail(`Unexpected backup entry: ${path}`)
    directory(path)
    layout(path, [...payload, 'checksums.json'])
    return path
  })
}

async function saveNight(root, parent, day, first) {
  const target = join(parent, day)
  for (let attempt = 1; ; attempt++) {
    if (fs.existsSync(target)) fail(`Backup already exists at ${target}`)
    const temp = fs.mkdtempSync(join(parent, `.night-${process.pid}-`))
    try {
      if (!first) {
        const db = new DatabaseSync(join(root, 'classroom.db'), { readOnly: true })
        try { await backup(db, join(temp, 'classroom.db')) } finally { db.close() }
        for (const name of ['files', 'rooms']) copyTree(join(root, name), join(temp, name))
        fs.writeFileSync(join(temp, 'checksums.json'), JSON.stringify(inspect(temp, true)), { mode: 0o600 })
      } else {
        for (const name of [...payload, 'checksums.json']) copyTree(join(first, name), join(temp, name))
      }
      const report = readJSON(join(temp, 'checksums.json'))
      verify(temp, report)
      fs.renameSync(temp, target)
      return { target, counts: report.counts }
    } catch (error) {
      fs.rmSync(temp, { recursive: true, force: true })
      if (attempt === 3) throw error
    }
  }
}

async function nightly(root) {
  const status = { date: new Date().toISOString(), ok: false, copies: 0, counts: null, bytesCopied: 0 }
  const day = status.date.slice(0, 10)
  const statusFile = join(dirname(root), 'backup-status.jsonl')
  try {
    process.umask(0o077)
    const roots = termRoots(root)
    fs.chmodSync(root, 0o700)
    const expired = []
    for (const parent of roots) {
      removeUnfinished(parent)
      const previous = backupPaths(parent)
      if (previous.some(path => basename(path) >= day)) fail(`A backup dated ${day} or later already exists under ${parent}`)
      for (const path of previous.slice(0, -29)) {
        checkTree(path, fs.statSync(parent).dev)
        databaseCounts(path)
        expired.push(path)
      }
    }
    let first
    for (const parent of roots) {
      const { target, counts } = await saveNight(root, parent, day, first)
      first ||= target
      status.counts = counts
      status.copies++
      status.bytesCopied += counts.bytes
    }
    // No pruning until every configured destination has a verified new night.
    for (const path of expired) fs.rmSync(path, { recursive: true })
    status.ok = true
  } finally {
    writeStatus(statusFile, status)
  }
  console.log(JSON.stringify(status))
}

function restore(source, destination) {
  directory(source)
  directory(destination)
  if (!dated.test(basename(source))) fail(`Expected a dated backup: ${source}`)
  if (entriesOf(destination).length || destination.startsWith(source + sep)) fail(`Expected a separate empty directory: ${destination}`)
  layout(source, [...payload, 'checksums.json'])
  checkTree(source)
  const report = readJSON(join(source, 'checksums.json'))
  verify(source, report)
  fs.chmodSync(destination, 0o700)
  for (const name of payload) copyTree(join(source, name), join(destination, name))
  verify(destination, report)
  for (const name of ['logs', 'backups']) mkdir(join(destination, name))
  fs.writeFileSync(join(destination, 'backup-roots.json'), '[]\n', { mode: 0o600, flag: 'wx' })
  console.log('Restored and verified counts and SHA-256 checksums', report.counts)
}

function stopped(root) {
  const file = join(root, 'classroom.db')
  const result = spawnSync('lsof', ['-t', '--', file], { encoding: 'utf8' })
  if (result.error || result.status !== 1 || result.stderr || result.stdout) {
    fail(`Cannot establish that ${file} is closed. ${result.error || result.stderr || 'Open by PID ' + result.stdout}`)
  }
  // A read-only backup of an idle SQLite database can leave an empty WAL.
  const wal = file + '-wal'
  if (fs.existsSync(wal) && fs.statSync(wal).size > 0) fail(`Database not cleanly closed: ${wal}`)
}

function preview(root) {
  const roots = termRoots(root)
  stopped(root)
  checkTree(root)
  const { counts } = inspect(root)
  counts.logFiles = fs.readdirSync(join(root, 'logs'), { recursive: true, withFileTypes: true }).filter(e => e.isFile()).length
  counts.backups = 0
  for (const parent of roots) {
    if (parent !== roots[0]) checkTree(parent)
    for (const path of backupPaths(parent)) {
      databaseCounts(path)
      counts.backups++
    }
  }
  return { root, roots, counts, inode: fs.statSync(root).ino }
}

async function purge(root, dryRun) {
  const plan = preview(root)
  console.log('Would permanently remove', plan.root, plan.roots, plan.counts)
  if (dryRun) return
  if (!process.stdin.isTTY) fail('Confirmation requires a local terminal. Nothing removed.')
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await terminal.question(`Type ${basename(root)} to permanently remove this entire term: `)
    if (answer !== basename(root)) fail('Term name did not match. Nothing removed.')
  } finally { terminal.close() }
  if (!isDeepStrictEqual(plan, preview(root))) fail('Term changed during confirmation. Nothing removed.')
  stopped(root)
  for (const path of [...plan.roots.slice(1), root]) {
    fs.rmSync(path, { recursive: true })
    console.log('Removed', path)
  }
}

export async function runTermCommand(verb, args) {
  const usage = `Usage: tlda classroom ${verb} ${verb === 'restore' ? '<absolute-night-directory> <empty-absolute-directory>' : '<absolute-term-directory>'}${verb === 'purge' ? ' [--dry-run]' : ''}`
  if (args.includes('--help')) return console.log(usage)
  const [root, option] = args
  if (!root || args.length > 2 || (verb === 'restore' ? !option : option && !(verb === 'purge' && option === '--dry-run'))) fail(usage)
  if (!isAbsolute(root) || resolve(root) !== root || root === sep) fail(usage)
  if (verb === 'backup') return nightly(root)
  if (verb === 'restore') return restore(root, option)
  if (verb === 'purge') return purge(root, option === '--dry-run')
}
