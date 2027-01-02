// A note that went out as a file and came back changed: which of the projects'
// notes it is, and what was changed in it. Nothing is kept about notes that go
// out. The line in the note names it, by where its source is, and the version
// that was sent, by its words.
import { readFile } from 'node:fs/promises'
import { posix } from 'node:path'
import { findPassage, passageSpan } from '../../shared/compare-text.mjs'
import { changes } from '../../packages/note-file/changes.mjs'
import { isNoteFile, readNoteFile } from '../../packages/note-file/file.mjs'
import { incoming } from '../../packages/note-file/incoming.mjs'
import { idIn, noteId, outgoing } from '../../packages/note-file/outgoing.mjs'
import { onlyDraws, pictureIn, withTheirPictures } from '../../packages/note-file/pictures.mjs'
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
    const { markdown: start, pictures } = outgoing(was, { id, own })
    if (idIn(start)?.version === version) return { was, start, pictures }
  }
  return null
}

/** The pictures in an uploaded note file, by their names in it. */
export const picturesIn = async path => readNoteFile(await readFile(path, 'utf8')).pictures

/**
 * What is in a file that came back, or null when it isn't from a note here:
 * `{ project, file, words, changes, sentFound, refused }`, with `words` what
 * changed in a line. A change that shows a picture the note didn't have says in
 * `pictures` which file it is to be and its name in what came back; `refused`
 * are the drawings that may do more than draw. `only` looks in one project, and
 * `slots` are the passages of it that are in Edits.
 */
export async function readReturnedNote(path, { own = [], only = null, slots = [] } = {}) {
  const text = await readFile(path, 'utf8'), held = isNoteFile(text) ? readNoteFile(text) : { markdown: text, pictures: new Map(), which: idIn(text.replace(/\r\n?/g, '\n')) }
  const { which } = held
  if (!which) return null
  const note = await findNote(which.id, only ? [only] : (await listProjects()).map(({ name }) => name))
  if (!note) return null
  const git = await (await sourceLifecycleStore(note.project)).gitRepository(), head = await git.head(note.project)
  const here = (await git.readRevisionFile(head, note.file)).toString('utf8')
  const sent = await versionSent(git, note, which, own)
  const { was, start, pictures: ours } = sent ?? (({ markdown, pictures }) => ({ was: here, start: markdown, pictures }))(outgoing(here, { id: which.id, own }))
  // Both with the line ends of the note here.
  const lines = text => text.replace(/\r\n?/g, '\n').replace(/\n/g, here.includes('\r\n') ? '\r\n' : '\n')
  const files = new Set((await git.readManifest(head)).map(({ path }) => path)), beside = name => posix.join(posix.dirname(note.file), name)
  const refused = [...held.pictures].filter(([name, address]) => !ours.has(name) && pictureIn(address)?.ending === 'svg' && !onlyDraws(Buffer.from(pictureIn(address).data, 'base64').toString('utf8'))).map(([name]) => name)
  const theirs = new Map([...held.pictures].filter(([name]) => !refused.includes(name)))
  const { markdown, pictures } = withTheirPictures(lines(held.markdown), theirs, { known: name => ours.has(name), taken: name => ours.has(name) || files.has(beside(name)) })
  const named = new Map([...pictures].map(([name, address]) => [name, [...theirs].find(([, other]) => other === address)[0]]))
  const spans = slots.filter(slot => slot.file === note.file).flatMap(({ current_source }) => {
    const range = findPassage(here, current_source, note.file)
    if (range.error) return []
    const { offset, source } = passageSpan(here, range, note.file)
    return [[offset, offset + source.length]]
  })
  const changed = returned({ here, was, start, back: markdown, spans, file: note.file }).map(({ after, ...passage }) => ({ ...passage, after: incoming(after, here) })).filter(({ before, after }) => before !== after)
    .map(change => { const shown = [...named].filter(([name]) => change.after.includes(name)); return shown.length ? { ...change, pictures: Object.fromEntries(shown.map(([name, from]) => [beside(name), from])) } : change })
  return { ...note, words: inWords(changes(start, markdown)), sentFound: sent !== null, changes: changed, refused }
}
