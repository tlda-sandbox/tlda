// Brings the pictures of a student's handwriting in their homework up to date
// with the strokes, wherever those were drawn. Asked before a draft is read, so
// the page, the editor, the ZIP and the hand-in all have the same one.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homeworkNotebookPage, pageRoomId, studentOverlayRoomId } from '../../shared/classroom-rooms.mjs'
import { answerDrawings } from '../../shared/answer-drawings.mjs'
import { firstDrawingPath, placeDrawings, placedDrawings } from '../../packages/tlda-notebook/src/core/drawings.mjs'
import { mathFonts } from '../../packages/tlda-notebook/src/core/drawing-words.mjs'
import { readClassroomDraftSource, saveClassroomDraftSource } from './classroom-draft-source.mjs'

/** `svg` with the fonts its formulas are set in, which a picture cannot ask for from elsewhere. */
async function withFonts(svg) {
  const faces = []
  for (const used of mathFonts(svg)) {
    const [family, style] = used.split('|'), file = weight => createRequire(import.meta.url).resolve(`katex/dist/fonts/${family}-${weight}.woff2`)
    const bytes = await readFile(file(style || 'Regular')).catch(() => readFile(file('Regular'))).catch(() => null)
    if (bytes) faces.push(`@font-face{font-family:'${family}';font-weight:${/Bold/.test(style) ? 700 : 400};font-style:${/Italic/.test(style) ? 'italic' : 'normal'};src:url(data:font/woff2;base64,${bytes.toString('base64')})}`)
  }
  return faces.length ? svg.replace(/^<svg [^>]*>/, open => `${open}<style>${faces.join('')}</style>`) : svg
}

/** Each answer's handwriting in the Library, and the files of it that the homework shows somewhere else too. */
function keepInLibrary(store, { assignmentId, studentId, source, pictures }) {
  const replace = []
  for (const [questionId, svg] of pictures) {
    const id = createHash('sha256').update(`handwriting\0${questionId}`).digest('hex')
    if (svg === null) {
      const item = store.listDraftLibrary(assignmentId, studentId, { questionId }).find(item => item.id === id && !item.removed)
      if (item && !source.includes(`(${item.path})`)) store.removeDraftLibraryItem(assignmentId, studentId, questionId, id)
      continue
    }
    const name = questionId.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
    const changed = store.putDraftLibraryDrawing(assignmentId, studentId, questionId, { id, data: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
      pathForSeq: seq => `photos/${name}-handwriting-${String(seq).padStart(2, '0')}.svg` })
    if (changed && source.includes(`(${changed.path})`)) replace.push({ path: changed.path, bytes: Buffer.from(svg) })
  }
  return replace
}

export async function bringDrawingsIn({ repoPath, qmdFile, assignmentId, studentId, readRoomRecords, store }) {
  const { documentKey, file } = homeworkNotebookPage(assignmentId)
  let records
  try { records = await readRoomRecords(studentOverlayRoomId(pageRoomId(`doc-${documentKey}`, file), studentId)) }
  catch (error) {
    // Nothing has ever been drawn on this homework.
    if (error.code === 'ENOENT') return
    throw error
  }
  const drawings = answerDrawings(records)
  const current = await readClassroomDraftSource(repoPath, qmdFile)
  const { source } = current
  const placed = placedDrawings(source)
  const paths = new Map()
  for (const [question, { path, error }] of drawings) {
    if (error) console.error(`[classroom] the strokes in ${question} of ${assignmentId} are kept, but could not be drawn: ${error}`)
    else paths.set(question, path)
  }
  // The last stroke was erased. A page that has only just put its picture in may
  // be ahead of its strokes, so that one waits for them.
  for (const [question, path] of placed) if (!drawings.has(question) && path !== firstDrawingPath(question)) paths.set(question, null)
  const next = placeDrawings(source, paths)
  if (next === source) return
  const held = new Set(placedDrawings(next).values())
  const made = new Map(await Promise.all([...drawings].filter(([, { path }]) => held.has(path)).map(async ([question, { path, svg }]) => [question, { path, svg: await withFonts(svg) }])))
  // One that did not change is left as it is there: the student may have taken it out.
  const replace = store ? keepInLibrary(store, { assignmentId, studentId, source: next,
    pictures: new Map([...paths].flatMap(([question, path]) => path === null ? [[question, null]] : made.has(question) && placed.get(question) !== path ? [[question, made.get(question).svg]] : [])) }) : []
  await saveClassroomDraftSource(repoPath, qmdFile, {
    expectedRevision: current.revision, source: next,
    attachments: [...made.values()].map(({ path, svg }) => ({ path, bytes: Buffer.from(svg) })), replace,
    remove: [...placed].filter(([question, path]) => paths.has(question) && !held.has(path) && path !== firstDrawingPath(question)).map(([, path]) => path),
  })
}
