import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getRoomRecords, listActiveRooms } from './sync-rooms.mjs'
import { isBookMember } from './project-creation.mjs'
import { deleteProjectAndBuildSubmissions, revisionActor, revisionAcceptedAt } from './build-dispatch.mjs'
import { listProjects, liveProjectDir, readProject, serializeProjectStoreOperation, sourceLifecycleStore, updateProject } from './project-store.mjs'

export const STRAY_DAYS = 14
// Shapes the app puts on a canvas by itself, some of them when it is opened.
const APP_SHAPE = /^shape:(?:diff-|proof-|hist-|fleet-|wm-|paper-lean-handle-)/
const DAY = 24 * 60 * 60 * 1000
const MARKS = new Set(['math-note', 'highlight', 'draw', 'arrow', 'geo', 'text', 'line', 'frame', 'note'])

const newest = times => times.map(time => typeof time === 'number' ? time : Date.parse(time)).filter(Number.isFinite).reduce((a, b) => Math.max(a, b), 0)

async function canvasMarks(name) {
  return (await canvasRecords(name)).filter(record => record?.typeName === 'shape' && MARKS.has(record.type)
    && !APP_SHAPE.test(record.id) && record.meta?.wmLayerModel == null && record.meta?.managedKind == null)
}

// An open canvas can hold a mark that is not saved yet.
async function canvasRecords(name) {
  if (listActiveRooms().includes(`doc-${name}`)) return getRoomRecords(`doc-${name}`)
  const text = await readFile(join(liveProjectDir(name), 'sync-snapshot.json'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  return (text ? JSON.parse(text).documents || [] : []).map(row => row.state)
}

// Agents' tools say who drew a mark; the app's own drawing tools do not.
async function drawnByAgent(mark, fleetStore) {
  const maker = mark.meta?.fleet_id || mark.meta?.createdBy
  return !!maker && !await fleetStore?.resolveHumanByToken(maker)
}

/**
 * Whether a project an agent made is a stray, and what decided it.
 *
 * `person` says what a person did with it, and such a project is never a
 * stray. So is one whose writer cannot be told: an edit nobody is recorded as
 * making may be a person's.
 */
export async function strayFacts(project, { fleetStore, now = Date.now(), days = STRAY_DAYS } = {}) {
  const { name } = project
  const marks = await canvasMarks(name)
  const lifecycle = await sourceLifecycleStore(name)
  const revisions = lifecycle.listRevisionLifecycles(name)
    .sort((a, b) => (a.acceptSeq ?? 0) - (b.acceptSeq ?? 0))
  const changedAt = newest([project.createdAt, ...marks.map(mark => mark.meta?.createdAt),
    ...revisions.map(row => revisionAcceptedAt(name, row.sourceRevision) || row.updatedAt)])
  const facts = {
    name, title: project.title || name, archived: project.archived === true,
    agent: project.createdByAgent, createdAt: project.createdAt,
    changedAt: new Date(changedAt).toISOString(), openedAt: project.lastOpenedAt || null,
    // A project from before openings were recorded: silence says nothing.
    ...(project.makerRecordedAt ? { openingsUnknownBefore: project.makerRecordedAt } : {}),
  }
  const kept = reason => ({ ...facts, stray: false, reason })

  if (project.courseItem || await isBookMember(name)) return kept('it is part of a course or a book')
  if (project.broughtOut || project.starred) return kept('a person brought it out')
  if (project.titleEdited || project.indexTags) return kept('a person named or tagged it')
  for (const mark of marks) if (!await drawnByAgent(mark, fleetStore)) return kept('a person marked it')
  // The first revision is the folder as the agent linked it.
  for (const row of revisions.slice(1)) {
    const actor = row.actor || (await revisionActor(lifecycle, row.sourceRevision)).actor
    const editor = actor && await fleetStore?.getAgent(actor)
    if (editor?.human) return kept('a person edited it')
    if (!editor) return kept('it has an edit nobody is recorded as making, which may be a person\'s')
  }
  if (now - newest([changedAt, project.lastOpenedAt]) < days * DAY) return kept('it is in use')
  return { ...facts, stray: true, reason: null }
}

/** Every project an agent made: the strays, and the ones that are not and why. */
export async function listStrays({ fleetStore, days = STRAY_DAYS, now = Date.now() }) {
  const strays = [], kept = []
  for (const project of await listProjects()) {
    if (!project.createdByAgent || project.offloaded) continue
    const facts = await strayFacts(project, { fleetStore, now, days })
    facts.agentName = (await fleetStore?.getAgent(facts.agent))?.friendly_name || facts.agent
    ;(facts.stray ? strays : kept).push(facts)
  }
  const oldestFirst = (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)
  return { days, strays: strays.sort(oldestFirst), kept: kept.sort(oldestFirst) }
}

/**
 * Record which agent made projects from before the server recorded it. That
 * alone clears nothing: each is still judged as any other agent's project.
 */
export async function recordMaker({ names, agent, fleetStore, now = Date.now() }) {
  const maker = await fleetStore?.findAgent(agent)
  if (!maker) throw Object.assign(new Error(`this server has no agent ${agent}`), { status: 400 })
  if (maker.human) throw Object.assign(new Error(`${maker.friendly_name || agent} is a person`), { status: 400 })
  const results = []
  for (const name of new Set(names)) {
    try {
      await serializeProjectStoreOperation(name, async () => {
        const project = await readProject(name)
        if (!project) throw new Error('there is no such project')
        if (project.createdByAgent === maker.id) return
        if (project.createdByAgent) throw new Error(`it is already recorded as made by ${(await fleetStore.getAgent(project.createdByAgent))?.friendly_name || project.createdByAgent}`)
        await updateProject(name, { createdByAgent: maker.id, makerRecordedAt: new Date(now).toISOString() })
      })
      results.push({ name, ok: true })
    } catch (error) {
      results.push({ name, ok: false, error: error.message })
    }
  }
  return { maker: maker.friendly_name || maker.id, results }
}

/**
 * Archive or remove the named strays. Each is judged again here, so nothing
 * that became a person's since it was listed is touched, and one that fails
 * does not stop the others.
 */
export async function clearStrays({ action, names, days, fleetStore, sendProjectSourceDaemon, sourceRoomDaemon }) {
  const results = []
  for (const name of new Set(names)) {
    try {
      const project = await readProject(name)
      if (!project) throw new Error('there is no such project')
      if (!project.createdByAgent) throw new Error('it is not recorded as made by an agent, so it is a person\'s')
      const facts = await strayFacts(project, { fleetStore, days })
      if (!facts.stray) throw new Error(facts.reason)
      if (action === 'archive') {
        await serializeProjectStoreOperation(name, () => updateProject(name, { archived: true }))
        results.push({ name, ok: true })
        continue
      }
      const folders = []
      // One answer per linked machine: each takes its own binding away.
      for (;;) {
        try {
          folders.push(await sendProjectSourceDaemon(name, 'project-source-trash', { createdAt: project.createdAt }))
        } catch (error) {
          if (error.code === 'NO_CHECKOUT') break
          throw Object.assign(error, { folders })
        }
      }
      const trashedTo = await deleteProjectAndBuildSubmissions(name, undefined, sourceRoomDaemon, { trash: true })
      results.push({ name, ok: true, folders, trashedTo })
    } catch (error) {
      results.push({ name, ok: false, error: error.message, ...(error.folders?.length ? { folders: error.folders } : {}) })
    }
  }
  return results
}
