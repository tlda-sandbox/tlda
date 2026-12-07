import { useEffect, useMemo, useRef, useState } from 'react'
import { classroomApi, type ClassroomIdentity, type RegisteredStudent } from './api'
import { positronConnectUrl, readClassroomToken, rememberClassroomToken } from './classroomToken'
import { ClassroomAccountMenu } from './ClassroomAccountMenu'
import { SavePasskeyButton } from './ClassroomPasskeysSection'
import './ClassroomWorkspace.css'

/**
 * The Classroom section of the document panel's Account tab: the same unified
 * account menu the reader's account chip opens — identity, passkeys,
 * another-device linking, switch/add account, sign-out — not a second,
 * separate account surface. A panel with no course in view and no identity
 * shows nothing at all.
 */
export function ClassroomDeviceTransferSettings() {
  const classroomToken = readClassroomToken()
  const courseParam = new URLSearchParams(window.location.search).get('course') || ''
  const [identity, setIdentity] = useState<ClassroomIdentity | null>(null)

  // Identity is asked for even with no URL or remembered token: an
  // instructor's browser carries the HttpOnly session cookie the first
  // handoff set, and the request helper already sends it. The server
  // resolves who that is; this control only shows the side it admits.
  // The remembered-token and course dependencies stay: when the student's
  // credential or the course being asked about changes, who this browser
  // is gets asked again, from a cleared state.
  useEffect(() => {
    let live = true
    setIdentity(null)
    classroomApi.me()
      .then(resolved => { if (live) setIdentity(resolved) })
      .catch(() => {})
    return () => { live = false }
  }, [classroomToken, courseParam])

  if (!identity && !courseParam) return null

  return <div className="prefs-subsection">
    <div className="prefs-subsection-title">Classroom</div>
    <ClassroomAccountMenu identity={identity} />
  </div>
}

export function ClassroomDeviceTransferRedeem() {
  const params = useMemo(() => new URLSearchParams(window.location.search), [])
  const courseId = params.get('course') || ''
  const transferCode = params.get('transfer') || ''
  const started = useRef(false)
  const [registration, setRegistration] = useState<RegisteredStudent | null>(null)
  const [error, setError] = useState(() => courseId && transferCode ? '' : 'This transfer link is incomplete.')

  useEffect(() => {
    if (started.current) return
    started.current = true
    if (!courseId || !transferCode) return
    classroomApi.redeemDeviceTransfer(courseId, transferCode)
      .then(redeemed => {
        // Same reason registration remembers: this device is now the student's,
        // and a single-use transfer link cannot be replayed to get back in.
        rememberClassroomToken(courseId, redeemed.enrollmentToken, { id: `student:${redeemed.student.id}`, displayName: redeemed.student.displayName })
        setRegistration(redeemed)
      })
      .catch(nextError => setError((nextError as Error).message))
  }, [courseId, transferCode])

  const continueUrl = useMemo(() => {
    if (!registration) return ''
    const landing = params.get('landing')
    const candidate = landing?.startsWith('/') ? new URL(landing, window.location.origin) : null
    const validLanding = candidate?.origin === window.location.origin
      && candidate.pathname === '/'
      && candidate.searchParams.get('workspace') === 'classroom-work'
      && !!candidate.searchParams.get('assignment')
    const next = validLanding && candidate ? candidate : new URL(window.location.href)
    next.searchParams.delete('workspace')
    next.searchParams.delete('transfer')
    next.searchParams.delete('landing')
    if (validLanding) next.searchParams.set('workspace', 'classroom-work')
    next.searchParams.set('course', courseId)
    next.searchParams.delete('classroomToken')
    return next.toString()
  }, [courseId, params, registration])

  return <main className="classroomWorkspace classroomRegistration classroomDeviceTransferRedeem">
    <header><div><h1>Add {courseId || 'this class'} to this device</h1></div></header>
    {!registration && !error && <section className="classroomTokenResult"><p>Adding this class…</p></section>}
    {registration && <section className="classroomTokenResult">
      <h2>Class added</h2>
      <p>This device now opens the same classroom work as your other device.</p>
      <SavePasskeyButton courseId={courseId} />
      {/*
        The other half of being set up, and the half that used to be reachable
        only from the registration screen. A student who is here because Positron
        asked them for a token has no way to answer that question and no way back
        to the page that would have answered it for them; this is that page.
      */}
      <a className="classroomContinueLink" href={positronConnectUrl(registration.enrollmentToken)}>Connect Positron</a>
      <a className="classroomContinueLink" href={continueUrl}>Continue to class</a>
    </section>}
    {error && <section className="classroomTokenResult">
      <h2>Could not add this class</h2>
      <p className="classroomError">{error}</p>
      <p>Create a new link from Account on a device where the class already works, or ask your instructor for another link.</p>
    </section>}
  </main>
}
