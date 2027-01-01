import { useEffect, useRef, useState } from 'react'
import { classroomProfiles, type Classmate, type ClassroomIdentity } from './api'
import { Portrait, ProfileFields } from './ClassroomPicture'
import { cropPicture, type Crop } from './cropPicture'
import { readClassroomToken, rememberClassroomToken } from './classroomToken'
import { CLASSROOM_SESSION_READY } from './privateTransport'
import './ClassroomProfile.css'

function EditProfile({ course, names, studentId, close }: {
  course: string; names: string[]; studentId: string; close: () => void
}) {
  const [person, setPerson] = useState<Classmate>()
  const [name, setName] = useState('')
  const [pronouns, setPronouns] = useState('')
  // An untouched picture, an explicit removal, or a new square.
  const [crop, setCrop] = useState<Crop | null>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    void classroomProfiles(course).mine().then(row => {
      setName(row.name)
      setPronouns(row.pronouns || '')
      setPerson(row)
    }).catch(() => setError('Your profile could not be loaded.'))
  }, [course])

  async function save() {
    if (busy || !person) return
    setBusy(true)
    setError('')
    const api = classroomProfiles(course)
    try {
      const saved = await api.save(name, pronouns)
      const token = readClassroomToken(course)
      if (token) rememberClassroomToken(course, token, { id: `student:${studentId}`, displayName: saved.name })
      window.dispatchEvent(new Event(CLASSROOM_SESSION_READY))
      if (crop) await api.upload(await cropPicture(crop))
      else if (crop === null && person.picture) await api.remove()
      close()
    } catch (failure) {
      setError((failure as Error).message)
    } finally { setBusy(false) }
  }

  return <form onSubmit={event => { event.preventDefault(); void save() }}>
    {person && <fieldset disabled={busy}>
      <label>Name you go by<input required value={name} onChange={event => setName(event.target.value)} autoComplete="name" /></label>
      <ProfileFields course={course} names={names} current={person} crop={crop} onChange={setCrop}
        pronouns={pronouns} setPronouns={setPronouns} />
      <button type="submit">{busy ? 'Saving…' : 'Save changes'}</button>
    </fieldset>}
    {error && <div className="classroomError" role="alert">{error}</div>}
  </form>
}

// Recheck only while a name or the instructor page is on screen. Drop
// the previous result on refusal, a failed refresh or a tab switch.
function usePeople(course: string, id?: string) {
  const [rows, setRows] = useState<Classmate[]>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const api = classroomProfiles(course)
    let timer: number
    let generation = 0
    async function refresh() {
      window.clearTimeout(timer)
      const current = ++generation
      if (document.hidden) { setRows(undefined); return }
      try {
        const people = id ? [await api.classmate(id)] : (await api.faces()).students
        if (generation !== current) return
        setRows(people)
        setFailed(false)
      } catch {
        if (generation !== current) return
        setRows(undefined)
        setFailed(true)
      }
      timer = window.setTimeout(refresh, 2000)
    }
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      generation++
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [course, id])
  return { rows, failed }
}

export function ClassmateName({ course, profileId, name }: { course: string; profileId: string; name: string }) {
  const { rows } = usePeople(course, profileId)
  const person = rows?.[0]
  if (person?.profileId !== profileId) return <>{name}</>
  return <span className="classroom-classmate"><Portrait course={course} person={person} />{person.name}</span>
}

function Faces({ course }: { course: string }) {
  const { rows, failed } = usePeople(course)
  if (failed) return <p role="alert">The class list could not be loaded.</p>
  if (!rows) return <p>Loading class list…</p>
  if (!rows.length) return <p>No students have registered yet.</p>
  return <ul className="classroom-faces">{rows.map(person => <li key={person.profileId}>
    <div><Portrait course={course} person={person} /></div>
    <strong>{person.name}</strong>
    {person.pronouns && <span>{person.pronouns}</span>}
  </li>)}</ul>
}

export function ClassroomProfile({ identity }: { identity: ClassroomIdentity }) {
  const course = identity.courseId
  const [names, setNames] = useState<string[]>()
  const dialog = useRef<HTMLDialogElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    void classroomProfiles(course).instructors().then(result => setNames(result.names)).catch(() => setNames(undefined))
  }, [course])
  if (!names) return null
  const student = identity.role === 'student'
  const title = student ? 'Edit profile' : 'Class list'
  return <>
    <button type="button" onClick={() => {
      setOpen(true)
      dialog.current?.showModal()
    }}>{title}</button>
    <dialog ref={dialog} className={student ? 'classroom-profile' : 'classroom-profile classroom-roster'}
      aria-label={title} onClose={() => setOpen(false)}>
      <header><h1>{student ? title : course}</h1><button type="button" onClick={() => dialog.current?.close()}>Close</button></header>
      {open && (student ? <EditProfile course={course} names={names} studentId={identity.studentId} close={() => dialog.current?.close()} />
        : <Faces course={course} />)}
    </dialog>
  </>
}
