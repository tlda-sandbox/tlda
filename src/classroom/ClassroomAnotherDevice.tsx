import { useEffect, useRef, useState } from 'react'
import { classroomApi, type Assignment, type ClassroomIdentity, type DeviceTransfer, type InstructorHandoff } from './api'
import { readClassroomToken } from './classroomToken'
import { presentationRoute } from '../presentationRoute'
import { PAGES_FROM } from '../activeConfig'
import { usePublicationPageInfo } from './usePublicationPageInfo'
import { publishedSolutionForAssignment } from './assignmentMatch'
import './ClassroomWorkspace.css'

// The assignment this page is already about, when every carrier present
// names the same one. Marking opens the solution chapter itself, so the
// current assignment can arrive as the assignment parameter, as the
// chapter's document project, in the docs project path the handoff
// destination builds, or as the publication location of the assignment's
// book page. Each present carrier resolves on its own; an unknown,
// ambiguous, or conflicting carrier means no preselection at all and the
// instructor chooses explicitly rather than being handed a guess.
function currentAssignmentId(assignments: Assignment[]): string {
  const resolve = (matches: Assignment[]): string | null =>
    matches.length === 1 ? matches[0].id : null
  const carriers: (string | null)[] = []
  const params = new URLSearchParams(window.location.search)
  const byId = params.get('assignment')
  if (byId !== null) carriers.push(resolve(assignments.filter(assignment => assignment.id === byId)))
  const project = params.get('project')
  if (project !== null) carriers.push(resolve(assignments.filter(assignment => assignment.solutionsDocKey === project)))
  const route = presentationRoute(window.location.pathname, window.location.search)
  if (route?.project) carriers.push(resolve(assignments.filter(assignment => assignment.solutionsDocKey === route.project)))
  if (route?.location) carriers.push(resolve(assignments.filter(assignment => assignment.bookPageFile?.replace(/^_book\//, '') === route.location)))
  if (!carriers.length || carriers.some(carrier => carrier === null)) return ''
  const first = carriers[0]
  return first && carriers.every(carrier => carrier === first) ? first : ''
}

/**
 * The student's half of "Another device": a single-use transfer link (with QR)
 * that adds this class to another device. A student whose browser holds no
 * enrolment token cannot mint one, so there is no section at all for them —
 * the account menu around this already says who they are.
 */
export function ClassroomStudentDeviceTransfer({ courseId }: { courseId: string }) {
  const classroomToken = readClassroomToken(courseId)
  const [transfer, setTransfer] = useState<DeviceTransfer | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  if (!classroomToken) return null

  const create = async () => {
    if (busy) return
    try {
      setBusy(true)
      setError('')
      const returnUrl = new URL(window.location.href)
      returnUrl.searchParams.delete('classroomToken')
      setTransfer(await classroomApi.createDeviceTransfer(courseId, `${returnUrl.pathname}${returnUrl.search}`))
    } catch (nextError) {
      setError((nextError as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return <section className="classroom-account-section">
    <h3>Another device</h3>
    <button type="button" onClick={create} disabled={busy}>
      {busy ? 'Creating…' : 'Add this class on another device'}
    </button>
    {transfer && <div className="classroomDeviceTransferResult">
      <img src={`data:image/svg+xml,${encodeURIComponent(transfer.qrSvg)}`} alt="QR code to add this class on another device" />
      <a href={transfer.transferUrl}>Open transfer link</a>
      <button type="button" onClick={() => navigator.clipboard.writeText(transfer.transferUrl)}>Copy link</button>
      <span>Single use; expires {new Date(transfer.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</span>
    </div>}
    {error && <div className="classroomError">{error}</div>}
  </section>
}

/**
 * The instructor's half of "Another device": a single-use sign-in link for a
 * homework's marking page on another device, minted for explicitly chosen
 * homework. A link minted for one homework must never surface under another:
 * if the selection moves while the mint is in flight, the response is
 * discarded rather than displayed under the wrong label.
 */
export function ClassroomInstructorDeviceHandoff({ courseId }: { courseId: string }) {
  const publication = usePublicationPageInfo(PAGES_FROM === 'files')
  const requestGeneration = useRef(0)
  const [sentAssignments, setSentAssignments] = useState<Assignment[]>([])
  const [assignmentId, setAssignmentId] = useState('')
  const selectionRef = useRef('')
  const chooseAssignment = (id: string) => {
    selectionRef.current = id
    setAssignmentId(id)
  }
  const [handoff, setHandoff] = useState<InstructorHandoff | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    requestGeneration.current += 1
    setHandoff(null)
    setError('')
    setSentAssignments([])
    chooseAssignment('')
    classroomApi.status(courseId)
      .then(status => {
        if (!live) return
        const sent = new Set<string>()
        for (const row of status.rows) {
          for (const cell of row.assignments) {
            if (cell.contentRef || cell.submittedAt) sent.add(cell.assignmentId)
          }
        }
        const choices = status.assignments.filter(assignment => sent.has(assignment.id))
        setSentAssignments(choices)
        chooseAssignment(currentAssignmentId(choices))
      })
      .catch(nextError => {
        // A confirmed instructor whose homework list failed to load is
        // told so in the error line; an empty list means the course
        // genuinely has no homework handed in yet. The two are not the
        // same and must not render the same.
        if (live) setError((nextError as Error).message)
      })
    return () => { live = false }
    // chooseAssignment only writes refs and state for this mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courseId])

  const createHandoff = async () => {
    if (busy || !assignmentId) return
    const mintedFor = assignmentId
    const generation = requestGeneration.current
    try {
      setBusy(true)
      setError('')
      const assignment = sentAssignments.find(candidate => candidate.id === mintedFor)
      const solution = assignment && PAGES_FROM === 'files'
        ? publishedSolutionForAssignment(publication.pages, assignment) : null
      if (PAGES_FROM === 'files' && !solution?.file) throw new Error(publication.error || (publication.loading
        ? 'The published solution metadata is still loading.' : 'No unique published solution is recorded for this homework.'))
      const minted = await classroomApi.createInstructorHandoff(courseId, mintedFor, solution?.file)
      if (requestGeneration.current === generation && selectionRef.current === mintedFor) setHandoff(minted)
    } catch (nextError) {
      setError((nextError as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return <section className="classroom-account-section">
    <h3>Another device</h3>
    <label>
      Homework to mark
      <select value={assignmentId} disabled={busy} onChange={event => { chooseAssignment(event.target.value); setHandoff(null) }}>
        <option value="">Choose homework…</option>
        {sentAssignments.map(assignment => <option key={assignment.id} value={assignment.id}>{assignment.title}</option>)}
      </select>
    </label>
    <button type="button" onClick={createHandoff} disabled={busy || !assignmentId}>
      {busy ? 'Creating…' : 'Get a sign-in link for another device'}
    </button>
    {handoff && <div className="classroomDeviceTransferResult">
      <a href={handoff.handoffUrl}>Open sign-in link</a>
      <button type="button" onClick={() => navigator.clipboard.writeText(handoff.handoffUrl)}>Copy link</button>
      <span>This link signs in once; expires {new Date(handoff.expiresAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</span>
    </div>}
    {error && <div className="classroomError">{error}</div>}
  </section>
}

/** "Another device" for whoever is signed in — nothing at all when signed out. */
export function ClassroomAnotherDevice({ identity }: { identity: ClassroomIdentity }) {
  if (identity.role === 'student') return <ClassroomStudentDeviceTransfer courseId={identity.courseId} />
  return <ClassroomInstructorDeviceHandoff courseId={identity.courseId} />
}
