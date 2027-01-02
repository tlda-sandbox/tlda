import { useState } from 'react'
import { classroomApi, type Assignment, type CourseStatus } from './api'

/** "Thu, Jan 21, 11:59 PM", with the year only when it is another one. */
const say = (time: number) => new Date(time).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  ...(new Date(time).getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) })
const day = (time: number) => new Date(time).toLocaleDateString([], { month: 'short', day: 'numeric' })
const zone = () => new Intl.DateTimeFormat([], { timeZoneName: 'longGeneric' }).formatToParts(new Date()).find(part => part.type === 'timeZoneName')?.value
/** The same moment as a date and time field holds it: on this computer's clock, with no zone. */
const field = (time: number) => new Date(time - new Date(time).getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`

/** A name its .qmd could carry, from its title: "Homework 7" is homework-7. */
const named = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

/** What moving a due date does, besides moving it. */
export function movingMeans(was: number, next: number, handedInAt: number[], now: number, hasSolution = true): string[] {
  const late = handedInAt.filter(time => time > next && time <= was).length, onTime = handedInAt.filter(time => time > was && time <= next).length
  return [
    !hasSolution ? ''
      : next <= now ? was <= now ? '' : 'That’s already past: solutions open to the whole class as soon as you save.'
      : was <= now ? `Solutions close again until ${say(next)}, but students have been able to see them since ${say(was)}.`
        : `Solutions open ${say(next)} instead of ${say(was)}.`,
    late ? `${people(late)} who handed in on time would be late.` : '',
    onTime ? `${people(onTime)} who ${onTime === 1 ? 'was' : 'were'} late would be on time.` : '',
  ].filter(Boolean)
}

/** Every homework of the term: when it is due, when its solutions open, and who has handed it in. */
export function ClassroomHomeworks({ courseId, status, onChange }: { courseId: string; status: CourseStatus; onChange: () => void }) {
  const [moving, setMoving] = useState<{ id: string; to: string } | null>(null)
  const [adding, setAdding] = useState({ title: '', id: '', due: '' })
  const [done, setDone] = useState<{ says: string; undo: () => Promise<unknown> } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const now = Date.now()
  const homeworks = status.assignments.filter((row): row is Assignment & { dueAt: string } => Boolean(row.dueAt)).map(row => ({ ...row, due: Date.parse(row.dueAt) })).sort((a, b) => a.due - b.due)
  const next = homeworks.find(row => row.due > now)
  const act = (work: () => Promise<unknown>, after: () => void) => {
    setBusy(true); setError('')
    void work().then(() => { after(); onChange() }).catch(failure => setError((failure as Error).message)).finally(() => setBusy(false))
  }
  const ready = adding.title.trim() && adding.id.trim() && adding.due
  const add = () => {
    const id = adding.id.trim(), title = adding.title.trim(), due = new Date(adding.due)
    act(() => classroomApi.addHomework(courseId, { id, title, dueAt: due.toISOString() }), () => {
      setAdding({ title: '', id: '', due: '' })
      setDone({ says: `Added ${title}, due ${say(due.getTime())}.`, undo: () => classroomApi.removeUnusedHomework(courseId, id) })
    })
  }
  return <>
    <h2>Homeworks</h2>
    <p>Times are {zone()}.</p>
    <table className="classroom-homeworks">
      <thead><tr><th>Homework</th><th>Due</th><th>Solutions</th><th>Handed in</th></tr></thead>
      <tbody>{homeworks.map(row => {
        const hasSolution = row.solutionsReady !== undefined ? row.solutionsReady : Boolean(row.solutionsDocKey && row.bookPageFile)
        const handedInAt = status.rows.flatMap(student => student.assignments.filter(cell => cell.assignmentId === row.id && cell.submittedAt).map(cell => Date.parse(cell.submittedAt!)))
        const to = moving?.id === row.id ? new Date(moving.to).getTime() : NaN
        const moved = !Number.isNaN(to) && field(to) !== field(row.due)
        return <tr key={row.id}>
          <th>{row.title}{row === next && <small> Next</small>}</th>
          <td>{moving?.id !== row.id
            ? <button type="button" disabled={busy} title="Change when it’s due" onClick={() => { setMoving({ id: row.id, to: field(row.due) }); setDone(null); setError('') }}>{say(row.due)}</button>
            : <form onSubmit={event => {
              event.preventDefault()
              act(() => classroomApi.setDueDate(courseId, row.id, new Date(to).toISOString()), () => {
                setMoving(null)
                setDone({ says: `${row.title} is due ${say(to)}.`, undo: () => classroomApi.setDueDate(courseId, row.id, row.dueAt) })
              })
            }}>
              <input type="datetime-local" autoFocus required aria-label={`When ${row.title} is due`} value={moving.to} onChange={event => setMoving({ id: row.id, to: event.target.value })} />{' '}
              <button type="submit" disabled={busy || !moved}>Save</button>{' '}
              <button type="button" disabled={busy} onClick={() => { setMoving(null); setError('') }}>Cancel</button>
              {moved && movingMeans(row.due, to, handedInAt, now, hasSolution).map(line => <p key={line}>{line}</p>)}
            </form>}</td>
          <td>{!hasSolution ? 'None yet' : row.due <= now ? `Open since ${day(row.due)}` : 'Open when it’s due'}</td>
          <td>{handedInAt.length} of {status.rows.length}</td>
        </tr>
      })}
        <tr>
          <th><input aria-label="New homework’s title" placeholder="Add a homework" value={adding.title} onChange={event => setAdding({ ...adding, title: event.target.value, ...(adding.id === named(adding.title) ? { id: named(event.target.value) } : {}) })} /></th>
          <td><input type="datetime-local" aria-label="When the new homework is due" value={adding.due} onChange={event => setAdding({ ...adding, due: event.target.value })} /></td>
          <td colSpan={2}><input aria-label="Its name in the .qmd" placeholder="Its name in the .qmd" title="What its .qmd says after tlda-classroom-assignment:. The file can come later, with this name in it."
            value={adding.id} onChange={event => setAdding({ ...adding, id: event.target.value })} />{' '}
            <button type="button" disabled={busy || !ready} onClick={add}>Add</button></td>
        </tr>
      </tbody>
    </table>
    <p className="classroom-homeworks-said" role="status">{error ? <span className="classroomError">{error}</span>
      : done && <>{done.says} <button type="button" disabled={busy} onClick={() => act(done.undo, () => setDone(null))}>Undo</button></>}</p>
  </>
}
