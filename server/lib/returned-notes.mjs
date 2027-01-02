// A note that went out as a file and came back changed: which of the projects'
// notes it is, and what was changed in it. Nothing is kept about notes that go
// out. The line in the note names it, by where its source is, and the version
// that was sent, by its words.
import { readFile } from 'node:fs/promises'
import { changes } from '../../packages/note-file/changes.mjs'
import { isNoteFile, readNoteFile } from '../../packages/note-file/file.mjs'
import { incoming } from '../../packages/note-file/incoming.mjs'
import { idIn, noteId, outgoing } from '../../packages/note-file/outgoing.mjs'
import { inWords, returned } from '../../packages/note-file/returned.mjs'
import { listProjects, sourceLifecycleStore } from './project-store.mjs'

const MARKDOWN = /\.(?:md|markdown)$/i
const sourceAddress = (project, file) => `/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(file)}`
/** The IDs of a project's notes as of one revision: they only change with it. */
const known = new Map()

async function notesOf(project) {
  const git = await (await sourceLifecycleStore(project)).gitRepository(), head = await git.head(project)
  if (!head) return new Map()
  const held = known.get(project)
  if (held?.head === head) return held.ids
  const files = (await git.readManifest(head)).map(({ path }) => path).filter(path => MARKDOWN.test(path))
  const ids = new Map(await Promise.all(files.map(async file => [await noteId(sourceAddress(project, file)), file])))
  known.set(project, { head, ids })
  return ids
}

async function findNote(id, names) {
  for (let at = 0; at < names.length; at += 8) {
    const found = await Promise.all(names.slice(at, at + 8).map(async project => {
      const file = (await notesOf(project).catch(error => { console.warn(`[returned-notes] ${project}: ${error.message}`); return new Map() })).get(id)
      return file && { project, file }
    }))
    const note = found.find(Boolean)
    if (note) return note
  }
  return null
}

/** The version of a note that was sent: `was` as it was here, and `start` as it went out. Null when no version of it is that one. */
async function versionSent(git, { project, file }, { id, version }, own) {
  for (const revision of (await git.revisionsOf(project, file)).slice(0, 300)) {
    const was = (await git.readRevisionFile(revision, file))?.toString('utf8')
    if (was === undefined) continue
    const start = outgoing(was, { id, own }).markdown
    if (idIn(start)?.version === version) return { was, start }
  }
  return null
}

/**
 * What is in a file that came back, or null when it isn't a note that went out:
 * `{ words }` is what changed in a line, and with the note it is from found here
 * also `{ project, file, changes, sentFound }`. `only` looks in one project.
 */
export async function readReturnedNote(path, { own = [], only = null } = {}) {
  const text = await readFile(path, 'utf8'), held = isNoteFile(text) ? readNoteFile(text) : { markdown: text.replace(/\r\n?/g, '\n'), start: null }
  const back = held.markdown, which = idIn(back) ?? (held.start ? idIn(held.start) : null)
  if (!which) return null
  const note = await findNote(which.id, only ? [only] : (await listProjects()).map(({ name }) => name))
  const words = start => inWords(changes(start, back))
  if (!note) return held.start ? { words: words(held.start) } : null
  const git = await (await sourceLifecycleStore(note.project)).gitRepository()
  const here = (await git.readRevisionFile(await git.head(note.project), note.file)).toString('utf8')
  const sent = await versionSent(git, note, which, own)
  const { was, start } = sent ?? { was: here, start: outgoing(here, { id: which.id, own }).markdown }
  const changed = returned({ here, was, start, back }).map(({ after, ...passage }) => ({ ...passage, after: incoming(after, here) })).filter(({ before, after }) => before !== after)
  return { ...note, words: words(start), sentFound: sent !== null, changes: changed }
}
