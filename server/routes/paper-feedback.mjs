import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import express from 'express'
import { paperDocumentKey } from '../../shared/paper-feedback.mjs'
import { classroomReaderUrls, requestOrigin } from '../lib/classroom-reader-session.mjs'
import { syncSchema } from '../lib/sync-rooms.mjs'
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
    installed.set(key, { ownerId, pages: targets.reduce((sum, t) => sum + t.pages, 0) })
  }
  return installed
}

// No nested playback in a paper take. Check snapshots as well as later strokes.
function hasRecordingReference(value) {
  if (!value || typeof value !== 'object') return false
  return value.type === 'av-sticky' || value.kind === 'sticky-playback' || Object.hasOwn(value, 'recordingId')
    || Object.values(value).some(hasRecordingReference)
}

function paperSticky(input, doc) {
  if (input?.type !== 'av-sticky' || input.typeName !== 'shape' || input.props?.doc !== doc) return null
  const { id, type, typeName, parentId, index, x, y, rotation, opacity } = input
  const { w, h, recordingId, originX, originY } = input.props
  if (!(w > 0 && h > 0) || typeof parentId !== 'string' || !parentId.startsWith('page:')) return null
  const sticky = { id, type, typeName, parentId, index, x, y, rotation, opacity, isLocked: false, meta: {},
    props: { w, h, recordingId, originX, originY, doc } }
  try { syncSchema.types.shape.validate(sticky) } catch { return null }
  return sticky
}

function message(row) {
  const { id, authorId, authorName, createdAt, replyTo, page } = row
  return { id, authorId, authorName, createdAt, replyTo, page,
    visibility: row.privateWriter === null ? 'public' : 'private', sticky: JSON.parse(row.sticky) }
}

function readable(row, viewer) {
  if (!row || row.withdrawn) return false
  if (!row.createdAt) return row.authorId === viewer?.id
  return row.privateWriter === null || viewer?.owner || row.privateWriter === viewer?.id
}

export function paperFeedbackRouter({ store, filesRoot, papers, readerUrls }) {
  const installed = installedPapers(papers)
  const origins = readerUrls.map(base => {
    if (/^http:\/\/127\.0\.0\.1:[0-9]+\/$/.test(base)) return new URL(base).origin
    return new URL(classroomReaderUrls([base])[0]).origin
  })
  const router = express.Router()
  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
    res.vary('Origin')
    const origin = req.get('Origin')
    if (origin && origin !== requestOrigin(req)) {
      if (!origins.includes(origin)) return res.status(403).json({ error: 'Unconfigured paper reader origin' })
      res.set('Access-Control-Allow-Origin', origin)
    }
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Headers', 'Content-Type, x-tlda-student-token, Range')
      res.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE')
      return res.sendStatus(204)
    }
    next()
  })
  const missing = res => res.status(404).json({ error: 'Paper feedback or recording unavailable' })
  const forbidden = res => res.status(403).json({ error: 'An active invitation for this paper is required' })
  const conflict = res => res.status(409).json({ error: 'This recording is already attached or has different contents' })
  router.param('name', (_req, res, next, name) => installed.has(name) ? next() : missing(res))
  function viewerFor(req) {
    const student = store.studentForToken(req.get('x-tlda-student-token'))
    if (student?.courseId !== req.params.name) return null
    return { id: student.id, name: student.displayName, owner: student.id === installed.get(req.params.name).ownerId }
  }
  function requireWriter(req, res, next) {
    return viewerFor(req) ? next() : forbidden(res)
  }

  // One row per capture. A send fills the sticky and its audience atomically.
  // Neither a withdrawn row nor a sent row can revert to an editable draft.
  const db = store.db
  db.exec(`CREATE TABLE IF NOT EXISTS paper_feedback (
    id TEXT PRIMARY KEY, doc TEXT NOT NULL, recordingId TEXT NOT NULL, authorId TEXT NOT NULL,
    metadata TEXT NOT NULL, audioMime TEXT NOT NULL, audioFile TEXT, bytes INTEGER,
    sticky TEXT, page INTEGER, authorName TEXT, createdAt TEXT, privateWriter TEXT,
    replyTo TEXT REFERENCES paper_feedback(id), withdrawn INTEGER NOT NULL DEFAULT 0,
    UNIQUE(doc, recordingId)
  )`)
  const capture = db.prepare('SELECT * FROM paper_feedback WHERE doc=? AND recordingId=?')
  const sent = db.prepare('SELECT * FROM paper_feedback WHERE doc=? AND id=? AND createdAt IS NOT NULL')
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
      if (existing.authorId !== viewer.id || existing.withdrawn || existing.metadata !== metadata) return conflict(res)
    } else {
      db.prepare('INSERT INTO paper_feedback(id,doc,recordingId,authorId,metadata,audioMime) VALUES (?,?,?,?,?,?)')
        .run(randomUUID(), meta.doc, meta.id, viewer.id, metadata, meta.audioMime.split(';')[0])
    }
    res.json({ ok: true, id: meta.id })
  })

  function ownTake(req) {
    const viewer = viewerFor(req)
    if (!viewer) return null
    const row = capture.get(req.params.name, req.params.id)
    return row && !row.withdrawn && row.authorId === viewer.id && row.audioMime ? row : null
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
      const updated = ownTake(req) && db.prepare(`UPDATE paper_feedback SET audioFile=?, bytes=?
        WHERE id=? AND audioFile IS NULL AND createdAt IS NULL`).run(file, req.body.length, row.id).changes
      if (!updated) {
        await unlink(join(audioDir, file))
        return conflict(res)
      }
      res.json({ ok: true, id: row.recordingId, bytes: req.body.length })
    })

  function requireTake(req, res, next) {
    const row = capture.get(req.params.name, req.params.id)
    if (!readable(row, viewerFor(req))) return missing(res)
    res.locals.take = row
    next()
  }
  router.get('/:name/recording-draft/:id', requireTake, (_req, res) => res.json(JSON.parse(res.locals.take.metadata)))
  router.get('/:name/recording-draft/:id/audio', requireTake, (_req, res) => {
    const row = res.locals.take
    if (!row.audioFile) return missing(res)
    return streamRecordingAudio(res, join(audioDir, row.audioFile), row.audioMime)
  })

  router.get('/:name/feedback', (req, res) => {
    const viewer = viewerFor(req)
    const rows = db.prepare(`SELECT id, authorId, authorName, createdAt, privateWriter, replyTo, page, sticky
      FROM paper_feedback WHERE doc=? AND createdAt IS NOT NULL AND withdrawn=0 ORDER BY createdAt, rowid`).all(req.params.name)
    res.json({ viewer, messages: rows.filter(row => readable(row, viewer)).map(message) })
  })

  router.post('/:name/feedback', requireWriter, express.json({ limit: '64kb' }), (req, res) => {
    const viewer = viewerFor(req)
    if (!viewer) return forbidden(res)
    const doc = req.params.name
    const { page, visibility, replyTo = null } = req.body ?? {}
    const sticky = paperSticky(req.body?.sticky, doc)
    if (!sticky || !Number.isSafeInteger(page) || page < 1 || page > installed.get(doc).pages
      || (replyTo !== null && typeof replyTo !== 'string')) {
      return res.status(400).json({ error: 'Expected a paper sticky, a page in this publication and an optional parent id' })
    }
    let privateWriter = null
    if (replyTo !== null) {
      const parent = sent.get(doc, replyTo)
      if (!readable(parent, viewer)) return missing(res)
      privateWriter = parent.privateWriter
      if (visibility !== (privateWriter === null ? 'public' : 'private')) {
        return res.status(409).json({ error: 'The reply audience must match the parent message' })
      }
    } else if (visibility === 'private' && !viewer.owner) {
      privateWriter = viewer.id
    } else if (visibility !== 'public') {
      return res.status(400).json({ error: 'Choose public or send a private message to the paper owner' })
    }
    const row = capture.get(doc, sticky.props.recordingId)
    if (!row || row.withdrawn || row.authorId !== viewer.id) return missing(res)
    if (row.audioMime && !row.audioFile) return res.status(409).json({ error: 'The recording has no audio upload yet' })
    const body = JSON.stringify(sticky)
    if (row.createdAt) {
      if (row.privateWriter !== privateWriter || row.replyTo !== replyTo || row.page !== page || row.sticky !== body) return conflict(res)
      return res.json({ message: message(row) })
    }
    db.prepare(`UPDATE paper_feedback SET authorName=?, createdAt=?, sticky=?, page=?, replyTo=?, privateWriter=?
      WHERE id=? AND createdAt IS NULL`).run(viewer.name, new Date().toISOString(), body, page, replyTo, privateWriter, row.id)
    return res.json({ message: message(sent.get(doc, row.id)) })
  })

  router.delete('/:name/feedback/:id', (req, res) => {
    if (!viewerFor(req)?.owner) return res.status(403).json({ error: 'Only the paper owner can withdraw feedback' })
    const removed = db.prepare(`WITH RECURSIVE branch(id) AS (
      SELECT id FROM paper_feedback WHERE doc=? AND id=? AND createdAt IS NOT NULL AND withdrawn=0
      UNION ALL SELECT f.id FROM paper_feedback f JOIN branch b ON f.replyTo=b.id WHERE f.doc=? AND f.withdrawn=0
    ) UPDATE paper_feedback SET withdrawn=1 WHERE id IN (SELECT id FROM branch) RETURNING id`)
      .all(req.params.name, req.params.id, req.params.name).map(row => row.id)
    return removed.length ? res.json({ ok: true, removed }) : missing(res)
  })
  router.use((error, _req, res, _next) => {
    const status = error.status || 500
    res.status(status).json({ error: status < 500 ? 'Invalid paper request body' : 'Paper feedback storage failed' })
  })
  return router
}
