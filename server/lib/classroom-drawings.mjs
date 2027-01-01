// Brings the pictures of a student's handwriting in their homework up to date
// with the strokes, wherever those were drawn. Asked before a draft is read, so
// the page, the editor, the ZIP and the hand-in all have the same one.
import { homeworkNotebookPage, pageRoomId, studentOverlayRoomId } from '../../shared/classroom-rooms.mjs'
import { answerDrawings, firstDrawingPath, placeDrawings, placedDrawings } from '../../packages/tlda-notebook/src/core/drawings.mjs'
import { readClassroomDraftSource, saveClassroomDraftSource } from './classroom-draft-source.mjs'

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
  await saveClassroomDraftSource(repoPath, qmdFile, {
    expectedRevision: current.revision, source: next,
    attachments: [...drawings.values()].filter(({ path }) => held.has(path)).map(({ path, svg }) => ({ path, bytes: Buffer.from(svg) })),
    remove: [...placed].filter(([question, path]) => paths.has(question) && !held.has(path) && path !== firstDrawingPath(question)).map(([, path]) => path),
  })
}
