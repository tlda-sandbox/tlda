import { useEffect, useState } from 'react'
import { classroomApi, type ClassroomPasskey } from './api'
import { passkeysSupported, saveClassroomPasskey } from './classroomPasskeys'
import './ClassroomWorkspace.css'

export function SavePasskeyButton({ courseId, onSaved }: { courseId: string; onSaved?: (passkey: ClassroomPasskey) => void }) {
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  if (!passkeysSupported()) return null

  const save = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const passkey = await saveClassroomPasskey(courseId)
      setSaved(true)
      onSaved?.(passkey)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return <div className="classroomPasskeyAction">
    <button type="button" disabled={busy || saved} onClick={() => void save()}>
      {saved ? 'Passkey saved' : busy ? 'Saving passkey…' : 'Save a passkey'}
    </button>
    {saved && <span role="status" className="classroomPasskeyNote">Next time you can sign in with Face ID, Touch ID, or your password manager.</span>}
    {error && <span role="alert" className="classroomError">{error}</span>}
  </div>
}

export function ClassroomPasskeysSection({ courseId, activeId }: { courseId: string; activeId: string }) {
  const [passkeys, setPasskeys] = useState<ClassroomPasskey[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!passkeysSupported() || !activeId) return
    let live = true
    void classroomApi.listPasskeys(courseId)
      .then(({ passkeys: rows }) => { if (live) setPasskeys(rows) })
      .catch(() => {})
    return () => { live = false }
  }, [courseId, activeId])

  if (!passkeysSupported() || !activeId) return null

  const save = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const created = await saveClassroomPasskey(courseId)
      setPasskeys(current => [created, ...current])
      setNotice(`Saved passkey "${created.label}".`)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const remove = async (id: string) => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await classroomApi.revokePasskey(courseId, id)
      setPasskeys(current => current.filter(item => item.id !== id))
      setNotice('Passkey removed.')
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return <div className="classroomPasskeys">
    <button type="button" disabled={busy} onClick={() => void save()}>
      {busy ? 'Working…' : passkeys.length ? 'Save another passkey' : 'Save a passkey'}
    </button>
    {passkeys.length > 0 && <ul className="classroomPasskeyList">
      {passkeys.map(item => <li key={item.id}>
        <span>{item.label}</span>
        <button type="button" disabled={busy} onClick={() => void remove(item.id)}>Remove</button>
      </li>)}
    </ul>}
    {notice && <span role="status" className="classroomPasskeyNote">{notice}</span>}
    {error && <span role="alert" className="classroomError">{error}</span>}
  </div>
}
