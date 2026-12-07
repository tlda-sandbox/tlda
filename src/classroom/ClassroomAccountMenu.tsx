import { useEffect, useRef, useState } from 'react'
import { saveSticky } from '../sticky/stickySession'
import { classroomApi, type ClassroomIdentity } from './api'
import { classroomCourseId, readClassroomToken, rememberClassroomToken, rememberedClassroomAccounts,
  selectClassroomAccount, signOutClassroomAccount, type ClassroomAccount } from './classroomToken'
import { CLASSROOM_SESSION_READY } from './privateTransport'
import { passkeysSupported, signInWithClassroomPasskey } from './classroomPasskeys'
import { ClassroomPasskeysSection } from './ClassroomPasskeysSection'
import { ClassroomAnotherDevice } from './ClassroomAnotherDevice'
import './ClassroomWorkspace.css'

export async function activateClassroomCredential(courseId: string, token: string, id?: string) {
  const { account } = await classroomApi.switchBrowserAccount(courseId, { id, token })
  rememberClassroomToken(courseId, token, account)
  return account
}

/**
 * The ONE Classroom account menu: context-sensitive, in one place.
 *
 * Signed out it offers only signed-out actions — passkey sign-in, registration,
 * and a collapsed credential fallback. Signed in it shows who is signed in,
 * their passkeys, another-device linking, a collapsed switch/add-account
 * section, and sign-out. A signed-in reader is never asked to sign in: the
 * passkey button and credential form live only behind the switch disclosure
 * (or in the signed-out view), never inline beside "Sign out".
 *
 * `identity` may be passed by a parent that already resolved it (ClassroomApp);
 * otherwise the menu resolves it itself (gradebook header, settings panel).
 * `registerHref` adds the registration link to the signed-out view.
 * `onSignedIn` refreshes the parent after a signed-out sign-in; without one
 * the page reloads.
 */
export function ClassroomAccountMenu({ identity: knownIdentity, registerHref, onSignedIn }: {
  identity?: ClassroomIdentity | null
  registerHref?: string
  onSignedIn?: () => void
}) {
  const [loadedIdentity, setLoadedIdentity] = useState<ClassroomIdentity | null>()
  const identity = knownIdentity === undefined ? loadedIdentity : knownIdentity
  const courseId = identity?.courseId || classroomCourseId()
  const activeId = identity && (identity.role === 'student' ? `student:${identity.studentId}` : `instructor:${identity.instructorId}`)
  const displayName = identity?.displayName || identity?.preferredName
  const [cookieAccounts, setCookieAccounts] = useState<ClassroomAccount[]>([])
  const [credential, setCredential] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let live = true
    const refresh = () => {
      void classroomApi.browserAccounts(courseId).then(({ accounts }) => { if (live) setCookieAccounts(accounts) })
        .catch(() => {})
      if (knownIdentity === undefined) {
        void classroomApi.me().then(actor => { if (live) setLoadedIdentity(actor) })
          .catch(() => { if (live) setLoadedIdentity(null) })
      }
    }
    refresh()
    window.addEventListener(CLASSROOM_SESSION_READY, refresh)
    return () => { live = false; window.removeEventListener(CLASSROOM_SESSION_READY, refresh) }
  }, [courseId, knownIdentity])

  useEffect(() => {
    const token = readClassroomToken(courseId)
    if (token && activeId && displayName && !new URLSearchParams(window.location.search).has('classroomToken')
      && !rememberedClassroomAccounts(courseId).some(account => account.id === activeId && account.token === token)) {
      rememberClassroomToken(courseId, token, { id: activeId, displayName })
    }
  }, [activeId, courseId, displayName])

  const remembered = rememberedClassroomAccounts(courseId)
  const choices = new Map(cookieAccounts.map(account => [account.id, account]))
  for (const account of remembered) choices.set(account.id, account)
  const canUsePasskeys = passkeysSupported()
  const alternate = [...choices.values()].filter(account => account.id !== activeId)
  if (identity === undefined) return null

  const changeAccount = async (change: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      if (!await saveSticky()) return
      await change()
      const next = new URL(window.location.href)
      next.searchParams.delete('classroomToken')
      next.searchParams.delete('student')
      window.history.replaceState(null, '', next)
      window.location.reload()
    } catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }

  const switchAccount = async (id: string) => {
    const token = remembered.find(account => account.id === id)?.token
    if (token) await activateClassroomCredential(courseId, token, id === 'legacy' ? undefined : id)
    else {
      await classroomApi.switchBrowserAccount(courseId, { id })
      selectClassroomAccount(courseId, id, null)
    }
  }

  // A signed-out sign-in only needs the parent to re-resolve; the session the
  // server just established is already in place. Without a parent to refresh,
  // a reload re-resolves everything.
  const signedIn = async (signIn: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try {
      await signIn()
      setCredential('')
      if (onSignedIn) onSignedIn()
      else window.location.reload()
    } catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }

  if (!identity) {
    return <div className="classroom-account">
      {canUsePasskeys && <button type="button" className="classroom-account-primary" disabled={busy}
        onClick={() => void signedIn(() => signInWithClassroomPasskey(courseId))}>Sign in with passkey</button>}
      {registerHref && <a className="classroom-account-register" href={registerHref}>Register for this class</a>}
      <details className="classroom-account-credential">
        <summary>Sign in with a credential</summary>
        <form onSubmit={event => {
          event.preventDefault()
          void signedIn(() => activateClassroomCredential(courseId, credential.trim()))
        }}>
          <label>Classroom credential <input type="password" autoComplete="off" value={credential} onChange={event => setCredential(event.target.value)} /></label>
          <button type="submit" disabled={busy || !credential.trim()}>Sign in</button>
        </form>
      </details>
      {error && <p role="alert" className="classroomError">{error}</p>}
    </div>
  }

  const signedInId = identity.role === 'student' ? `student:${identity.studentId}` : `instructor:${identity.instructorId}`

  return <div className="classroom-account">
    <span className="classroom-account-identity">Signed in as {displayName || 'Instructor'}</span>
    {canUsePasskeys && <section className="classroom-account-section">
      <h3>Passkeys</h3>
      <ClassroomPasskeysSection courseId={courseId} activeId={signedInId} />
    </section>}
    <ClassroomAnotherDevice identity={identity} />
    <details className="classroom-account-switch">
      <summary>Switch / add account</summary>
      <div className="classroom-account-switch-options">
        {alternate.map(account => <button key={account.id} type="button" disabled={busy}
          onClick={() => void changeAccount(() => switchAccount(account.id))}>{account.displayName}</button>)}
        {canUsePasskeys && <button type="button" disabled={busy} onClick={() => void changeAccount(async () => {
          await signInWithClassroomPasskey(courseId)
        })}>Sign in with passkey</button>}
        <form onSubmit={event => {
          event.preventDefault()
          void changeAccount(async () => { await activateClassroomCredential(courseId, credential.trim()) })
        }}>
          <label>Classroom credential <input type="password" autoComplete="off" value={credential} onChange={event => setCredential(event.target.value)} /></label>
          <button type="submit" disabled={busy || !credential.trim()}>Sign in</button>
        </form>
      </div>
    </details>
    <button type="button" disabled={busy} onClick={() => void changeAccount(async () => {
      await classroomApi.signOutBrowserAccount(courseId, signedInId)
      signOutClassroomAccount(courseId, signedInId)
    })}>Sign out</button>
    {error && <p role="alert" className="classroomError">{error}</p>}
  </div>
}

/**
 * The Classroom reader's account entry point: a small chip fixed at the top
 * right, on both the course gradebook view and a page view. Signed out it
 * reads "Sign in"; signed in it names who is signed in. Either way it opens
 * the one account menu — the corner course button keeps only course
 * navigation and homework.
 */
export function ClassroomAccountChip({ identity, registerHref, onSignedIn }: {
  identity: ClassroomIdentity | null
  registerHref?: string
  onSignedIn?: () => void
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false) }
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', escape)
    return () => { window.removeEventListener('pointerdown', outside, true); window.removeEventListener('keydown', escape) }
  }, [open])
  const who = identity?.displayName || identity?.preferredName || (identity?.role === 'instructor' ? 'Instructor' : null)
  return <div ref={root} className="classroom-account-chip-root">
    <button type="button" className="classroom-account-chip" aria-expanded={open}
      aria-label={identity ? `Classroom account, signed in as ${who}` : 'Classroom account, sign in or register'}
      onClick={() => setOpen(value => !value)}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="8" r="4" />
        <path d="M4 21c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5" />
      </svg>
      <span>{who || 'Sign in'}</span>
    </button>
    {open && <div className="classroom-account-popover" role="dialog" aria-label="Classroom account">
      <ClassroomAccountMenu identity={identity} registerHref={registerHref} onSignedIn={() => { setOpen(false); onSignedIn?.() }} />
    </div>}
  </div>
}
