/**
 * Where a student's enrolment token lives between visits.
 *
 * The class link is one address handed to a whole course, so it cannot carry
 * anybody's token. Until now the token existed only in the URL registration
 * navigated to, which made that URL the student's only way back in: close the
 * tab and the shared class link answered with a registration form, which then
 * refused them for being already registered. They were holding a valid token
 * with nowhere to put it.
 *
 * The URL still wins wherever it carries one. A device-transfer link and an
 * instructor opening a student's work both name the token explicitly, and
 * neither may be overruled by whatever this browser happens to remember.
 */

import { readClassroomTokenFrom } from '../../shared/classroom-token-read.mjs'
import { DATABASE_HTTP } from '../activeConfig'

const STORAGE_PREFIX = 'tlda-classroom-token'

export interface ClassroomAccount {
  id: string
  displayName: string
}

interface RememberedAccount extends ClassroomAccount {
  token: string
}

interface CourseAccounts {
  activeId: string | null
  activeToken: string | null
  accounts: RememberedAccount[]
}

function storedAccounts(courseId: string): CourseAccounts {
  const empty: CourseAccounts = { activeId: null, activeToken: null, accounts: [] }
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}:${courseId}`)
    if (!raw?.startsWith('{')) return { ...empty, activeToken: raw }
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed?.accounts) ? parsed : empty
  } catch { return empty }
}

function writeAccounts(courseId: string, state: CourseAccounts): void {
  const key = `${STORAGE_PREFIX}:${courseId}`
  if (state.activeId || state.activeToken || state.accounts.length) {
    window.localStorage.setItem(key, JSON.stringify(state))
  } else {
    window.localStorage.removeItem(key)
  }
}

export function rememberedClassroomAccounts(courseId: string): RememberedAccount[] {
  return storedAccounts(courseId).accounts
}

/** The id of whoever is signed in here, going by this browser, before the server has said. */
export function rememberedClassroomReader(courseId: string): string | null {
  return storedAccounts(courseId).activeId?.match(/^(?:student|instructor):(.+)$/)?.[1] ?? null
}

export function selectClassroomAccount(courseId: string, id: string | null, token: string | null): void {
  const state = storedAccounts(courseId)
  preserveUnidentifiedAccount(state, token)
  writeAccounts(courseId, { ...state, activeId: id, activeToken: token })
}

function preserveUnidentifiedAccount(state: CourseAccounts, nextToken: string | null): void {
  const previous = state.activeToken
  if (previous && previous !== nextToken && !state.accounts.some(row => row.token === previous)) {
    state.accounts.push({ id: 'legacy', displayName: 'Previously signed-in account', token: previous })
  }
}

export function signOutClassroomAccount(courseId: string, id: string): void {
  const state = storedAccounts(courseId)
  writeAccounts(courseId, { activeId: null, activeToken: null, accounts: state.accounts.filter(account => account.id !== id) })
}

export function watchClassroomAccountChange(): () => void {
  const courseId = classroomCourseId()
  const key = `${STORAGE_PREFIX}:${courseId}`
  const identity = (stored: string | null) => {
    const token = readClassroomTokenFrom('', courseId, () => stored)
    if (token) return token
    try { return stored && JSON.parse(stored)?.activeId } catch { return null }
  }
  const update = (event: StorageEvent) => {
    if (event.key !== key || event.storageArea !== window.localStorage) return
    if (new URLSearchParams(window.location.search).has('classroomToken')) return
    if (identity(event.oldValue) === identity(event.newValue)) return
    window.location.reload()
  }
  window.addEventListener('storage', update)
  return () => window.removeEventListener('storage', update)
}

/**
 * The course this page is about. Registration already defaulted to `qtm285`
 * when the URL named none; that default lives here now so the page that stores
 * a token and the pages that read it back cannot disagree about which course
 * they are keyed under.
 */
export function classroomCourseId(): string {
  return new URLSearchParams(window.location.search).get('course') || 'qtm285'
}

export function readClassroomToken(courseId = classroomCourseId()): string | null {
  // Storage can be unavailable — private browsing, or a blocked third-party
  // context. That is a student who still has their own Continue link, not a
  // failure worth showing anyone, so it reads as "no remembered token".
  return readClassroomTokenFrom(window.location.search, courseId,
    (key: string) => window.localStorage.getItem(key))
}

export function forgetClassroomToken(courseId: string): void {
  const state = storedAccounts(courseId)
  writeAccounts(courseId, { activeId: null, activeToken: null, accounts: state.accounts })
}

/**
 * The other place a student's enrolment token has to live: Positron's secret
 * store, which the extension's `classroom-token` URI handler writes.
 *
 * It is here rather than on the registration screen because registration is no
 * longer the only page that has a token in hand and a student who needs Positron
 * connected. A repaired student has both and never saw that screen.
 */
export function positronConnectUrl(enrollmentToken: string): string {
  const next = new URL('positron://tlda-labs.tlda-classroom/classroom-token')
  next.searchParams.set('server', new URL(DATABASE_HTTP, window.location.href).origin)
  next.searchParams.set('token', enrollmentToken)
  return next.toString()
}

export function rememberClassroomToken(courseId: string, token: string, account: ClassroomAccount): void {
  try {
    const state = storedAccounts(courseId)
    preserveUnidentifiedAccount(state, token)
    writeAccounts(courseId, {
      activeId: account.id,
      activeToken: token,
      accounts: [...state.accounts.filter(row => row.id !== account.id && row.token !== token), { ...account, token }],
    })
  } catch {
    // See above. Forgetting costs this student their Continue link, not their work.
  }
}
