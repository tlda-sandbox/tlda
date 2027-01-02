import { useState } from 'react'
import { DATABASE_HTTP } from '../activeConfig'
import { readClassroomToken } from './classroomToken'
import { privateCredentials } from './privateTransport'

/** Save something only this reader may have, with their sign-in sent beside the request and never in its address. */
export async function downloadPrivate(path: string, name: string) {
  const token = readClassroomToken()
  const endpoint = `${DATABASE_HTTP}/api/classroom${path}`
  const response = await fetch(endpoint, { credentials: privateCredentials(endpoint), headers: token ? { 'x-tlda-student-token': token } : {} })
  if (!response.ok) throw new Error((await response.json()).error || `Download failed (${response.status})`)
  if (!response.headers.get('content-type')?.includes('application/zip')) throw new Error('The server did not return an export archive.')
  const url = URL.createObjectURL(await response.blob())
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  requestAnimationFrame(() => URL.revokeObjectURL(url))
}

export function ExportArchiveButton({ courseId, assignmentId, only }: { courseId?: string; assignmentId?: string; only?: { id: string; title: string } }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const download = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const path = assignmentId
        ? `/assignments/${encodeURIComponent(assignmentId)}/mine/export`
        : `/courses/${encodeURIComponent(courseId!)}/export${only ? `?assignment=${encodeURIComponent(only.id)}` : ''}`
      await downloadPrivate(path, assignmentId ? `${assignmentId}-my-work.zip` : `${only?.id ?? courseId}-submissions.zip`)
    } catch (failure) {
      setError((failure as Error).message)
    } finally { setBusy(false) }
  }
  return <>
    <button type="button" disabled={busy} onClick={() => void download()}>
      {busy ? 'Preparing download…' : assignmentId ? 'Download source and feedback files' : only ? `Download ${only.title}` : 'Export submission and feedback files'}
    </button>
    {error && <span className="classroomError" role="alert">{error}</span>}
  </>
}
