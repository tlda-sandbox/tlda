import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseCanonicalEventReference } from '../../shared/canonical-references.mjs'
import { deriveBookCollections } from './book-collections.mjs'
import { listProjects, liveProjectDir } from './project-store.mjs'

const CITE = 'Course work is set up only when somebody asks for it: cite their message with --approval chat#<id>.'

/**
 * Who is creating a project, and what that makes of it.
 *
 * The caller says who it is (`actor`); nothing here verifies that, and a caller
 * that does not say is taken to be a person. That is what lets people, scripts
 * and a fresh server create projects as they always have. This catches
 * mistakes. It is not access control.
 *
 * - `agent`: the agent creating it, or null for a person.
 * - `courseItem`: it is an item of a book or a course. Its book shows only
 *   members that are not archived, so it starts visible whoever makes it.
 * - `refusal`: why it may not be created. Only an agent's course item can be
 *   refused, when it cites no message from a person asking for it.
 */
export async function projectCreationTerms(fleetStore, { name, actor, approval_id: approval, courseItem = false } = {}) {
  if (!actor || await fleetStore?.resolveHumanByToken(actor)) return { agent: null, courseItem, refusal: null }
  const agent = (await fleetStore?.findAgent(actor))?.id || String(actor)
  const inCourse = courseItem || await isBookMember(name)
  const reason = inCourse && await approvalProblem(fleetStore, approval)
  return {
    agent,
    courseItem: inCourse,
    refusal: reason ? `No project was created: this is a course item, the request came from agent ${actor}, and ${reason}. ${CITE}` : null,
  }
}

export async function isBookMember(name) {
  if (!name) return false
  return (await deriveBookCollections()).collections.some(book => book.members.some(member => member.name === name))
}

async function approvalProblem(fleetStore, approval) {
  const cited = String(approval ?? '').trim().replace(/^#/, '')
  if (!cited) return 'it cites no message from a person asking for the project'
  const reference = parseCanonicalEventReference(/^\d+$/.test(cited) ? `chat#${cited}` : cited)
  if (reference?.type !== 'chat') return `${JSON.stringify(String(approval))} is not a chat message id`
  const event = await fleetStore?.getEventById(reference.id)
  if (!event) return `this server has no message chat#${reference.id}`
  if (event.type !== 'chat') return `event ${reference.id} is a ${event.type} event, not a chat message`
  const from = event.from_id || event.from
  const author = await fleetStore.getAgent(from)
  return author?.human ? null : `chat#${reference.id} was written by ${author?.friendly_name || from}, not by a person`
}

const COPY_SUFFIX = /-(?:copy|test|tests|testing|scratch|tmp|temp|demo|draft|sandbox|try|trial|new|v?\d+)$/
const MOSTLY_THE_SAME = 0.5

// What a document says, without the preamble or front matter that unrelated
// documents share.
function body(text) {
  const tex = text.indexOf('\\begin{document}')
  return tex >= 0 ? text.slice(tex) : text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
}

function lines(text) {
  return new Set(body(text).split('\n').map(line => line.trim()).filter(line => line.length >= 20))
}

/** Whether one document is a copy of the other, edited or not. */
export function sameDocument(a, b) {
  if (a.trim() && a.trim() === b.trim()) return true
  const [left, right] = [lines(a), lines(b)]
  const larger = Math.max(left.size, right.size)
  if (larger < 3) return false
  let shared = 0
  for (const line of left) if (right.has(line)) shared += 1
  return shared / larger >= MOSTLY_THE_SAME
}

/**
 * The projects already here that a new one would copy: one that holds the same
 * document, or whose name the new name extends (`paper-test` of `paper`).
 * Projects agents made are not originals.
 */
export async function existingProjectsFor({ name, documents = [] }) {
  const wanted = documents.filter(doc => typeof doc?.text === 'string' && doc.text.trim())
  const original = String(name || '').replace(COPY_SUFFIX, '')
  const found = []
  for (const project of await listProjects()) {
    if (project.name === name || project.createdByAgent || project.archived || project.offloaded) continue
    let same = original !== name && project.name === original
    for (const root of same ? [] : project.documentRoots || []) {
      const extension = root.path.split('.').pop()
      const candidates = wanted.filter(doc => String(doc.path).split('.').pop() === extension)
      if (!candidates.length) continue
      const text = await readFile(join(liveProjectDir(project.name), 'source', root.path), 'utf8').catch(() => null)
      if (text && candidates.some(doc => sameDocument(doc.text, text))) { same = true; break }
    }
    if (same) found.push({ name: project.name, title: project.title || project.name })
  }
  return found
}
