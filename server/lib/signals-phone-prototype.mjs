import express from 'express'
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { classroomTransferQrSvg } from '../routes/classroom-api.mjs'
import { createStaticPublicationRouter } from './static-publication-router.mjs'
import { assertCleanStudentPage } from './student-companions.mjs'
import { lastBodyCloseIndex } from './html-body.mjs'
import { createNotebook, restoreNotebook } from './signals-notebook-document.mjs'
import { readClassroomDraftSource, saveClassroomDraftSource } from './classroom-draft-source.mjs'
import { signalsTableLimit } from './signals-result-table.mjs'
import { signalsImageLinked, signalsLinkedImageMessage, signalsLinkedPaths } from './signals-library-links.mjs'

const studentPage = '/static/book/homework/homework-signals.html'
const questions = ['exr-signal-sampling', 'exr-signal-audio', 'exr-signal-covariance']
const maxPhotoBytes = 8 * 1024 * 1024
const emptyDraft = { text: '', revision: 0, photos: [], tables: [] }

function signalsNotebook(page) {
  const starters = new Map()
  for (const match of page.matchAll(/<script\b[^>]*\btype=["']webr-\d+-contents["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const block = JSON.parse(Buffer.from(match[1].trim(), 'base64').toString('utf8'))
    starters.set(block.attr.exercise, block.code)
  }
  const regions = [
    ['exr-signal-sampling', 'Sampling', 'signal-sampling-r'],
    ['exr-signal-audio', 'Audio', 'signal-audio-r'],
  ]
  if (!regions.every(([, , exercise]) => typeof starters.get(exercise) === 'string')) {
    throw new Error('The staged Signals page is missing a notebook starter cell.')
  }
  return createNotebook('homework-signals', createHash('sha256').update(page).digest('hex'),
    regions.map(([id, title, exercise]) => ({ id, title, source: starters.get(exercise) })))
}

function openNotebook(db, template) {
  db.exec('CREATE TABLE IF NOT EXISTS notebook (template TEXT PRIMARY KEY, revision INTEGER NOT NULL, change_id TEXT NOT NULL, document TEXT NOT NULL)')
  const key = template.metadata.tlda.templateRevision
  const get = db.prepare('SELECT revision, change_id AS changeId, document FROM notebook WHERE template = ?')
  const put = db.prepare('INSERT INTO notebook(template, revision, change_id, document) VALUES (?, ?, ?, ?) ON CONFLICT(template) DO UPDATE SET revision=excluded.revision, change_id=excluded.change_id, document=excluded.document')
  const read = () => {
    const row = get.get(key)
    return row ? { ...row, document: JSON.parse(row.document) } : { revision: 0, changeId: null, document: template }
  }
  const save = db.transaction((revision, changeId, next) => {
    const current = read()
    if (current.changeId === changeId) return current
    if (current.revision !== revision) return null
    put.run(key, revision + 1, changeId, JSON.stringify(next))
    return { revision: revision + 1, changeId, document: next }
  })
  return { read, save }
}

function encodePhoto(question, index, id, data, kind = 'photo') {
  const mime = /^data:image\/(jpeg|png|webp|heic|heif);base64,[A-Za-z0-9+/=]+$/.exec(data)?.[1]
  if (!mime || data.length > Math.ceil(maxPhotoBytes * 4 / 3) + 64) return null
  if (kind === 'plot' && mime !== 'png') return null
  const suffix = mime === 'jpeg' ? 'jpg' : mime
  const label = kind === 'plot' ? '-plot' : ''
  const name = `${question.replace('exr-signal-', '')}${label}-${String(index).padStart(2, '0')}.${suffix}`
  return { id, kind, path: `photos/${name}`, data }
}

function photoList(draft, route) {
  let photoCount = 0
  let plotCount = 0
  let lastPhoto
  const photos = draft.photos.map(({ id, path, kind, removed }) => {
    const url = `${route}/${path}`
    const name = kind === 'plot' ? `Plot ${++plotCount}` : `Photo ${++photoCount}`
    if (kind !== 'plot' && !removed) lastPhoto = url
    return { id, path, name, url, removed: removed === true }
  })
  const tables = (draft.tables || []).flatMap(({ id, data, removed }, index) => removed ? [] : [{ id, markdown: data, name: `Table ${index + 1}` }])
  return { text: draft.text, revision: draft.revision, photos, tables, photo: lastPhoto }
}

function openDrafts(directory, seedFile, template) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'signals-prototype-drafts.sqlite')
  const db = new Database(path)
  chmodSync(path, 0o600)
  db.exec('CREATE TABLE IF NOT EXISTS drafts (question TEXT PRIMARY KEY, state TEXT NOT NULL)')
  const all = db.prepare('SELECT question, state FROM drafts')
  const get = db.prepare('SELECT state FROM drafts WHERE question = ?')
  const put = db.prepare('INSERT INTO drafts(question, state) VALUES (?, ?) ON CONFLICT(question) DO UPDATE SET state = excluded.state')
  const save = (question, state) => put.run(question, JSON.stringify(state))
  if (seedFile) db.transaction(() => {
    if (all.all().length) return
    const seed = JSON.parse(readFileSync(seedFile, 'utf8'))
    for (const question of questions) {
      const draft = seed[question]
      if (!draft) continue
      const previousPhoto = draft.photo && encodePhoto(question, 1, createHash('sha256').update(draft.photo).digest('hex'), draft.photo)
      if (draft.photo && !previousPhoto) throw new Error(`Cannot restore the existing photo for ${question}.`)
      save(question, { text: draft.text || '', revision: draft.revision || 0, photos: previousPhoto ? [previousPhoto] : [] })
    }
  })()
  return {
    all: () => all.all().map(({ question, state }) => [question, JSON.parse(state)]),
    get: question => JSON.parse(get.get(question)?.state || 'null') || emptyDraft,
    save,
    notebook: openNotebook(db, template),
  }
}

export function mountSignalsPhonePrototype(app) {
  const stage = process.env.TLDA_SIGNALS_PROTOTYPE_STAGE
  const key = process.env.TLDA_SIGNALS_PROTOTYPE_KEY
  if (process.env.TLDA_DEV_SERVER !== '1' || !stage || !/^[a-z0-9_-]{32,}$/i.test(key || '')) return
  const draftDirectory = process.env.TLDA_SIGNALS_PROTOTYPE_DRAFTS_DIR
  if (!draftDirectory || !isAbsolute(draftDirectory)) throw new Error('Signals requires an absolute draft directory outside the preview state.')
  const controlsPath = fileURLToPath(new URL('./signals-phone-prototype.js', import.meta.url))
  if (!existsSync(controlsPath)) {
    throw new Error(`The Signals prototype bundle is missing at ${controlsPath}. Generate it with pnpm run build:signals-prototype.`)
  }

  const route = `/signals-prototype/${key}`
  const page = readFileSync(join(stage, studentPage), 'utf8')
  assertCleanStudentPage(page, studentPage)
  if (!questions.every(id => page.includes(`id="${id}"`))) {
    throw new Error('The staged Signals page is missing one or more of its three questions')
  }
  const assetPrefixes = [...new Set([...page.matchAll(/\.\.\/_assets\/([a-z0-9-]+)\//gi)]
    .map(match => `/static/book/_assets/${match[1]}/`))]
  const notebookTemplate = signalsNotebook(page)
  const drafts = openDrafts(draftDirectory, process.env.TLDA_SIGNALS_PROTOTYPE_DRAFT_SEED, notebookTemplate)
  const api = express.Router()
  api.use((_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
    next()
  })
  api.get('/', (_req, res) => res.redirect(302, `${route}${studentPage}`))
  api.get('/qr', (req, res) => {
    const url = new URL(`${route}${studentPage}`, `${req.protocol}://${req.get('host')}`)
    url.searchParams.set('phone', '1')
    res.type('image/svg+xml').send(classroomTransferQrSvg(url.href))
  })
  api.get('/drafts', (_req, res) => res.json(Object.fromEntries([
    ['tableLibrary', true],
    ['libraryRemoval', true],
    ...drafts.all().map(([question, draft]) => [question, photoList(draft, route)]),
  ])))
  const sourceFile = 'homework-signals.qmd'
  const repos = new Map(['draft', 'qa'].map(slot => [slot, join(draftDirectory, `qmd-${slot}.git`)]))
  api.get('/source/:slot', async (req, res, next) => {
    const repo = repos.get(req.params.slot)
    if (!repo) return res.sendStatus(404)
    try {
      const { revision, source } = await readClassroomDraftSource(repo, sourceFile)
      res.json({ revision, document: source })
    } catch (error) { next(error) }
  })
  api.put('/source/:slot', async (req, res, next) => {
    const repo = repos.get(req.params.slot)
    if (!repo) return res.sendStatus(404)
    const { document, revision, changeId } = req.body || {}
    if (typeof document !== 'string' || document.length > 384_000 ||
        typeof revision !== 'string' || !/^[a-f0-9]{40}$/.test(revision) ||
        typeof changeId !== 'string' || !/^[a-f0-9-]{36}$/.test(changeId)) {
      return res.status(422).json({ error: 'The draft is missing its QMD source, revision or change ID.' })
    }
    try {
      const linkedPaths = signalsLinkedPaths(document, route)
      const attachments = drafts.all().flatMap(([, draft]) => draft.photos)
        .filter(photo => linkedPaths.has(photo.path))
        .map(photo => ({ path: photo.path, bytes: Buffer.from(photo.data.slice(photo.data.indexOf(',') + 1), 'base64') }))
      const current = await readClassroomDraftSource(repo, sourceFile)
      const expectedRevision = current.source === document ? current.revision : revision
      const result = await saveClassroomDraftSource(repo, sourceFile, { expectedRevision, source: document, attachments })
      if (result.conflict) return res.status(409).json({ error: `The server has a newer draft at ${result.revision.slice(0, 8)}.` })
      return res.json({ revision: result.revision, changeId })
    } catch (error) { next(error) }
  })
  api.get('/notebook', (_req, res) => res.json(drafts.notebook.read()))
  api.put('/notebook', (req, res) => {
    const { revision, changeId, document } = req.body || {}
    if (!Number.isSafeInteger(revision) || revision < 0 || typeof changeId !== 'string' || !/^[0-9a-f-]{36}$/.test(changeId)) {
      return res.status(422).json({ error: 'The notebook save is missing a valid revision or change ID.' })
    }
    let next
    try { next = restoreNotebook(document, notebookTemplate) }
    catch (error) { return res.status(422).json({ error: error.message }) }
    const state = drafts.notebook.save(revision, changeId, next)
    if (state) return res.json(state)
    const current = drafts.notebook.read().revision
    return res.status(409).json({ error: `This copy is at revision ${revision}. The server has revision ${current}.` })
  })
  api.patch('/drafts/:question', (req, res) => {
    const { question } = req.params
    if (!questions.includes(question)) return res.sendStatus(404)
    const { text, attachment, photo } = req.body || {}
    const previous = drafts.get(question)
    const draft = { ...previous, photos: [...previous.photos], tables: [...(previous.tables || [])] }
    if (text !== undefined) {
      if (typeof text !== 'string' || text.length > 32_000) return res.status(422).json({ error: 'Answer text is too long.' })
      draft.text = text
    }
    if (attachment?.kind === 'table' && photo === undefined) {
      const { id, data } = attachment
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof data !== 'string' ||
          !data.startsWith('| ') || data.length > signalsTableLimit) {
        return res.status(422).json({ error: 'The table must be a Markdown table under 96,000 characters.' })
      }
      if (!draft.tables.some(table => table.id === id)) {
        draft.tables.push({ id, data })
      }
    } else if (attachment !== undefined || photo !== undefined) {
      const data = attachment?.data ?? photo
      const kind = attachment?.kind ?? 'photo'
      if (typeof data !== 'string') return res.status(422).json({ error: 'A photo file is required.' })
      const id = photo !== undefined ? createHash('sha256').update(data).digest('hex') : attachment?.id
      const encoded = typeof id === 'string' && /^[a-f0-9-]{36,64}$/.test(id) && ['photo', 'plot'].includes(kind)
        ? encodePhoto(question, draft.photos.length + 1, id, data, kind) : null
      if (!encoded) {
        const error = kind === 'plot' ? 'The rendered plot must be a PNG under 8 MB.' : 'Choose a JPEG, PNG, WebP or HEIF photo under 8 MB.'
        return res.status(422).json({ error })
      }
      if (!draft.photos.some(entry => entry.id === id)) {
        draft.photos.push(encoded)
      }
    }
    draft.revision++
    drafts.save(question, draft)
    return res.json(photoList(draft, route))
  })
  api.delete('/drafts/:question/library/:kind/:id', async (req, res, next) => {
    const { question, kind, id } = req.params
    if (!questions.includes(question) || !['image', 'table'].includes(kind) || !/^[a-f0-9-]{36,64}$/.test(id)) {
      return res.sendStatus(404)
    }
    try {
      if (kind === 'image') {
        const current = photoList(drafts.get(question), route)
        const photo = current.photos.find(item => item.id === id && !item.removed)
        if (!photo) return res.json(current)
        const documents = await Promise.all([...repos.values()].filter(repo => existsSync(repo))
          .map(repo => readClassroomDraftSource(repo, sourceFile)))
        const linked = documents.some(({ source }) => signalsImageLinked(source, photo.path, route)) ||
          drafts.all().some(([, draft]) => signalsImageLinked(draft.text || '', photo.path, route))
        if (linked) return res.status(409).json({ error: signalsLinkedImageMessage(photo.name) })
      }
      const draft = drafts.get(question)
      const items = kind === 'image' ? draft.photos : draft.tables || []
      const index = items.findIndex(item => item.id === id && !item.removed)
      if (index < 0) return res.json(photoList(draft, route))
      // An external checkout can still hold an earlier reference to this path.
      items[index] = kind === 'image' ? { ...items[index], removed: true } : { id, removed: true }
      draft.revision++
      drafts.save(question, draft)
      return res.json(photoList(draft, route))
    } catch (error) { next(error) }
  })
  api.get('/photos/:name', (req, res) => {
    const path = `photos/${req.params.name}`
    const photo = drafts.all().flatMap(([, draft]) => draft.photos).find(asset => asset.path === path)
    if (!photo) return res.sendStatus(404)
    const comma = photo.data.indexOf(',')
    return res.type(photo.data.slice(5, comma).split(';')[0]).send(Buffer.from(photo.data.slice(comma + 1), 'base64'))
  })
  api.get('/controls.js', (_req, res) => res.sendFile(controlsPath))
  api.get(studentPage, (_req, res) => {
    const studentHtml = page.replace(/<!--tlda-file-app-switch-->[\s\S]*?<!--\/tlda-file-app-switch-->/g, '')
    const body = lastBodyCloseIndex(studentHtml)
    const controls = `<script src="${route}/controls.js"></script>`
    res.type('html').send(body < 0 ? studentHtml + controls : studentHtml.slice(0, body) + controls + studentHtml.slice(body))
  })
  const publication = createStaticPublicationRouter({ dir: stage })
  api.use((req, res, next) => {
    if (req.path === '/static/book/homework/signals-pilot-tones.wav' ||
        assetPrefixes.some(prefix => req.path.startsWith(prefix))) return publication(req, res, next)
    return res.sendStatus(404)
  })
  app.use(route, api)
}
