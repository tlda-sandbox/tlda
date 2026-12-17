import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import express from 'express'
import { isPaperAnnotation, paperDocumentKey } from '../../shared/paper-feedback.mjs'
import { collectTransferSet, placeLayerShapes } from '../lib/layer-transfer.mjs'
import { approvedReaderOrigins, cookieValue, requestOrigin, setClassroomCookie } from '../lib/classroom-reader-session.mjs'
import { installClassroomPasskeyRoutes } from '../lib/classroom-passkey-routes.mjs'
import { hashEnrollmentToken } from '../lib/classroom-store.mjs'
import { getOrCreateRoom, getRoomRecords, syncSchema } from '../lib/sync-rooms.mjs'
import { streamRecordingAudio } from './recordings.mjs'

function installedPapers(papers) {
  if (!Array.isArray(papers) || !papers.length) throw new Error('Paper mode requires at least one installed publication')
  const installed = new Map()
  for (const { manifestPath, ownerId } of papers) {
    if (!isAbsolute(manifestPath) || typeof ownerId !== 'string' || !ownerId.trim()) {
      throw new Error('Each paper needs an absolute manifestPath and ownerId')
    }
    const { documents } = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const entries = Object.entries(documents ?? {})
    if (entries.length !== 1) throw new Error(`Expected one paper in ${manifestPath}`)
    const [[project, { sourceRevision, targets }]] = entries
    const key = paperDocumentKey({ project, revision: sourceRevision, targets })
    if (installed.has(key)) throw new Error(`Duplicate publication for ${key}`)
    if (targets.some(t => !Number.isSafeInteger(t.pages) || t.pages < 1)) throw new Error(`Invalid page count in ${manifestPath}`)
    installed.set(key, { ownerId })
  }
  return installed
}

// No nested playback in a paper take. Check snapshots as well as later strokes.
function hasRecordingReference(value) {
  if (!value || typeof value !== 'object') return false
  return value.type === 'av-sticky' || value.kind === 'sticky-playback' || Object.hasOwn(value, 'recordingId')
    || Object.values(value).some(hasRecordingReference)
}

const courseId = 'notebook'
const cookie = 'tlda_notebook_session'

export function paperFeedbackRouter({ store, filesRoot, papers, sync }) {
  const installed = installedPapers(papers)
  const db = store.db
  store.upsertCourse({ id: courseId, title: 'Notebook', preferredName: 'Owner' })
  // Never publish legacy direct messages or their draft audio as room marks.
  db.exec(`CREATE TABLE IF NOT EXISTS paper_writers (
    doc TEXT NOT NULL, student TEXT NOT NULL REFERENCES students(id), PRIMARY KEY (doc, student)
  );
  CREATE TABLE IF NOT EXISTS paper_recordings (
    id TEXT PRIMARY KEY, doc TEXT NOT NULL, recordingId TEXT NOT NULL, authorId TEXT NOT NULL,
    metadata TEXT NOT NULL, audioMime TEXT NOT NULL, audioFile TEXT, bytes INTEGER,
    UNIQUE(doc, recordingId)
  )`)
  const grant = db.prepare('SELECT 1 FROM paper_writers WHERE doc=? AND student=?')
  const enrolled = db.prepare(`SELECT 1 FROM classroom_passkeys WHERE course_id=? AND principal_type='student'
    AND principal_id=? AND revoked_at IS NULL LIMIT 1`)
  function account(req) {
    const user = store.studentForToken(cookieValue(req, cookie))
    return user?.courseId === courseId ? user : null
  }
  function admit(doc, req) {
    const user = account(req)
    if (!user || !enrolled.get(courseId, user.id)) return { id: null, write: false, owner: false }
    const owner = installed.get(doc).ownerId === user.id
    return { id: user.id, name: user.displayName, owner, write: owner || !!grant.get(doc, user.id) }
  }
  function refreshSockets(id, doc) {
    for (const ws of sync.clients) {
      if (ws.paper?.id === id && (!doc || doc === ws.paper.doc)) ws.paper.reconnect()
    }
  }
  function session(req, res, token) {
    setClassroomCookie(req, res, cookie, token, { embedded: req.headers.origin !== requestOrigin(req) })
  }

  const router = express.Router()
  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
    res.vary('Origin')
    const origin = req.get('Origin')
    if (origin && origin !== requestOrigin(req)) {
      if (!approvedReaderOrigins(req).includes(origin)) return res.status(403).json({ error: 'Unconfigured paper reader origin' })
      res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true' })
    }
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Headers', 'Content-Type, Range')
      res.set('Access-Control-Allow-Methods', 'GET, HEAD, POST')
      return res.sendStatus(204)
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && (!origin || req.method !== 'POST')) {
      return res.status(403).json({ error: 'Expected a POST from the notebook reader' })
    }
    next()
  })
  const missing = res => res.status(404).json({ error: 'Paper or recording unavailable' })
  const forbidden = res => res.status(403).json({ error: 'Write access to this paper is required' })
  const conflict = res => res.status(409).json({ error: 'This recording already has different contents' })
  const small = express.json({ limit: '64kb' })
  router.post('/signup', small, (req, res) => {
    const name = req.body?.name
    if (typeof name !== 'string' || !name.trim() || name.length > 80) return res.status(400).json({ error: 'Enter a name of up to 80 characters' })
    const current = account(req)
    if (current && enrolled.get(courseId, current.id)) return res.status(409).json({ error: 'Already signed in' })
    // A pending account can only register a passkey. Neither name nor signup order conveys rights.
    const id = randomUUID()
    store.upsertStudent({ id, courseId, displayName: name.trim(), enrollmentToken: randomBytes(32).toString('hex') })
    const enrollmentToken = randomBytes(32).toString('hex')
    store.issueStudentPasskeySession({ studentId: id, courseId, enrollmentToken })
    session(req, res, enrollmentToken)
    res.sendStatus(201)
  })
  router.post('/signout', (req, res) => {
    const user = account(req)
    if (user) {
      db.prepare('DELETE FROM student_device_credentials WHERE device_token_hash=? AND student_id=?')
        .run(hashEnrollmentToken(cookieValue(req, cookie)), user.id)
      refreshSockets(user.id)
    }
    session(req, res, '')
    res.sendStatus(204)
  })
  const passkeys = express.Router()
  passkeys.use('/courses/:courseId', (req, res, next) => req.params.courseId === courseId ? next() : missing(res))
  installClassroomPasskeyRoutes(passkeys, {
    store,
    cookieOnly: true,
    resolvePrincipal(req) {
      const user = account(req)
      return user && { role: 'student', studentId: user.id, courseId }
    },
    signInClassroomBrowser(req, res, _store, token) { session(req, res, token) },
  })
  router.use('/account', small, passkeys)
  router.param('name', (_req, res, next, name) => installed.has(name) ? next() : missing(res))
  router.get('/:name/access', (req, res) => res.json(admit(req.params.name, req)))
  function ownerOnly(req, res, next) {
    return admit(req.params.name, req).owner ? next() : res.status(403).json({ error: 'Only the paper owner can manage writers' })
  }
  router.get('/:name/writers', ownerOnly, (req, res) => {
    const doc = req.params.name
    const people = store.listStudents(courseId)
      .filter(user => user.id !== installed.get(doc).ownerId && enrolled.get(courseId, user.id))
      .map(user => ({ id: user.id, name: user.displayName, write: !!grant.get(doc, user.id) }))
    res.json(people)
  })
  router.post('/:name/writers', small, ownerOnly, (req, res) => {
    const { id, write } = req.body ?? {}
    const doc = req.params.name
    if (typeof id !== 'string' || typeof write !== 'boolean' || id === installed.get(doc).ownerId
      || !store.getStudent(id)?.active || !enrolled.get(courseId, id)) {
      return res.status(400).json({ error: 'Expected an active notebook account other than the owner and a write setting' })
    }
    if (write) db.prepare('INSERT OR IGNORE INTO paper_writers VALUES (?,?)').run(doc, id)
    else db.prepare('DELETE FROM paper_writers WHERE doc=? AND student=?').run(doc, id)
    refreshSockets(id, doc)
    res.json({ id, write: !!grant.get(doc, id) })
  })
  function viewerFor(req) {
    const user = admit(req.params.name, req)
    return user.write ? user : null
  }
  function requireWriter(req, res, next) {
    return viewerFor(req) ? next() : forbidden(res)
  }
  const capture = db.prepare('SELECT * FROM paper_recordings WHERE doc=? AND recordingId=?')
  const json = express.json({ limit: '50mb' })
  const audioDir = join(filesRoot, 'recordings')

  router.post('/:name/recording', requireWriter, json, (req, res) => {
    const viewer = viewerFor(req)
    if (!viewer) return forbidden(res)
    const meta = req.body
    if (typeof meta?.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(meta.id) || meta.doc !== req.params.name
      || !Array.isArray(meta.events) || !Number.isFinite(meta.duration_ms) || meta.duration_ms < 0
      || typeof meta.audioMime !== 'string' || !(meta.audioMime === '' && meta.duration_ms === 0
        || /^audio\/(webm|mp4|ogg|wav|mpeg)$/i.test(meta.audioMime.split(';')[0]))
      || meta.prelude || meta.parent || meta.answer || hasRecordingReference(meta)) {
      return res.status(400).json({ error: 'Expected one ink or audio recording for this paper without other recording references' })
    }
    delete meta.author
    delete meta.authorId
    delete meta.authorName
    delete meta.room
    const metadata = JSON.stringify(meta)
    const existing = capture.get(meta.doc, meta.id)
    if (existing) {
      if (existing.authorId !== viewer.id || existing.metadata !== metadata) return conflict(res)
    } else {
      db.prepare('INSERT INTO paper_recordings(id,doc,recordingId,authorId,metadata,audioMime) VALUES (?,?,?,?,?,?)')
        .run(randomUUID(), meta.doc, meta.id, viewer.id, metadata, meta.audioMime.split(';')[0])
    }
    res.json({ ok: true, id: meta.id })
  })

  function ownTake(req) {
    const viewer = viewerFor(req)
    if (!viewer) return null
    const row = capture.get(req.params.name, req.params.id)
    return row && row.authorId === viewer.id && row.audioMime ? row : null
  }
  router.post('/:name/recording/:id/audio', (req, res, next) => ownTake(req) ? next() : missing(res),
    express.raw({ type: () => true, limit: '500mb' }), async (req, res) => {
      const row = ownTake(req)
      if (!row) return missing(res)
      if (!req.body?.length) return res.status(400).json({ error: 'Empty audio body' })
      if (row.audioFile) return res.json({ ok: true, id: row.recordingId, bytes: row.bytes, existing: true })
      const file = randomUUID() + '.audio'
      await mkdir(audioDir, { recursive: true })
      await writeFile(join(audioDir, file), req.body, { flag: 'wx' })
      // Membership or a competing upload can change while the bytes arrive.
      const updated = ownTake(req) && db.prepare(`UPDATE paper_recordings SET audioFile=?, bytes=?
        WHERE id=? AND audioFile IS NULL`).run(file, req.body.length, row.id).changes
      if (!updated) {
        await unlink(join(audioDir, file))
        return conflict(res)
      }
      res.json({ ok: true, id: row.recordingId, bytes: req.body.length })
    })

  // Mine lives on the device. Validate the entire selection before placing
  // fresh records in one room transaction, then acknowledge the actual write.
  router.post('/:name/annotations/place', requireWriter, json, async (req, res) => {
    const { name: doc } = req.params
    const { shapes, bindings } = req.body ?? {}
    if (!Array.isArray(shapes) || !shapes.length || !Array.isArray(bindings)) {
      return res.status(400).json({ error: 'Expected annotations and their bindings' })
    }
    const viewer = viewerFor(req)
    if (!viewer) return forbidden(res)
    try {
      for (const shape of shapes) {
        syncSchema.types.shape.validate(shape)
        if (!isPaperAnnotation(shape)) throw new Error(`Cannot place ${shape.type} as a paper annotation`)
        if (shape.type === 'av-sticky') {
          const { recordingId, doc: source, w, h } = shape.props
          const row = capture.get(doc, recordingId)
          if (source !== doc || !row || row.authorId !== viewer.id || (row.audioMime && !row.audioFile)) return missing(res)
          if (!(w > 0 && h > 0)) throw new Error('A recording needs positive dimensions')
        }
      }
      for (const binding of bindings) syncSchema.types.binding.validate(binding)
    } catch (error) {
      return res.status(400).json({ error: error.message })
    }
    const roots = shapes.filter(shape => shape.parentId.startsWith('page:')).map(s => s.id)
    const selection = collectTransferSet([...shapes, ...bindings], roots)
    if (selection.missing.length || selection.shapes.length !== shapes.length || selection.bindings.length !== bindings.length) {
      return res.status(400).json({ error: 'The selection has missing parents or binding endpoints' })
    }
    const room = await getOrCreateRoom('doc-' + doc)
    const records = room.getCurrentSnapshot().documents.map(d => d.state)
    if (!records.some(r => r.typeName === 'page')) {
      return res.status(409).json({ error: 'The notebook room has no page for the selection' })
    }
    const { placedShapes, placedBindings, idMap } = placeLayerShapes(selection, records)
    const placed = [...placedShapes, ...placedBindings]
    await room.updateStore(target => {
      if (viewerFor(req)?.id !== viewer.id) return
      for (const record of placed) target.put(record)
    })
    if (viewerFor(req)?.id !== viewer.id) return forbidden(res)
    const absent = placed.filter(record => {
      const saved = room.getRecord(record.id)
      return saved?.type !== record.type || (record.type === 'av-sticky' && saved.props.recordingId !== record.props.recordingId)
    })
    if (absent.length) {
      return res.status(409).json({ error: `Room is missing ${absent.length} of ${placed.length} annotation records. Mine was kept.` })
    }
    res.json({ idMap: Object.fromEntries(idMap) })
  })

  async function requireTake(req, res, next) {
    const row = capture.get(req.params.name, req.params.id)
    if (!row) return missing(res)
    // The writer mounts the player before sync has delivered the new shape.
    if (viewerFor(req)?.id !== row.authorId) {
      const marks = await getRoomRecords('doc-' + row.doc, 'av-sticky')
      if (!marks.some(s => s.props.doc === row.doc && s.props.recordingId === row.recordingId)) return missing(res)
    }
    res.locals.take = row
    next()
  }
  router.get('/:name/recording-draft/:id', requireTake, (_req, res) => res.json(JSON.parse(res.locals.take.metadata)))
  router.get('/:name/recording-draft/:id/audio', requireTake, (_req, res) => {
    const row = res.locals.take
    if (!row.audioFile) return missing(res)
    return streamRecordingAudio(res, join(audioDir, row.audioFile), row.audioMime)
  })

  return { router, admit, installed }
}
