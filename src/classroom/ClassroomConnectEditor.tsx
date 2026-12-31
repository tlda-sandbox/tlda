import { useEffect, useState } from 'react'
import { classroomApi, type ClassroomIdentity } from './api'
import { classroomCourseId, editorConnectUrl } from './classroomToken'
import { passkeysSupported, signInWithClassroomPasskey } from './classroomPasskeys'
import './ClassroomWorkspace.css'

const EDITORS: Record<string, string> = { positron: 'Positron', vscode: 'VS Code', 'vscode-insiders': 'VS Code', cursor: 'Cursor', vscodium: 'VSCodium', windsurf: 'Windsurf' }

/** Connect Positron from the website: a one-use code is made when it is pressed, never before. */
export function ConnectPositron({ courseId, className }: { courseId: string; className: string }) {
  const [error, setError] = useState('')
  const connect = () => {
    setError('')
    void classroomApi.createEditorCode(courseId)
      .then(({ transferCode }) => { window.location.href = editorConnectUrl('positron', transferCode) })
      .catch(failure => setError((failure as Error).message))
  }
  return <>
    <a className={className} href="#connect-positron" onClick={event => { event.preventDefault(); connect() }}>Connect Positron</a>
    {error && <p role="alert" className="classroomError">{error}</p>}
  </>
}

/**
 * Where an editor sends a student who hands in or syncs from it for the first
 * time. Pressing the button is what lets that one editor in: the code it makes
 * answers the challenge in this address, which only the asking editor can use.
 */
export function ClassroomConnectEditor() {
  const params = new URLSearchParams(window.location.search)
  const scheme = params.get('scheme') || ''
  const editor = EDITORS[scheme]
  const challenge = params.get('challenge') || ''
  const state = params.get('state') || ''
  const named = params.get('course')
  const [identity, setIdentity] = useState<ClassroomIdentity | null | undefined>()
  const [title, setTitle] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let live = true
    void classroomApi.me().then(async actor => {
      const usable = actor.role === 'student' && (!named || actor.courseId === named)
      const status = usable ? await classroomApi.status(actor.courseId) : null
      if (live) { setIdentity(usable ? actor : null); setTitle(status?.course.title || '') }
    }).catch(failure => {
      if (!live) return
      setIdentity(null)
      if (failure.status !== 401) setError(failure.message)
    })
    return () => { live = false }
  }, [named, attempt])

  const act = async (work: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await work() } catch (failure) { setError((failure as Error).message) } finally { setBusy(false) }
  }
  const register = new URL(window.location.href)
  register.searchParams.set('workspace', 'classroom-register')

  if (!editor || !challenge || !state) return <main className="classroomWorkspace classroomRegistration">
    <header><div><h1>Connect your editor</h1></div></header>
    <p className="classroomError">This address is not complete. Go back to your editor and try again.</p>
  </main>

  return <main className="classroomWorkspace classroomRegistration">
    <header><div><h1>Connect {editor}</h1></div></header>
    <section className="classroomTokenResult">
      {identity === undefined && <p>Loading…</p>}
      {identity === null && <>
        <p>Sign in to connect {editor}.</p>
        {passkeysSupported() && <button type="button" disabled={busy} onClick={() => void act(async () => {
          await signInWithClassroomPasskey(classroomCourseId()); setAttempt(value => value + 1)
        })}>Sign in with passkey</button>}
        <a className="classroomContinueLink" href={register.href}>Register for this class</a>
      </>}
      {identity && !code && <>
        <p>{editor} will hand in homework for {title} as {identity.displayName || identity.preferredName}.</p>
        <button type="button" disabled={busy} onClick={() => void act(async () => {
          const { transferCode } = await classroomApi.createEditorCode(identity.courseId, challenge)
          setCode(transferCode)
          // After the code is on the page: a browser that is asking about the
          // link, or cannot open it, may paint nothing more.
          window.setTimeout(() => { window.location.href = editorConnectUrl(scheme, transferCode, state) }, 200)
        })}>Connect {editor}</button>
      </>}
      {code && <>
        <p>Go back to {editor}. If it didn’t open, paste this there:</p>
        <input readOnly value={code} aria-label="Code for your editor" onFocus={event => event.currentTarget.select()} />
      </>}
      {error && <p role="alert" className="classroomError">{error}</p>}
    </section>
  </main>
}
