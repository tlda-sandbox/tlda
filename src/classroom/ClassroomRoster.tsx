import { useState } from 'react'
import { classroomApi, type CourseStatus } from './api'
import { ExportArchiveButton } from './ExportArchiveButton'

/** A link that signs one student back in, for somebody who has lost every device that was. */
export function SignInLink({ courseId, studentId, name }: { courseId: string; studentId: string; name: string }) {
  const [link, setLink] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  if (link) return <input readOnly value={link} aria-label={`Sign-in link for ${name}`} title="Works once, for a week. Send it only to them."
    ref={field => field?.select()} onFocus={event => event.currentTarget.select()} />
  return <>
    <button type="button" disabled={busy} onClick={() => {
      setBusy(true); setError('')
      void classroomApi.createRepairLink(courseId, studentId)
        .then(({ repairUrl }) => { setLink(repairUrl); void navigator.clipboard?.writeText(repairUrl).catch(() => {}) })
        .catch(failure => setError((failure as Error).message))
        .finally(() => setBusy(false))
    }}>Copy sign-in link</button>
    {error && <small role="alert" className="classroomError">{error}</small>}
  </>
}

/** Under the table of hand-ins: who is expected and hasn't joined, the class list, and everything as files. */
export function ClassroomRoster({ courseId, status, onChange }: { courseId: string; status: CourseStatus; onChange: () => void }) {
  const [text, setText] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const open = () => {
    if (text !== null) return
    classroomApi.classList(courseId).then(({ people }) => setText(people.map(({ name, email }) => `${name}, ${email}`).join('\n')))
      .catch(failure => setNotice((failure as Error).message))
  }
  const save = () => {
    setBusy(true); setNotice('')
    void classroomApi.saveClassList(courseId, text || '').then(({ people, unread }) => {
      setText([...people.map(({ name, email }) => `${name}, ${email}`), ...unread].join('\n'))
      setNotice(`Saved ${people.length} ${people.length === 1 ? 'person' : 'people'}.${unread.length ? ` ${unread.length} ${unread.length === 1 ? 'line has' : 'lines have'} no email and ${unread.length === 1 ? 'wasn’t' : 'weren’t'} saved: ${unread.join('; ')}` : ''}`)
      onChange()
    }).catch(failure => setNotice((failure as Error).message)).finally(() => setBusy(false))
  }
  return <>
    {(status.notJoined?.length ?? 0) > 0 && <p>Hasn’t joined: {status.notJoined!.map(person => person.name).join(', ')}</p>}
    <details onToggle={event => { if (event.currentTarget.open) open() }}>
      <summary>Class list</summary>
      <p>One person a line, with their email. Anybody can still join; somebody who isn’t listed is marked.</p>
      <textarea aria-label="Class list" rows={12} cols={60} value={text ?? ''} disabled={text === null} onChange={event => setText(event.target.value)} />
      <p><button type="button" disabled={busy || text === null} onClick={save}>Save class list</button> {notice && <span role="status">{notice}</span>}</p>
    </details>
    <p>{status.assignments.map(assignment => <ExportArchiveButton key={assignment.id} courseId={courseId} only={{ id: assignment.id, title: assignment.title }} />)}</p>
  </>
}
