import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Router } from 'express'
import { bareAddress, pictureIn } from '../../packages/note-file/pictures.mjs'
import { picturesIn, readReturnedNote } from '../lib/returned-notes.mjs'
import { findPassage, passageSpan, placeInVersions, printedNames } from '../../shared/compare-text.mjs'
import { defaultTexTarget } from '../../shared/document-roots.mjs'
import { versionsOfTags } from '../lib/checkout-tags.mjs'
import { sectionAround } from '../lib/passage-section.mjs'
import { presentSlot, problem, readSlots, recordRanking, registerOption, requireSlot, saveSlots, summarizeSlot, withdrawOption } from '../lib/passage-options-store.mjs'
import { outputDir, readRequestProject, serializeProjectStoreOperation, sourceLifecycleStore, validateSourceFilePath } from '../lib/project-store.mjs'
import { historicalRenderInput } from '../lib/shadow-repo.mjs'
import { emitGlobalEvent } from '../lib/sync-rooms.mjs'

const run = promisify(execFile)
const hashPattern = /^[a-f0-9]{7,40}$/i
const nonempty = value => typeof value === 'string' && !!value.trim()

export async function persistOptions(name, slots, slot, action) {
  await saveSlots(name, slots)
  emitGlobalEvent('passage-options-changed', { name, file: slot.file, slot_id: slot.slot_id, action })
}

async function comparisonRefs(req) {
  const { name } = req.params
  if (req.query.versions !== undefined) {
    const refs = [...new Set(String(req.query.versions).split(',').filter(Boolean))]
    if (refs.some(hash => !hashPattern.test(hash))) throw problem(400, 'versions must be comma-separated Git hashes')
    return refs.map(hash => ({ hash }))
  }
  const send = req.app.locals.sendProjectSourceDaemon
  if (!send) return []
  try {
    const { tags } = await send(name, 'project-git-remote', { operation: 'checkout-tags' })
    // Match History (src/historyVersions.ts): only annotated milestone tags
    // appear automatically in Edits; lightweight backup/scratch tags stay out
    // unless explicitly opened in a Whole version column.
    return (await versionsOfTags(name, tags)).filter(tag => tag.hash && tag.named)
  } catch (e) {
    if (e.code === 'NO_CHECKOUT') return []
    throw problem(503, 'Could not read checkout tags for ' + name + ': ' + e.message)
  }
}

// Historical Git commits are immutable, so memoize `(storeProject, hash, file)`
// text reads across Edits refreshes and fetch uncached versions in parallel.
const VERSION_CACHE_MAX = 512
const versionFileCache = new Map()

function cacheVersionFile(key, value) {
  if (versionFileCache.has(key)) versionFileCache.delete(key)
  versionFileCache.set(key, value)
  if (versionFileCache.size > VERSION_CACHE_MAX) {
    versionFileCache.delete(versionFileCache.keys().next().value)
  }
}

async function readOneVersion(name, file, hash) {
  const key = `${outputDir(name)}\0${hash}\0${file}`
  const hit = versionFileCache.get(key)
  if (hit) return hit
  const work = (async () => {
    try {
      const { repoDir, input, revision, timestamp } = await historicalRenderInput(name, hash)
      const { stdout: text } = await run('git', ['show', input + ':' + file], {
        cwd: repoDir, encoding: 'utf8', timeout: 10000, maxBuffer: 20 * 1024 * 1024,
      })
      return { revision, date: new Date(timestamp).toISOString(), text }
    } catch (error) {
      // An unresolvable ref or a file which did not exist has no selectable text.
      if (!error.message.startsWith('No version ') && !/does not exist|exists on disk, but not in/.test(error.message)) throw error
      return null
    }
  })()
  cacheVersionFile(key, work)
  work.catch(() => { if (versionFileCache.get(key) === work) versionFileCache.delete(key) })
  return work
}

async function readVersions(name, file, refs) {
  const versions = []
  const CONCURRENCY = 6
  const fetched = new Array(refs.length)
  for (let i = 0; i < refs.length; i += CONCURRENCY) {
    const slice = refs.slice(i, i + CONCURRENCY)
    const results = await Promise.all(slice.map(({ hash }) => readOneVersion(name, file, hash)))
    results.forEach((value, k) => { fetched[i + k] = value })
  }
  for (let i = 0; i < refs.length; i++) {
    const found = fetched[i]
    if (!found) continue
    const tag = refs[i].name
    const short = found.revision.slice(0, 7)
    versions.push({ name: tag ? tag + ' · ' + short : short + ' · ' + found.date.slice(0, 10), hash: found.revision, date: found.date, text: found.text })
  }
  return versions
}

export async function prepareSelection(name, text, revision, { file, passage, next, slot_id, option_id, editedBy, why }, replaced) {
  const slots = await readSlots(name)
  let selectedOption = null
  if (slot_id || option_id) {
    const slot = slot_id ? requireSlot(slots, slot_id) : slots.find(s => s.options.some(o => o.option_id === option_id))
    const range = findPassage(text, passage, file)
    const inner = slot && findPassage(text, slot.current_source, file)
    if (!slot || slot.file !== file || inner.error || inner.start < range.start || inner.end > range.end) {
      throw problem(409, 'This slot has changed since the passage was opened.')
    }
    const span = passageSpan(text, range, file)
    if (span.source !== passage) throw problem(409, 'The passage has changed since it was opened.')
    if (option_id) {
      const option = slot.options.find(o => o.option_id === option_id)
      selectedOption = option ?? null
      let expected = option && span.widen(inner, option.source)
      if (/^ver:[a-f0-9]{7}$/.test(option_id)) {
        const versions = await readVersions(name, file, [{ hash: option_id.slice(4) }])
        const place = placeInVersions(text, range, versions, file)
        if (!place.grown) expected = place.versions[0]?.passage
      }
      if (expected !== next) throw problem(409, 'Option ' + option_id + ' does not match this passage and replacement.')
    }
    slot_id = slot.slot_id
  }
  const { slot, option } = registerOption(slots, text, revision, {
    file, before: replaced.before, after: replaced.after, edited: true, slot_id, author: editedBy || null, author_name: editedBy || '',
    why: typeof why === 'string' ? why : '',
    selected_kind: selectedOption?.kind ?? null,
  }, true)
  if (typeof option_id === 'string' && option_id.startsWith('ver:')) {
    for (const vote of Object.values(slot.rankings)) {
      vote.ranking = vote.ranking.map(id => id === option_id ? option.option_id : id)
    }
  }
  return { slots, slot, option, selectedOption }
}

async function buildNames(name, project, refs) {
  const targets = project.targets?.length ? project.targets : [defaultTexTarget(project)].filter(Boolean)
  const bbl = [], labels = [], macros = {}
  const read = async path => {
    try { return await readFile(path, 'utf8') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  for (const { texBase } of targets) {
    const base = join(outputDir(name), texBase)
    const bibliography = await read(base + '.bbl')
    if (bibliography) bbl.push(bibliography)
    const map = await read(base + '-theorem-map.json')
    if (map) labels.push(JSON.parse(map))
    const preamble = await read(base + '-macros.json')
    if (preamble) Object.assign(macros, JSON.parse(preamble).macros)
    for (const { hash } of refs) {
      const old = await read(join(outputDir(name), 'history', 'shadow-' + hash.slice(0, 7), texBase + '.bbl'))
      if (old) bbl.push(old)
    }
  }
  return { names: printedNames(bbl, labels), macros, targets }
}

async function snapshot(req, { allowMissingRevisionIfEmpty = false } = {}) {
  const { name } = req.params
  const project = await readRequestProject(req, name)
  if (!project) throw problem(404, 'Unknown project ' + name)
  const slots = await readSlots(name)
  const git = await (await sourceLifecycleStore(name)).gitRepository()
  const revision = await git.head(name)
  if (!revision) {
    if (allowMissingRevisionIfEmpty && slots.length === 0) return { name, project, git, revision: null, slots }
    throw problem(404, name + ' has no accepted source')
  }
  return { name, project, git, revision, slots }
}

async function list(req, res) {
  const isSummary = req.query.summary === '1'
  const { name, project, git, revision, slots } = await snapshot(req, { allowMissingRevisionIfEmpty: isSummary })
  const selected = slots.filter(slot => !req.query.file || slot.file === req.query.file)
  const files = [...new Set(selected.map(slot => slot.file))]
  if (isSummary) {
    const summarized = []
    if (files.length && revision) {
      const sources = await git.readRevisionFiles(revision, files)
      for (const file of files) {
        const text = sources.get(file)?.toString('utf8')
        for (const slot of selected.filter(s => s.file === file)) {
          summarized.push(summarizeSlot(slot, { text }))
        }
      }
    }
    const pending_slots = summarized.filter(s => !s.stale && s.pending_count > 0).length
    const pending_options = summarized.reduce((acc, s) => acc + (s.stale ? 0 : s.pending_count), 0)
    res.json({ project: name, revision, pending_slots, pending_options, slots: summarized })
    return
  }
  const refs = files.length ? await comparisonRefs(req) : []
  const { names, macros, targets } = await buildNames(name, project, refs)
  const result = []
  if (files.length) {
    const sources = await git.readRevisionFiles(revision, files)
    for (const file of files) {
      const text = sources.get(file)?.toString('utf8')
      const versions = text ? await readVersions(name, file, refs) : []
      const target = (targets.find(t => t.mainFile === file) || (targets.length === 1 && targets[0]))?.texBase
      for (const slot of selected.filter(s => s.file === file)) {
        result.push({ target, ...presentSlot(slot, { text, revision, versions, names, includeSuperseded: req.query.includeSuperseded === '1', type: req.query.type === '1' }) })
      }
    }
  }
  result.sort((a, b) => a.file.localeCompare(b.file) || Number(a.stale) - Number(b.stale) || a.start_word - b.start_word)
  res.json({ project: name, revision, slots: result, macros })
}

async function register(req, res) {
  const { file, before, after, edited, why, author, author_name, base_revision, slot_id } = req.body || {}
  if (![file, before, author, author_name, why].every(nonempty) || /[\r\n\0]/.test(file) || typeof after !== 'string' || typeof edited !== 'boolean') {
    throw problem(400, 'Expected file, before, after, edited, why, author and author_name')
  }
  const { name, git, revision, slots } = await snapshot(req)
  if (base_revision && base_revision !== revision) throw problem(409, 'Compared ' + base_revision + ', accepted revision is ' + revision)
  try { validateSourceFilePath(name, file) } catch (e) { throw problem(400, e.message) }
  const text = (await git.readRevisionFiles(revision, [file])).get(file)?.toString('utf8')
  if (text === undefined) throw problem(404, file + ' is absent at ' + revision)
  const { slot, option } = registerOption(slots, text, revision, { file, before, after, edited, why, author, author_name, slot_id })
  await persistOptions(name, slots, slot, 'register')
  res.json({ slot_id: slot.slot_id, option_id: option.option_id, revision })
}

/**
 * POST /passage-options/returned { upload, added_by }: what somebody changed in
 * a note that came back, as proposals for it, with the wording that was sent
 * where the passage was changed here as well. Asked again, it answers with the
 * ones that are there.
 */
async function registerReturned(req, res) {
  const { upload, added_by } = req.body || {}
  if (!nonempty(upload) || !/^[^/\\\0]+\.md(?:\.html)?$/i.test(upload) || !nonempty(added_by)) throw problem(400, 'Expected upload, the name of an uploaded note, and added_by')
  const { name, git, revision, slots } = await snapshot(req)
  const author = `returned:${upload}`, made = slots.filter(slot => slot.options.some(option => option.author === author))
  if (made.length) return res.json({ slot_ids: made.map(slot => slot.slot_id) })
  // By the route that stores uploads, which reads this file's neighbors.
  const { resolveUploadPath } = await import('./fleet.mjs')
  const note = await readReturnedNote(resolveUploadPath(upload), { own: [req.hostname], only: name, slots }).catch(error => { throw problem(error.code === 'ENOENT' ? 404 : 500, `${upload}: ${error.message}`) })
  if (!note?.file) throw problem(404, `${upload} is not from a note in ${name}`)
  const text = (await git.readRevisionFiles(revision, [note.file])).get(note.file).toString('utf8')
  const author_name = `From ${upload.replace(/^\d{13}-/, '')}`, why = `Came back in ${upload.replace(/^\d{13}-/, '')}, added by ${added_by.trim()}`
    + (note.sentFound ? '' : '. The version that was sent can’t be found, so this is held against the note as it is now')
    + (note.refused.length ? `. Left out, because it may do more than draw: ${note.refused.join(', ')}` : '')
  const ids = []
  for (const { before, after, sent, pictures } of note.changes) {
    const input = { file: note.file, before, edited: false }
    // First how it was, so that what came back is the newest.
    const was = sent && registerOption(slots, text, revision, { ...input, after: sent, author: `${author}:sent`, author_name: 'As it was sent', why: 'It was changed here as well since it went out' })
    const { slot } = registerOption(slots, text, revision, { ...input, after, author, author_name, why, pictures, ...(was ? { slot_id: was.slot.slot_id } : {}) })
    if (!ids.includes(slot.slot_id)) ids.push(slot.slot_id)
  }
  const slot_ids = ids.filter(id => slots.some(slot => slot.slot_id === id))
  await saveSlots(name, slots)
  for (const id of slot_ids) emitGlobalEvent('passage-options-changed', { name, file: note.file, slot_id: id, action: 'register' })
  res.json({ slot_ids })
}

/** What goes into the project with `next`: the pictures it shows that came back with it, and aren't there yet. */
export async function picturesFor(slot, next, existing) {
  const { resolveUploadPath } = await import('./fleet.mjs'), files = new Map()
  for (const { author, pictures } of slot.options) for (const [path, name] of Object.entries(pictures || {})) {
    if (files.has(path) || existing.has(path) || !next.includes(path.slice(slot.file.lastIndexOf('/') + 1))) continue
    const address = (await picturesIn(resolveUploadPath(author.slice('returned:'.length)))).get(name)
    files.set(path, { path, content: pictureIn(bareAddress(address)).data, encoding: 'base64' })
  }
  return [...files.values()]
}

async function withdraw(req, res) {
  const { author, option_id } = req.body ?? {}
  if (!nonempty(author) || !nonempty(option_id)) throw problem(400, 'Expected author and option_id')
  if (option_id === 'live' || option_id.startsWith('ver:')) throw problem(409, 'The live text and historical versions cannot be withdrawn.')
  const { name, git, revision, slots } = await snapshot(req)
  const slot = slots.find(s => s.options.some(o => o.option_id === option_id))
  if (!slot) throw problem(404, 'Unknown option ' + option_id + ' in ' + name)
  const option = slot.options.find(o => o.option_id === option_id)
  const text = (await git.readRevisionFiles(revision, [slot.file])).get(slot.file)?.toString('utf8')
  withdrawOption(slot, option, author, text)
  await persistOptions(name, slots, slot, 'withdraw')
  res.json({ slot_id: slot.slot_id, option_id })
}

async function rank(req, res) {
  const { name, git, revision, slots } = await snapshot(req)
  const slot = requireSlot(slots, req.params.slotId)
  const { ranking } = req.body || {}
  const ranked = new Set([...Object.values(slot.rankings).flatMap(v => v.ranking), ...(Array.isArray(ranking) ? ranking : [])])
  const refs = [...ranked].filter(id => typeof id === 'string' && /^ver:[a-f0-9]{7}$/.test(id)).map(id => ({ hash: id.slice(4) }))
  const text = (await git.readRevisionFiles(revision, [slot.file])).get(slot.file)?.toString('utf8')
  const versions = await readVersions(name, slot.file, refs)
  const view = presentSlot(slot, { text, revision, versions })
  if (view.stale) throw problem(409, 'Passage ' + slot.slot_id + ' is stale at ' + revision)
  const ids = new Set([...view.options, ...slot.options].map(o => o.option_id))
  recordRanking(slot, req.body || {}, ids)
  await persistOptions(name, slots, slot, 'rank')
  const { rankings, ordered_option_ids, top_attribution } = presentSlot(slot, { text, revision, versions })
  res.json({ slot_id: slot.slot_id, rankings, ordered_option_ids, top_attribution })
}

async function critique(req, res) {
  const { message, from = 'fleet:tlda', to } = req.body || {}
  if (!nonempty(message) || !nonempty(from) || (to !== undefined && !nonempty(to))) throw problem(400, 'Expected a critique message and valid sender and recipient')
  const { name, git, revision, slots } = await snapshot(req)
  const slot = requireSlot(slots, req.params.slotId)
  const text = (await git.readRevisionFiles(revision, [slot.file])).get(slot.file)?.toString('utf8')
  const { line } = findPassage(text || '', slot.current_source, slot.file)
  if (!line) throw problem(409, 'Passage ' + slot.slot_id + ' is stale at ' + revision)
  const authors = [...new Set(slot.options.slice().reverse().filter(o => !o.superseded_by && o.author !== from
    && /^fleet:[\w-]+$/.test(o.author)).map(o => o.author))]
  const target = to || authors.join(' | ') || 'project:' + name + ' & coordinator'
  const metadata = { project: name, file: slot.file, line, slot_id: slot.slot_id }
  const send = req.app.locals.sendPassageCritique
  if (!send) throw problem(503, 'Fleet chat is unavailable for ' + name)
  const result = await send({ from, to: target, metadata,
    message: (slot.options.filter(o => o.kind === 'proposal' && !o.superseded_by).length > 1 ? 'None of these (' : 'What’s wrong with this edit (') + name + ', ' + slot.file + ', line ' + line + ', ' + slot.slot_id + '): ' + message.trim() })
  if (!result?.event_ids?.length) throw problem(502, result?.error || 'Fleet did not confirm a critique for ' + target)
  res.json({ ok: true, event_ids: result.event_ids })
}

/**
 * POST /passage-section { file, line, shown: [text, …], slot_id?, option_id? }
 * — the rest of the section around a passage somebody was shown in chat, as
 * `{ before, after, macros }`. It is read from the version the change was made
 * against, or else from the paper as it is, and is 404 when neither has it.
 */
async function section(req, res) {
  const { file, line, shown, slot_id, option_id } = req.body ?? {}
  if (!nonempty(file) || /[\r\n\0]/.test(file) || !Array.isArray(shown) || !shown.length || shown.length > 4 || shown.some(text => typeof text !== 'string')) throw problem(400, 'Required: file, and shown, the passage as it was shown')
  const { name, project, git, revision, slots } = await snapshot(req)
  try { validateSourceFilePath(name, file) } catch (e) { throw problem(400, e.message) }
  // A later comparison can merge overlapping slots, keeping the option IDs.
  const slot = slots.find(slot => slot.file === file && (option_id
    ? slot.options.some(option => option.option_id === option_id)
    : slot.slot_id === slot_id))
  const option = slot?.options.find(option => option.option_id === option_id) ?? slot?.options[0]
  const revisions = [...new Set([option?.base_revision, revision].filter(Boolean))]
  const texts = await Promise.all(revisions.map(async at => {
    return (await git.readRevisionFiles(at, [file])).get(file)?.toString('utf8')
  }))
  const { names, macros } = await buildNames(name, project, [])
  const around = sectionAround(texts, shown, { file, line: Number(line) || 1, names, revisions })
  if (!around) throw problem(404, 'That passage is not in ' + file + ' as it is, nor as it was when the change was made')
  res.set('Cache-Control', 'no-store')
  res.json({ ...around, macros })
}

export function passageOptionsRouter({ requireRead, requireOperatorWrite }) {
  const router = Router()
  const root = '/:name/passage-options'
  const handle = (fn, serialize = false) => async (req, res) => {
    try {
      if (serialize) await serializeProjectStoreOperation(req.params.name, () => fn(req, res))
      else await fn(req, res)
    } catch (e) { res.status(e.status || 500).json({ error: e.message }) }
  }
  router.get(root, requireRead, handle(list))
  router.post(root, requireOperatorWrite, handle(register, true))
  router.post(root + '/returned', requireOperatorWrite, handle(registerReturned, true))
  router.post(root + '/withdraw', requireOperatorWrite, handle(withdraw, true))
  router.post('/:name/passage-section', requireRead, handle(section))
  router.post(root + '/:slotId/rank', requireOperatorWrite, handle(rank, true))
  router.post(root + '/:slotId/critique', requireOperatorWrite, handle(critique))
  return router
}
