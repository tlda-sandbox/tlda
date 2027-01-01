#!/usr/bin/env node
/**
 * Make a history copy: a data directory for a tlda server that shows a frozen,
 * cut-down piece of the past through a clock (`historyClock` in server.yaml).
 *
 *   node scripts/make-history-copy.mjs <copy-directory>
 *
 * The directory holds `config/server.yaml`, whose `historyClock` says what plays;
 * `copy.json`, which is written by hand; and the files copy.json names. Everything private is in that directory, never in this repository:
 *
 *   {
 *     "agents":   [{ "id": "fleet:example", "friendly_name": "example", "human": true }],
 *     "rows":     "rows",                 // a directory of event JSON files, as
 *                                         // GET /api/events/by-id/<id> answers
 *     "cut":      [123],                  // rows left out, whole
 *     "files":    "files",                // the files the rows attach, by upload name
 *     "prefs":    { "fleet:example": { "activity-auto-fold-seconds": 20 } },
 *     "projects": [{ "record": { "name": … }, "output": "paper", "source": "source" }]
 *   }
 *
 * It writes `fleet.db` and `projects/` beside copy.json, replacing what an
 * earlier run wrote there, and connects to nothing. Rows keep their ids, times
 * and text, except that a link to an attached file becomes a link to this copy's
 * own, in `home/.config/tlda/uploads` (start the server with HOME=<copy>/home). Rows after the clock's end are left out: the page takes anything
 * later than that for a message written in the copy.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { validateServerConfigTopLevel } from '../shared/daemon-config-schema.mjs'
import { FleetStore } from '../server/lib/fleet-store.mjs'

const dir = process.argv[2] && resolve(process.argv[2])
if (!dir || !existsSync(join(dir, 'copy.json'))) {
  console.error(`usage: make-history-copy.mjs <copy-directory>; ${dir ? `${join(dir, 'copy.json')} does not exist` : 'no directory was given'}`)
  process.exit(1)
}
const copy = JSON.parse(readFileSync(join(dir, 'copy.json'), 'utf8'))
const serverYaml = join(dir, 'config', 'server.yaml')
const { historyClock } = validateServerConfigTopLevel(parseYaml(readFileSync(serverYaml, 'utf8')), serverYaml)
if (!historyClock) throw new Error(`${serverYaml} has no historyClock`)
const recordEnd = Date.parse(historyClock.stretches.at(-1).to)
const dbPath = join(dir, 'fleet.db')
const projectsDir = join(dir, 'projects')
for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true })
rmSync(projectsDir, { recursive: true, force: true })

// `/api/file?path=<name>` is a file of whichever server the page came from. A
// link that names the server it was recorded on would send readers there.
const linkedFiles = new Set()
function withOwnFiles(event) {
  return JSON.parse(JSON.stringify(event).replace(/(?:https?:\/\/[^\s()<>"'\\\]]+)?\/api\/file\?path=([^\s()<>"'\\&#\]]+)/g, (_link, encoded) => {
    const name = basename(decodeURIComponent(encoded))
    linkedFiles.add(name)
    return `/api/file?path=${encodeURIComponent(name)}`
  }))
}

const cut = new Set(copy.cut || [])
const rowsDir = join(dir, copy.rows)
const events = readdirSync(rowsDir)
  .filter(name => name.endsWith('.json'))
  .map(name => {
    const { event } = JSON.parse(readFileSync(join(rowsDir, name), 'utf8'))
    if (!event?.id) throw new Error(`${join(rowsDir, name)} holds no event`)
    return withOwnFiles(event)
  })
  .filter(event => !cut.has(event.id) && Date.parse(event.timestamp) <= recordEnd)
  .sort((a, b) => a.id - b.id)

const uploads = join(dir, 'home', '.config', 'tlda', 'uploads')
rmSync(uploads, { recursive: true, force: true })
if (copy.files) cpSync(join(dir, copy.files), uploads, { recursive: true })
const missing = [...linkedFiles].filter(name => !existsSync(join(uploads, name)))
if (missing.length) throw new Error(`the rows attach files that are not in ${copy.files ? join(dir, copy.files) : 'this copy (copy.json names no "files")'}: ${missing.join(', ')}`)

const store = new FleetStore(dbPath)
for (const agent of copy.agents) store.upsertAgent({ registered_at: events[0].timestamp, dead: false, human: false, ...agent })
const insertEvent = store.db.prepare(`
  INSERT INTO events (id, type, timestamp, from_id, text, metadata, task_id, agent_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
const insertRecipient = store.db.prepare('INSERT INTO recipients (event_id, agent_id, timestamp, read) VALUES (?, ?, ?, 1)')
store.db.transaction(() => {
  for (const event of events) {
    insertEvent.run(event.id, event.type, event.timestamp, event.from ?? null, event.text ?? null,
      event.metadata ? JSON.stringify(event.metadata) : null, event.task_id ?? null, event.agent_id ?? null)
    for (const recipient of new Set(event.recipients || [])) insertRecipient.run(event.id, recipient, event.timestamp)
  }
})()
for (const [user, prefs] of Object.entries(copy.prefs || {})) {
  for (const [key, value] of Object.entries(prefs)) store.setFleetPref(user, key, value)
}
store.db.close()

for (const project of copy.projects || []) {
  const root = join(projectsDir, project.record.name)
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'project.json'), `${JSON.stringify(project.record, null, 2)}\n`)
  cpSync(join(dir, project.output), join(root, 'output'), { recursive: true })
  if (project.source) cpSync(join(dir, project.source), join(root, 'source'), { recursive: true })
}

console.log(`${events.length} rows, ${events[0].timestamp} to ${events.at(-1).timestamp}; ${cut.size} cut; ${(copy.projects || []).length} project(s); in ${dir}`)
