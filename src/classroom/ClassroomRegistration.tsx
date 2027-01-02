import { useEffect, useRef, useState } from 'react'
import { classroomApi, classroomDraftHref, classroomProfiles, type ClassroomIdentity } from './api'
import { ProfileFields } from './ClassroomPicture'
import { cropPicture, type Crop } from './cropPicture'
import { classroomCourseId, readClassroomToken, rememberClassroomToken } from './classroomToken'
import { ACTIVE_CONFIG } from '../activeConfig'
import { classroomRegistrationHref } from './classroomRegistrationLink'
import { passkeysSupported, saveClassroomPasskey, signInWithClassroomPasskey } from './classroomPasskeys'
import { ConnectPositron } from './ClassroomConnectEditor'
import './ClassroomWorkspace.css'
import './ClassroomProfile.css'

type Course = { id: string; title: string }

/**
 * Join a class: pick it, say who you are, make a passkey. The one page every
 * student starts from, whether from a page's own link, which names the class,
 * or from the class site's, which does not.
 */
export function ClassroomRegistration() {
  const params = new URLSearchParams(window.location.search)
  const project = params.get('project')
  const connecting = params.has('challenge')
  // The homework that somebody came here from, to be taken back to.
  const homework = connecting ? null : params.get('homework')
  const [courses, setCourses] = useState<Course[] | null>(null)
  const [named] = useState(() => params.has('course'))
  const [courseId, setCourseId] = useState(params.get('course') || '')
  // The class goes in the address too: every request signs in to the class the
  // address names, and a reload stays on it.
  const choose = (id: string) => {
    const url = new URL(window.location.href)
    if (id) url.searchParams.set('course', id)
    else url.searchParams.delete('course')
    window.history.replaceState(null, '', url)
    setError(''); setNames(undefined); setCrop(null); setCourseId(id)
  }
  const [preferredName, setPreferredName] = useState('')
  const [email, setEmail] = useState('')
  const [pronouns, setPronouns] = useState('')
  const [names, setNames] = useState<string[] | null>()
  const [crop, setCrop] = useState<Crop | null>(null)
  const [pictureError, setPictureError] = useState(false)
  const [member, setMember] = useState<ClassroomIdentity | null>(null)
  const [step, setStep] = useState<'who' | 'passkey' | 'done'>('who')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const course = courses?.find(candidate => candidate.id === courseId)
  const title = course?.title || courseId

  useEffect(() => {
    let live = true
    classroomApi.openCourses().then(({ courses: open }) => {
      if (!live) return
      setCourses(open)
      if (open.length === 1 && !new URLSearchParams(window.location.search).has('course')) choose(open[0].id)
    }).catch(failure => { if (live) setError((failure as Error).message) })
    return () => { live = false }
  }, [])

  // Who would see a picture, for the form to say.
  useEffect(() => {
    if (!courseId) return
    let live = true
    classroomProfiles(courseId).instructors().then(result => { if (live) setNames(result.names) }).catch(() => { if (live) setNames(null) })
    return () => { live = false }
  }, [courseId])

  // Somebody already in this class is not somebody to join it again: the link is
  // the same for everyone, and it takes them in.
  useEffect(() => {
    if (step !== 'who' || !courseId || !readClassroomToken(courseId)) return
    let live = true
    classroomApi.me().then(actor => { if (live && actor.role === 'student' && actor.courseId === courseId) { setMember(actor); setStep('done') } }).catch(() => {})
    return () => { live = false }
  }, [courseId, step])

  /** Back to the homework or page this was opened from, the editor that asked, or the class. */
  const next = (() => {
    if (homework) return classroomDraftHref(homework)
    if (project && !connecting) return classroomRegistrationHref(window.location.href, project, ACTIVE_CONFIG.classroomCourseUrl)
    const url = new URL(window.location.href)
    if (connecting) url.searchParams.set('workspace', 'classroom-connect')
    else url.searchParams.delete('workspace')
    url.searchParams.set('course', courseId || classroomCourseId())
    return url.href
  })()

  // Somebody who has just joined goes straight to the homework, once their picture
  // is saved. Nobody else does: where the homework sends them back here again, as
  // when the browser keeps no cookie, the two pages would take turns for ever.
  const joined = useRef<Promise<boolean> | null>(null)
  useEffect(() => {
    if (step !== 'done' || !homework) return
    let live = true
    void joined.current?.then(saved => { if (live && saved) window.location.replace(classroomDraftHref(homework)) })
    return () => { live = false }
  }, [step, homework])

  const act = async (work: () => Promise<void>) => {
    if (busy) return
    setBusy(true); setError('')
    try { await work() } catch (failure) { setError((failure as Error).message) } finally { setBusy(false) }
  }
  const join = () => act(async () => {
    const registered = await classroomApi.register(courseId, { preferredName: preferredName.trim(), pronouns: pronouns.trim(), universityLogin: email.trim() })
    // Kept before anything else is shown, so closing the tab here loses nothing.
    rememberClassroomToken(courseId, registered.enrollmentToken, { id: `student:${registered.student.id}`, displayName: registered.student.displayName })
    setMember({ role: 'student', studentId: registered.student.id, courseId, displayName: registered.student.displayName, preferredName: registered.student.displayName })
    joined.current = !crop ? Promise.resolve(true) : cropPicture(crop).then(blob => classroomProfiles(courseId).upload(blob, registered.enrollmentToken)).then(() => true, () => { setPictureError(true); return false })
    setStep(passkeysSupported() ? 'passkey' : 'done')
  })
  const joinWithPasskey = () => act(async () => {
    await signInWithClassroomPasskey(courseId, classroomApi, { join: true })
    setMember(await classroomApi.me())
    joined.current = Promise.resolve(true)
    setStep('done')
  })

  return <main className="classroomWorkspace classroomRegistration">
    <header><div><h1>{title ? `Join ${title}` : 'Join your class'}</h1></div></header>
    {!courseId && <section className="classroomTokenResult">
      {courses === null && !error && <p>Loading…</p>}
      {courses?.length === 0 && <p>No class is open to join right now.</p>}
      {courses?.map(open => <button key={open.id} type="button" onClick={() => choose(open.id)}>{open.title}</button>)}
    </section>}
    {courseId && step === 'who' && <form onSubmit={event => { event.preventDefault(); void join() }}>
      <label>Name you go by<input required value={preferredName} onChange={event => setPreferredName(event.target.value)} autoComplete="name" /></label>
      <label>University email<input required type="email" value={email} onChange={event => setEmail(event.target.value)} autoComplete="email" /></label>
      {names !== null ? <ProfileFields course={courseId} names={names} pronouns={pronouns} setPronouns={setPronouns} crop={crop} onChange={setCrop} />
        : <label>Pronouns (optional)<input value={pronouns} onChange={event => setPronouns(event.target.value)} /></label>}
      <button type="submit" disabled={busy}>{busy ? 'Joining…' : 'Join'}</button>
      {passkeysSupported() && <div className="classroomPasskeyFallback">
        <p>Been here before? Your passkey works for every class.</p>
        <button type="button" disabled={busy} onClick={() => void joinWithPasskey()}>Join with my passkey</button>
      </div>}
      {!named && (courses?.length ?? 0) > 1 && <button type="button" disabled={busy} onClick={() => choose('')}>Choose another class</button>}
    </form>}
    {courseId && step === 'passkey' && <section className="classroomTokenResult">
      <h2>Make a passkey</h2>
      <p>It’s how you sign in from now on, with your fingerprint, face or screen lock. There’s no password.</p>
      <button type="button" disabled={busy} onClick={() => void act(async () => { await saveClassroomPasskey(courseId); setStep('done') })}>Make a passkey</button>
      <button type="button" disabled={busy} onClick={() => setStep('done')}>Not now</button>
    </section>}
    {courseId && step === 'done' && <section className="classroomTokenResult">
      <h2>You’re in {title}</h2>
      <p>Signed in as {member?.displayName || member?.preferredName}.</p>
      <a className="classroomContinueLink" href={next}>{connecting ? 'Connect your editor' : homework ? 'Go to the homework' : params.get('location') ? 'Back to the page' : 'Go to class'}</a>
      {!connecting && <ConnectPositron courseId={courseId} className="classroomContinueLink" />}
    </section>}
    {pictureError && <p role="alert" className="classroomError">Your picture didn’t save. You can add it in your account.</p>}
    {error && <p role="alert" className="classroomError">{error}</p>}
  </main>
}
