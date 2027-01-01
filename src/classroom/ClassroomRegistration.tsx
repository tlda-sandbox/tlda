import { useEffect, useState } from 'react'
import { classroomApi, classroomProfiles, type RegisteredStudent } from './api'
import { ProfileFields } from './ClassroomPicture'
import { cropPicture, type Crop } from './cropPicture'
import { classroomCourseId, positronConnectUrl, readClassroomToken, rememberClassroomToken } from './classroomToken'
import { ACTIVE_CONFIG } from '../activeConfig'
import { classroomRegistrationHref } from './classroomRegistrationLink'
import { passkeysSupported, signInWithClassroomPasskey } from './classroomPasskeys'
import { SavePasskeyButton } from './ClassroomPasskeysSection'
import './ClassroomWorkspace.css'
import './ClassroomProfile.css'

/** The class itself: the registration workspace dropped. */
function classUrl(project: string): string {
  return classroomRegistrationHref(window.location.href, project, ACTIVE_CONFIG.classroomCourseUrl)
}

export function ClassroomRegistration() {
  const params = new URLSearchParams(window.location.search)
  const courseId = classroomCourseId()
  const project = params.get('project')
  const [preferredName, setPreferredName] = useState('')
  const [pronouns, setPronouns] = useState('')
  const [names, setNames] = useState<string[] | null>()
  const [crop, setCrop] = useState<Crop | null>(null)
  const [pictureError, setPictureError] = useState(false)
  const [universityLogin, setUniversityLogin] = useState('')
  const [registration, setRegistration] = useState<RegisteredStudent | null>(null)
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)

  // Somebody who registered already is not a somebody to register again. The
  // class link is shared, so this is the same URL for everyone: a student
  // opening it a second time went to a form that answered "that university
  // login is already registered" and stopped there. Their token is remembered
  // now, so the link means "go to class" from the second visit onward.
  const remembered = readClassroomToken(courseId)
  const returning = Boolean(remembered && project && !registration)
  useEffect(() => {
    if (returning) return
    void classroomProfiles(courseId).instructors().then(result => setNames(result.names)).catch(() => setNames(null))
  }, [courseId, returning])
  useEffect(() => {
    if (!returning || !project || !remembered) return
    window.location.replace(classUrl(project))
  }, [returning, project, remembered])

  // Arriving from a page's Register link, the way back is that page: the same
  // address without the registration workspace. The browser now holds the
  // credential, so the page opens signed in.
  const pageUrl = (() => {
    if (!params.get('location')) return null
    const url = new URL(window.location.href)
    url.searchParams.delete('workspace')
    return url.href
  })()
  const continueUrl = registration ? (project ? classUrl(project) : pageUrl) : null

  const register = async (event: React.FormEvent) => {
    event.preventDefault()
    if (submitting) return
    try {
      setSubmitting(true)
      setError('')
      const registered = await classroomApi.register(courseId, { preferredName: preferredName.trim(), pronouns: pronouns.trim(), universityLogin: universityLogin.trim() })
      // Remembered before it is shown, so a student who closes the tab on the
      // token screen is still enrolled on this browser rather than locked out
      // of a value the server will not print again.
      rememberClassroomToken(courseId, registered.enrollmentToken, { id: `student:${registered.student.id}`, displayName: registered.student.displayName })
      setRegistration(registered)
      if (crop) {
        void cropPicture(crop).then(blob => classroomProfiles(courseId).upload(blob, registered.enrollmentToken))
          .catch(() => setPictureError(true))
      }
    } catch (nextError) {
      setError((nextError as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  const signInWithPasskey = async () => {
    if (submitting) return
    try {
      setSubmitting(true)
      setError('')
      await signInWithClassroomPasskey(courseId)
      const destination = project ? classUrl(project) : pageUrl
      if (destination) window.location.replace(destination)
      else window.location.reload()
    } catch (nextError) {
      setError((nextError as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  if (returning) return <main className="classroomWorkspace classroomRegistration">
    <header><div><h1>Register for {courseId}</h1></div></header>
    <section className="classroomTokenResult"><p>Taking you to class…</p></section>
  </main>

  return <main className="classroomWorkspace classroomRegistration">
    <header><h1>Register for {courseId}</h1></header>
    {!registration ? <form onSubmit={register}>
      <label>University login<input required value={universityLogin} onChange={event => setUniversityLogin(event.target.value)} autoCapitalize="none" autoCorrect="off" /></label>
      <label>Name you go by<input required value={preferredName} onChange={event => setPreferredName(event.target.value)} autoComplete="name" /></label>
      {names !== null ? <ProfileFields course={courseId} names={names} pronouns={pronouns} setPronouns={setPronouns}
        crop={crop} onChange={setCrop} /> :
        <label>Pronouns (optional)<input value={pronouns} onChange={event => setPronouns(event.target.value)} /></label>}
      <button type="submit" disabled={submitting}>{submitting ? 'Registering…' : 'Register'}</button>
      {passkeysSupported() && <div className="classroomPasskeyFallback">Already registered?{' '}
        <button type="button" disabled={submitting} onClick={() => void signInWithPasskey()}>Sign in</button>
      </div>}
      {error && <p className="classroomError">{error}</p>}
    </form> : <section className="classroomTokenResult">
      <h2>Registration complete</h2>
      {pictureError && <p role="alert" className="classroomError">Your picture didn’t save. You can add it in your account.</p>}
      <p>This browser will remember you. The class link takes you straight in from now on.</p>
      <SavePasskeyButton courseId={courseId} />
      <a className="classroomContinueLink" href={positronConnectUrl(registration.enrollmentToken)}>Connect Positron</a>
      {continueUrl && <a className="classroomContinueLink" href={continueUrl}>{project ? 'Continue to class' : 'Back to the page'}</a>}
    </section>}
  </main>
}
