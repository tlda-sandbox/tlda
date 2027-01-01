import { useState } from 'react'
import { classroomApi, type CourseStatus, type WaitingHandIn } from './api'
import { ClassroomHomeworks } from './ClassroomHomeworks'
import { ExportArchiveButton, downloadPrivate } from './ExportArchiveButton'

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

const when = (time: string) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })

/** One hand-in that something was odd about: what, the file, and where it belongs. */
function Waiting({ courseId, status, row, onChange }: { courseId: string; status: CourseStatus; row: WaitingHandIn; onChange: () => void }) {
  const [assignmentId, setAssignmentId] = useState(status.assignments.some(item => item.id === row.assignmentId) ? row.assignmentId : '')
  const [studentId, setStudentId] = useState(row.likelyStudentId || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const act = (work: Promise<unknown>) => {
    setBusy(true); setError('')
    void work.catch(failure => setError((failure as Error).message)).finally(() => setBusy(false))
  }
  return <tr>
    <th>{row.displayName}{row.universityLogin && <small> {row.universityLogin}</small>}</th>
    <td>{when(row.submittedAt)}{row.pressedAt && <small> Pressed Submit {when(row.pressedAt)}, by their computer’s clock</small>}</td>
    <td>{row.problem}</td>
    <td><button type="button" disabled={busy} onClick={() => act(downloadPrivate(`/courses/${encodeURIComponent(courseId)}/hand-ins/${row.archiveFile}`, `${row.displayName}.zip`))}>Download</button></td>
    <td>
      <select aria-label={`Homework for ${row.displayName}’s hand-in`} value={assignmentId} onChange={event => setAssignmentId(event.target.value)}>
        <option value="">Which homework?</option>{status.assignments.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      </select>
      <select aria-label={`Student for ${row.displayName}’s hand-in`} value={studentId} onChange={event => setStudentId(event.target.value)}>
        <option value="">Which student?</option>{status.rows.map(student => <option key={student.id} value={student.id}>{student.displayName}</option>)}
      </select>
      <button type="button" disabled={busy || !assignmentId || !studentId} onClick={() => act(classroomApi.placeHandIn(courseId, row.archiveFile, { assignmentId, studentId }).then(onChange))}>Put it there</button>
      {error && <small role="alert" className="classroomError">{error}</small>}
    </td>
  </tr>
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
    {status.withoutPlace?.map(item => <p key={item.id} role="alert" className="classroomError">{item.title} is on the schedule and has no place on the class server yet. It goes out {when(item.outAt)} and is due {when(item.dueAt)}.</p>)}
    {(status.needsSorting?.length ?? 0) > 0 && <>
      <h2>These need sorting</h2>
      <table><tbody>{status.needsSorting!.map(row => <Waiting key={row.archiveFile} courseId={courseId} status={status} row={row} onChange={onChange} />)}</tbody></table>
    </>}
    <ClassroomHomeworks courseId={courseId} status={status} onChange={onChange} />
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
