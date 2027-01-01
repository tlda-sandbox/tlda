// Brings the pictures of a student's handwriting in their homework up to date
// with the strokes, wherever those were drawn. Asked before a draft is read, so
// the page, the editor, the ZIP and the hand-in all have the same one.
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homeworkNotebookPage, pageRoomId, studentOverlayRoomId } from '../../shared/classroom-rooms.mjs'
import { answerDrawings, firstDrawingPath, placeDrawings, placedDrawings } from '../../packages/tlda-notebook/src/core/drawings.mjs'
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

export async function bringDrawingsIn({ repoPath, qmdFile, assignmentId, studentId, readRoomRecords }) {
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
  const pictures = [...drawings.values()].filter(({ path }) => held.has(path))
  await saveClassroomDraftSource(repoPath, qmdFile, {
    expectedRevision: current.revision, source: next,
    attachments: await Promise.all(pictures.map(async ({ path, svg }) => ({ path, bytes: Buffer.from(await withFonts(svg)) }))),
    remove: [...placed].filter(([question, path]) => paths.has(question) && !held.has(path) && path !== firstDrawingPath(question)).map(([, path]) => path),
  })
}
