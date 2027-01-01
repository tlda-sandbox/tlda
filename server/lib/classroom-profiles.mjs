import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { join } from 'node:path'
import express from 'express'
import { imageSize } from 'image-size'

// The phone sends just the chosen crop. Still treat it as untrusted: accept
// raster formats only, bound both encoded and decoded sizes, then rebuild
// the pixels without retaining EXIF, comments, profiles or trailing data.
async function portrait(bytes) {
  if (!Buffer.isBuffer(bytes) || !(bytes[0] === 0xff && bytes[1] === 0xd8
    || bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))) return null
  const { createCanvas, loadImage } = await import('@napi-rs/canvas')
  try {
    const { width, height } = imageSize(bytes)
    if (!width || !height || width * height > 16_000_000) return null
    // loadImage rotates according to EXIF, so crop in its upright coordinates.
    const image = await loadImage(bytes)
    const side = Math.min(image.width, image.height)
    if (!side || image.width * image.height !== width * height) return null
    const canvas = createCanvas(384, 384)
    const context = canvas.getContext('2d')
    context.fillStyle = 'white'
    context.fillRect(0, 0, 384, 384)
    context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, 384, 384)
    return await canvas.encode('jpeg', 90)
  } catch { return null }
}

export function classroomProfiles({ store, directory, principalFor }) {
  const router = express.Router()
  const columns = `SELECT profile_id AS profileId, COALESCE(preferred_name,display_name) AS name,
    pronouns, picture, share_profile AS shared FROM students WHERE active=1 AND course_id=?`
  const mine = store.db.prepare(columns + ' AND id=?')
  const one = store.db.prepare(columns + ' AND profile_id=?')
  const roster = store.db.prepare(columns + ' ORDER BY display_name')
  const picturePath = key => join(directory, key + '.jpg')
  const missing = res => res.status(404).json({ error: 'Not found' })
  const self = req => mine.get(req.params.course, req.studentId)
  const forOwner = row => ({ ...row, shared: Boolean(row.shared) })

  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    res.set('X-Content-Type-Options', 'nosniff')
    next()
  })
  // The registration form needs this sentence before there is a credential.
  router.get('/:course/instructors', (req, res) => {
    res.json({ names: store.listInstructors(req.params.course).map(row => row.displayName) })
  })
  function member(req, actor) {
    return store.isInstructorOf(actor, req.params.course) ||
      (actor?.role === 'student' && actor.courseId === req.params.course && mine.get(req.params.course, actor.studentId))
  }
  router.use('/:course', (req, res, next) => {
    const actor = principalFor(req)
    if (!actor) return res.status(401).json({ error: 'Sign in to this class.' })
    if (!member(req, actor)) return missing(res)
    req.classroomPrincipal = actor
    if (actor.role === 'student') req.studentId = actor.studentId
    next()
  })

  router.get('/:course/faces', (req, res) => {
    if (req.classroomPrincipal.role !== 'instructor') return missing(res)
    res.json({ students: roster.all(req.params.course).map(({ profileId, name, pronouns, picture }) =>
      ({ profileId, name, pronouns, picture })) })
  })

  // For a shared page, absence and a private picture look exactly alike.
  // A previously seen address is never itself a grant.
  function visible(req, actor = req.classroomPrincipal) {
    const row = one.get(req.params.course, req.params.profile)
    if (!row) return null
    const { profileId, name, pronouns, picture } = row
    return row.shared || actor.role === 'instructor' || mine.get(req.params.course, actor.studentId)?.profileId === profileId
      ? { profileId, name, pronouns, picture } : { profileId, name }
  }
  router.get('/:course/people/:profile', (req, res) => {
    const person = visible(req)
    return person ? res.json(person) : missing(res)
  })
  router.get('/:course/people/:profile/picture', async (req, res) => {
    const key = visible(req)?.picture
    if (!key) return missing(res)
    const data = await fs.readFile(picturePath(key)).catch(() => null)
    const actor = principalFor(req)
    if (!data || !member(req, actor) || visible(req, actor)?.picture !== key) return missing(res)
    res.type('image/jpeg').end(data)
  })

  router.use('/:course/me', (req, res, next) => req.studentId ? next() : missing(res))
  router.get('/:course/me', (req, res) => res.json(forOwner(self(req))))
  router.patch('/:course/me', express.json({ limit: '16kb' }), (req, res) => {
    const current = self(req)
    const { name = current.name, pronouns = current.pronouns, shared = Boolean(current.shared) } = req.body || {}
    if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Enter the name you go by.' })
    if (typeof shared !== 'boolean' || (pronouns != null && typeof pronouns !== 'string')) return res.sendStatus(400)
    store.db.prepare(`UPDATE students SET display_name=?, preferred_name=?, pronouns=?, share_profile=?
      WHERE id=?`).run(name.trim(), name.trim(), pronouns?.trim() || null, Number(shared), req.studentId)
    res.json(forOwner(self(req)))
  })

  async function replace(req, res, data) {
    const previous = self(req).picture
    let key = null
    if (data) {
      await fs.mkdir(directory, { recursive: true, mode: 0o700 })
      key = randomUUID()
      await fs.writeFile(picturePath(key), data, { flag: 'wx', mode: 0o600 })
    }
    // Keep the old reference until the file is gone. A delayed delete can
    // clear only that reference, never a replacement that finished first.
    let changed = false
    try {
      if (previous) {
        try { await fs.unlink(picturePath(previous)) }
        catch (error) {
          if (error.code !== 'ENOENT') throw Object.assign(new Error('Your picture is still there. Please try again.'), { code: 'PICTURE_RETAINED' })
        }
      }
      changed = store.db.prepare('UPDATE students SET picture=? WHERE id=? AND (picture IS ? OR picture IS NULL)')
        .run(key, req.studentId, previous).changes === 1
      if (!changed) return res.status(409).json({ error: 'Your picture changed while you were saving. Reopen your profile to see it.' })
      res.json(forOwner(self(req)))
    } finally {
      if (key && !changed) await fs.unlink(picturePath(key))
    }
  }
  router.put('/:course/me/picture', express.raw({ type: ['image/jpeg', 'image/png'], limit: '4mb', inflate: false }), async (req, res) => {
    const data = await portrait(req.body)
    if (!data) return res.status(415).json({ error: 'Choose a readable JPEG or PNG up to 16 megapixels.' })
    await replace(req, res, data)
  })
  router.delete('/:course/me/picture', (req, res) => replace(req, res, null))
  // Neither decoder diagnostics nor request bodies belong in the error sink.
  router.use((error, _req, res, _next) => {
    if (error.code === 'PICTURE_RETAINED') return res.status(500).json({ error: error.message })
    if (error.status === 413) return res.status(413).json({ error: 'The upload is too large.' })
    res.status(error.status || 500).json({ error: 'Could not save your profile.' })
  })
  return router
}
