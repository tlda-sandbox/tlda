// @ts-expect-error node types are not in the app's tsconfig
import test from 'node:test'
// @ts-expect-error node types are not in the app's tsconfig
import assert from 'node:assert/strict'
import { isHeldBack, opensReplay, paperAt, positionOf, recordedWork, recordTimeAt, timeline, withText } from './historyClock.ts'

const at = (time: string) => `2026-01-02T03:${time}Z`
const ms = (time: string) => Date.parse(at(time))
const stretches = timeline([
  { from: at('00:00'), to: at('01:00'), speed: 10 },
  { from: at('05:00'), to: at('05:30') },
])

test('record time runs at each stretch\'s speed and jumps the gap between', () => {
  assert.equal(recordTimeAt(stretches, 3000), ms('00:30'))
  assert.equal(recordTimeAt(stretches, 6000), ms('05:00'))
  assert.equal(recordTimeAt(stretches, 7000), ms('05:01'))
  assert.equal(recordTimeAt(stretches, 1e9), ms('05:30'))
  assert.equal(positionOf(stretches, ms('00:30')), 3000)
  assert.equal(positionOf(stretches, ms('03:00')), 6000)
})

test('a row is held back until its time, and one written after the record never is', () => {
  const end = ms('05:30')
  assert.equal(isHeldBack(at('00:31'), ms('00:30'), end), true)
  assert.equal(isHeldBack(at('00:30'), ms('00:30'), end), false)
  assert.equal(isHeldBack('2027-01-01T00:00:00Z', ms('00:30'), end), false)
})

test('an agent works from a message until its last words about it', () => {
  const chat = (time: string, from: string, to: string) => ({ type: 'chat', from, recipients: [to], timestamp: at(time) })
  const did = (time: string, text = false) => ({ type: 'activity', _activity: true, _isText: text, from: 'a', timestamp: at(time) })
  const rows = [
    chat('00:10', 'p', 'a'), did('00:15', true), did('00:20'), chat('00:25', 'p', 'a'), chat('00:30', 'a', 'p'), did('00:32', true),
    chat('00:50', 'p', 'a'), did('00:55'),
  ]
  const since = (time: string) => recordedWork(rows, ms(time)).get('a')
  assert.equal(since('00:05'), undefined)
  assert.equal(since('00:12'), ms('00:10'))
  assert.equal(since('00:22'), ms('00:10'), 'still working when the next row is another message to it')
  assert.equal(since('00:27'), ms('00:25'), 'each message starts the count over')
  assert.equal(since('00:40'), undefined, 'idle after its closing words')
  assert.equal(since('00:52'), ms('00:50'))
  assert.equal(since('00:56'), undefined, 'nothing after its last row')
})

test('a corrected row changes only its text, and is one object each time', () => {
  const row = { _dbId: 7, text: 'as heard', from: 'p' }
  Object.defineProperty(row, 'id', { value: 'db:7', enumerable: false })
  const copy = withText(row, 'as said') as typeof row & { id: string }
  assert.deepEqual([copy.text, copy.from, copy._dbId, copy.id], ['as said', 'p', 7, 'db:7'])
  assert.equal(row.text, 'as heard')
  assert.equal(withText(row, 'as said'), copy)
})

test('the paper is the last one opened by the time, and the first before that', () => {
  const papers = [{ from: at('01:00'), project: 'a' }, { from: at('02:00'), project: 'b', version: '1111111' }, { from: at('03:00'), project: 'b', version: '2222222' }]
  assert.equal(paperAt(papers, ms('00:10'))?.project, 'a')
  assert.equal(paperAt(papers, ms('02:59'))?.version, '1111111')
  assert.equal(paperAt(papers, ms('03:00'))?.version, '2222222')
  assert.equal(paperAt([], ms('03:00')), null)
})

test('a tab that a link opened on another paper is not the replay', () => {
  const papers = [{ from: at('01:00'), project: 'a' }, { from: at('02:00'), project: 'b' }]
  assert.equal(opensReplay(papers, '?project=b'), true)
  assert.equal(opensReplay(papers, ''), true)
  assert.equal(opensReplay([], '?project=c'), true)
  assert.equal(opensReplay(papers, '?project=c&item=thm:x'), false)
})
