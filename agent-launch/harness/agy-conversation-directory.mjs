import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { AGY_CONVERSATION_ID_RE } from '../../agent-runtime/agy-session-identity.mjs'

// An agy conversation keeps the directory it was started in, and a resume runs
// shell commands there whatever `--add-dir` says (measured on agy 1.6.1). When
// that directory has been renamed, every command fails with "no such
// directory". The record is one protobuf message, `trajectory_metadata_blob`:
//   1 (repeated)  a workspace: 1 = its directory, 2 = its repository root
//   7 (repeated)  the same workspaces' directories, in the same order
// Directories are file: URLs, and the first workspace is the launch directory.

const WORKSPACE = 1
const DIRECTORY = 1
const REPOSITORY_ROOT = 2
const WORKSPACE_DIRECTORY = 7

class UnfamiliarRecord extends Error {}

function readVarint(bytes, start) {
  let value = 0n
  for (let at = start, shift = 0n; at < bytes.length && shift < 70n; at += 1, shift += 7n) {
    value |= BigInt(bytes[at] & 127) << shift
    if (bytes[at] < 128) return { value, next: at + 1 }
  }
  throw new UnfamiliarRecord('it is not a protobuf message')
}

function varint(number) {
  const out = []
  let rest = number
  while (rest > 127) {
    out.push((rest % 128) | 128)
    rest = Math.floor(rest / 128)
  }
  return Buffer.from([...out, rest])
}

// Each field keeps its original bytes, so an unchanged field is written back exactly.
function readFields(bytes) {
  const fields = []
  let at = 0
  while (at < bytes.length) {
    const start = at
    const tag = readVarint(bytes, at)
    const number = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    let value = null
    at = tag.next
    if (number === 0) throw new UnfamiliarRecord('it is not a protobuf message')
    if (wire === 0) at = readVarint(bytes, at).next
    else if (wire === 1) at += 8
    else if (wire === 5) at += 4
    else if (wire === 2) {
      const length = readVarint(bytes, at)
      at = length.next + Number(length.value)
      value = bytes.subarray(length.next, at)
    } else throw new UnfamiliarRecord('it is not a protobuf message')
    if (at > bytes.length) throw new UnfamiliarRecord('it is not a protobuf message')
    fields.push({ number, value, raw: bytes.subarray(start, at) })
  }
  return fields
}

function withValue(field, value) {
  return { ...field, value, raw: Buffer.concat([varint(field.number * 8 + 2), varint(value.length), value]) }
}

const writeFields = fields => Buffer.concat(fields.map(field => field.raw))

function directoryOf(field) {
  try {
    return fileURLToPath(field.value.toString('utf8'))
  } catch {
    throw new UnfamiliarRecord('its directory is not a file: URL')
  }
}

function launchDirectory(fields) {
  const workspace = fields.find(field => field.number === WORKSPACE)
  const listed = fields.find(field => field.number === WORKSPACE_DIRECTORY)
  if (!workspace?.value || !listed?.value) throw new UnfamiliarRecord('it names no directory')
  const inside = readFields(workspace.value)
  const directory = inside.find(field => field.number === DIRECTORY)
  if (!directory?.value || !directory.value.equals(listed.value)) {
    throw new UnfamiliarRecord('its two lists of directories disagree')
  }
  const root = inside.find(field => field.number === REPOSITORY_ROOT)
  if (root && !root.value?.equals(directory.value)) {
    throw new UnfamiliarRecord('its repository root is another directory')
  }
  return { workspace, listed, inside, directory, root, path: directoryOf(directory) }
}

export function agyRecordedDirectory(record) {
  return launchDirectory(readFields(record)).path
}

export function withAgyRecordedDirectory(record, directory) {
  const fields = readFields(record)
  const launch = launchDirectory(fields)
  const url = Buffer.from(pathToFileURL(directory).href)
  const workspace = writeFields(launch.inside.map(field => (
    field === launch.directory || field === launch.root ? withValue(field, url) : field
  )))
  return writeFields(fields.map(field => {
    if (field === launch.workspace) return withValue(field, workspace)
    if (field === launch.listed) return withValue(field, url)
    return field
  }))
}

// Processes other than this one that hold any of the files open.
function openIn(files) {
  return new Promise((resolve, reject) => {
    execFile('lsof', ['-t', '--', ...files], { timeout: 5000, encoding: 'utf8' }, (error, stdout, stderr) => {
      // lsof exits 1 with no output when nothing holds the files.
      if (error && (error.code !== 1 || stderr.trim())) return reject(new Error(`lsof could not say whether it is open: ${stderr.trim() || error.message}`))
      resolve(stdout.split(/\s+/).filter(pid => pid && Number(pid) !== process.pid))
    })
  })
}

/**
 * Before an agy conversation is resumed in `cwd`: if the directory it recorded
 * is gone, record `cwd` instead. Anything unexpected, including a recorded
 * directory that exists but is a different one, leaves the record alone, says
 * why, and lets the wake continue.
 * @returns {Promise<{ moved: boolean, from?: string, to?: string, reason?: string }>}
 */
export async function followAgyConversationDirectory({
  conversationId,
  cwd,
  home = os.homedir(),
  processesHolding = openIn,
  warn = message => console.warn(message),
}) {
  const root = path.join(home, '.gemini', 'antigravity-cli')
  const left = reason => {
    warn(`agy conversation ${conversationId}: its recorded directory was left alone: ${reason}`)
    return { moved: false, reason }
  }
  if (!AGY_CONVERSATION_ID_RE.test(String(conversationId || ''))) return left('the conversation id is not one agy writes')
  const file = path.join(root, 'conversations', `${conversationId}.db`)
  if (!fs.existsSync(file)) return left(`there is no ${file}`)
  let db = null
  try {
    const to = fs.realpathSync(cwd)
    db = new Database(file, { fileMustExist: true, timeout: 1000 })
    const read = () => {
      const rows = db.prepare('SELECT id, data FROM trajectory_metadata_blob').all()
      if (rows.length !== 1 || !Buffer.isBuffer(rows[0].data)) throw new UnfamiliarRecord(`it has ${rows.length} directory records`)
      return rows[0]
    }
    const from = agyRecordedDirectory(read().data)
    if (fs.existsSync(from)) {
      if (fs.realpathSync(from) === to) return { moved: false, reason: 'it is already the directory' }
      // Another checkout may have taken the old name, so which one is meant is unknown.
      return left(`it is ${from}, which exists and is not ${to}, so its shell commands run there`)
    }
    const lock = path.join(root, 'presence', `${conversationId}.lock`)
    const holders = await processesHolding([file, lock].filter(name => fs.existsSync(name)))
    if (holders.length) return left(`${from} is gone, but the conversation is open in process ${holders.join(', ')}`)
    db.transaction(() => {
      const row = read()
      if (agyRecordedDirectory(row.data) !== from) throw new Error('it changed while it was being read')
      db.prepare('UPDATE trajectory_metadata_blob SET data = ? WHERE id = ?').run(withAgyRecordedDirectory(row.data, to), row.id)
    }).immediate()
    return { moved: true, from, to }
  } catch (error) {
    return left(error.message)
  } finally {
    db?.close()
  }
}
