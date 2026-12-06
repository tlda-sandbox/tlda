import { useEffect, useState } from 'react'
import { saveSticky } from '../sticky/stickySession'
import { classroomApi, type ClassroomIdentity } from './api'
import { classroomCourseId, readClassroomToken, rememberClassroomToken, rememberedClassroomAccounts,
  selectClassroomAccount, signOutClassroomAccount, type ClassroomAccount } from './classroomToken'
import { CLASSROOM_SESSION_READY } from './privateTransport'
import { passkeysSupported, signInWithClassroomPasskey } from './classroomPasskeys'
import { ClassroomPasskeysSection } from './ClassroomPasskeysSection'
import './ClassroomWorkspace.css'

export async function activateClassroomCredential(courseId: string, token: string, id?: string) {
  const { account } = await classroomApi.switchBrowserAccount(courseId, { id, token })
  rememberClassroomToken(courseId, token, account)
  return account
}

export function ClassroomAccountMenu({ identity: knownIdentity, compact = false }: { identity?: ClassroomIdentity | null; compact?: boolean }) {
  const [loadedIdentity, setLoadedIdentity] = useState<ClassroomIdentity | null>()
  const identity = knownIdentity === undefined ? loadedIdentity : knownIdentity
  const courseId = identity?.courseId || classroomCourseId()
  const activeId = identity && (identity.role === 'student' ? `student:${identity.studentId}` : `instructor:${identity.instructorId}`)
  const displayName = identity?.displayName || identity?.preferredName
  const [cookieAccounts, setCookieAccounts] = useState<ClassroomAccount[]>([])
  const [adding, setAdding] = useState(false)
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
  if (identity === undefined || (compact && !alternate.length && !canUsePasskeys)) return null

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

  return <details className="classroom-browser-accounts">
    <summary>{alternate.length ? 'Switch account' : 'Sign in to another Classroom account'}</summary>
    <div className="classroom-browser-account-options">
      {displayName && alternate.length > 0 && <span>Signed in as {displayName}</span>}
      {alternate.map(account => <button key={account.id} type="button" disabled={busy}
        onClick={() => void changeAccount(() => switchAccount(account.id))}>{account.displayName}</button>)}
      {activeId && <button type="button" disabled={busy} onClick={() => void changeAccount(async () => {
        await classroomApi.signOutBrowserAccount(courseId, activeId)
        signOutClassroomAccount(courseId, activeId)
      })}>Sign out</button>}
      {activeId && canUsePasskeys && <ClassroomPasskeysSection courseId={courseId} activeId={activeId} />}
      {canUsePasskeys && (!activeId || adding || !alternate.length) && <button type="button" disabled={busy} onClick={() => void changeAccount(async () => {
        await signInWithClassroomPasskey(courseId)
      })}>Sign in with passkey</button>}
      {activeId && alternate.length > 0 && !adding && <button type="button" disabled={busy} onClick={() => setAdding(true)}>Add account</button>}
      {activeId && (!alternate.length || adding) && <form onSubmit={event => {
        event.preventDefault()
        void changeAccount(async () => { await activateClassroomCredential(courseId, credential.trim()) })
      }}>
        <label>Classroom credential <input type="password" autoComplete="off" value={credential} onChange={event => setCredential(event.target.value)} /></label>
        <button type="submit" disabled={busy || !credential.trim()}>Sign in</button>
      </form>}
      {error && <p role="alert" className="classroomError">{error}</p>}
    </div>
  </details>
}
