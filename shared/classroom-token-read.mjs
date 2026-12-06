/** The reader's own credential: its URL wins, then its course-scoped storage. */
export function readClassroomTokenFrom(search, courseId, getStored) {
  const fromUrl = new URLSearchParams(search).get('classroomToken')
  if (fromUrl) return fromUrl
  try {
    const stored = getStored(`tlda-classroom-token:${courseId}`)
    if (!stored?.startsWith('{')) return stored
    const { activeToken } = JSON.parse(stored)
    return typeof activeToken === 'string' ? activeToken : null
  } catch { return null }
}
