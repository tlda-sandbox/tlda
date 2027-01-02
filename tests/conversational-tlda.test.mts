import test from 'node:test'
import assert from 'node:assert/strict'
import { fleetChatTargetForMode, retargetChatMode } from '../src/shapes/fleet-agent-filter-choices.ts'
import {
  applyDeferredDictationEdit,
  BROWSE_SIDEBAR_MIN_WIDTH,
  buildNewChatAgentName,
  formatReadableAgentTitle,
  getRoomyFocus,
  roomyConversation,
  workLineAt,
  setRoomyFocus,
  isHostedNonDaemonSeat,
  dictationBetween,
  resolveDefaultIndexLayout,
  shouldSuppressTransientMintImpossibleFilter,
} from '../src/fleet/conversationalMode.ts'

function memoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, String(v)) },
    removeItem: (k: string) => { data.delete(k) },
  }
}

test('Roomy keeps the scope on a change of recipient', () => {
  for (const mode of ['dm-chat', 'dm-quiet', 'dm', 'agent'] as const) {
    const chat = fleetChatTargetForMode('reader', 'first', mode)
    assert.equal(retargetChatMode(chat, mode === 'agent' ? 'dm' : 'agent'), mode)
  }
  assert.equal(retargetChatMode({ filter: [] }, 'dm-chat'), 'dm-chat')
})

test('earlier chats keep their Roomy choice or stay folded, and only new chats use the captured default', () => {
  const storage = memoryStorage()
  const conversation = JSON.stringify(['canvas', 'garden'])
  const old = { panel: 'left', conversation }
  assert.equal(getRoomyFocus(old, storage), 'discussion-thinking')
  assert.equal(getRoomyFocus({ ...old, initial: 'everything' }, storage), 'everything')
  setRoomyFocus(conversation, 'everything', storage)
  assert.equal(getRoomyFocus(old, storage), 'everything')
  setRoomyFocus('left', 'discussion', storage)
  assert.equal(getRoomyFocus(old, storage), 'discussion')
  assert.equal(getRoomyFocus({ panel: 'left', conversation: 'other' }, storage), 'discussion')
  assert.equal(getRoomyFocus({ panel: 'right', conversation }, storage), 'everything')
  setRoomyFocus('left', null, storage)
  assert.equal(getRoomyFocus({ panel: 'left', conversation: 'new', initial: 'everything' }, storage), 'everything')
})

test('reading and updating the work filter preserves existing focus choices alone', () => {
  const storage = memoryStorage()
  const key = 'tlda:conversational-presentation:v1'
  storage.setItem(key, JSON.stringify({ byAgent: { gardener: 'working' }, roomyFocus: { left: 'discussion' } }))
  assert.equal(getRoomyFocus({ panel: 'left', conversation: 'garden' }, storage), 'discussion')
  setRoomyFocus('right', 'everything', storage)
  assert.deepEqual(JSON.parse(storage.getItem(key)!), { roomyFocus: { left: 'discussion', right: 'everything' } })
})

test('a fresh front page reads the saved choice for this person only', () => {
  const storage = memoryStorage()
  const conversation = JSON.stringify(['index', 'garden'])
  setRoomyFocus(conversation, 'discussion', storage)
  assert.equal(getRoomyFocus({ conversation, initial: 'everything' }, storage), 'discussion')
  assert.equal(getRoomyFocus({ conversation: JSON.stringify(['index', 'bees']), initial: 'everything' }, storage), 'everything')
})

const reader = 'reader'
const tool = { from: 'gardener', _activity: true, _toolName: 'Bash', timestamp: '2026-12-09T20:00:00Z' }
const thought = { ...tool, _toolName: '_reasoning' }
const words = { from: 'gardener', type: 'activity', _activity: true, _isText: true, _text: 'The soil is dry.', _dbId: 4, timestamp: '2026-12-09T20:03:00Z' }
const answer = { ...words, _activity: false, text: words._text }
const reply = { from: 'gardener', type: 'chat', recipients: [reader], timestamp: words.timestamp }
const prompt = { from: reader, type: 'chat', recipients: ['gardener'] }

test('a reply keeps work on its own side, through a burst, idle, a second message and a reload', () => {
  const first = { ...reply, _dbId: 10 }
  const later = { ...tool, _dbId: 11, timestamp: first.timestamp }
  const second = { ...reply, _dbId: 13 }
  const busy = new Map([['gardener', Date.parse(first.timestamp)]])
  for (const early of [[], [tool]]) {
    const prefix = [prompt, ...early, first]
    const start = roomyConversation(prefix, 'discussion-thinking', { reader, working: busy })
    const project = (tail: any[], running = false) => roomyConversation([...prefix, ...tail], 'discussion-thinking', {
      reader, working: running ? busy : undefined, repliesWithoutWork: start.repliesWithoutWork,
    })
    assert.deepEqual(project([later], true).lines, [...start.lines, { ...later, _roomyWork: 'Working' }])
    const burst = [later, { ...later, _dbId: 12 }]
    const live = project(burst, true)
    assert.ok(live.live.has('gardener') && !live.thinking.has('gardener'))
    const folded = [...start.lines, ...burst.map(item => ({ ...item, _roomyWork: 'Worked' }))]
    assert.deepEqual(project(burst).lines, folded)
    assert.deepEqual(project([...burst, second]).lines, [...folded, second])
    assert.deepEqual(roomyConversation([...prefix, ...burst, second], 'discussion-thinking', { reader }).lines, [...folded, second])
    assert.deepEqual(project([thought]).lines, start.lines)
    assert.deepEqual(project([words]).lines, [...start.lines, { ...words, _roomyWork: 'Worked' }])
  }
})

test('a delayed event joins a fold above a seen reply only if that fold already existed', () => {
  const sent = { ...reply, _dbId: 10 }
  const late = { ...tool, _dbId: 9, timestamp: sent.timestamp }
  for (const early of [[], [tool]]) {
    const events = [prompt, ...early, sent]
    const { repliesWithoutWork } = roomyConversation(events, 'discussion-thinking', { reader })
    const merged = roomyConversation([prompt, ...early, late, sent], 'discussion-thinking', { reader, repliesWithoutWork })
    assert.equal(merged.lines.indexOf(sent), events.indexOf(sent) + (early.length ? 1 : 0))
    assert.equal(merged.lines.findIndex(m => m._dbId === 9), 2)
    assert.equal(merged.lines.at(2)._roomyWork, early.length ? 'Worked for 3 minutes' : 'Worked')
    const second = { ...sent, _dbId: 11 }
    const both = [prompt, ...early, late, sent, second]
    const more = roomyConversation(both, 'discussion-thinking', { reader, repliesWithoutWork: merged.repliesWithoutWork })
    assert.deepEqual(more.lines, [...merged.lines, second])
    assert.deepEqual(roomyConversation(both, 'discussion-thinking', { reader, repliesWithoutWork: more.repliesWithoutWork }).lines, more.lines)
  }
})

test('a reply collects only its own work, with questions, edits and requests still in the conversation', () => {
  const request = { ...tool, _toolName: 'request_user_input' }
  const error = { ...tool, _toolStatus: 'error', _toolResult: { error: 'missing' } }
  const question = { ...words, from: 'helper', _text: 'Which bed?' }
  const edit = { from: 'helper', type: 'chat', metadata: { compare: {} } }
  const events = [tool, thought, error, question, request, edit, reply]
  const talk = [{ ...question, _activity: false, text: question._text }, request, edit]
  assert.deepEqual(roomyConversation(events, 'discussion', { reader }).lines, [...talk, reply])
  assert.deepEqual(roomyConversation(events, 'discussion-thinking', { reader }).lines, [...talk,
    ...[tool, thought, error].map(item => ({ ...item, _roomyWork: 'Worked for 3 minutes' })), reply])
  const brief = { ...reply, timestamp: '2026-12-09T20:00:59Z' }
  assert.equal(roomyConversation([tool, brief], 'discussion-thinking', { reader }).lines[0]._roomyWork, 'Worked')
  assert.equal(roomyConversation(events, 'everything').lines, events)
})

test('only a chat to this reader in this turn replaces terminal answers, including after reload', () => {
  for (const recipients of [[reader], ['helper', reader], ['helper'], []]) {
    const chat = { ...reply, recipients }
    const events = [prompt, tool, chat, words, { ...prompt }, { ...words, _dbId: 6 }]
    const nextAnswer = { ...answer, _dbId: 6 }
    const expected = recipients.includes(reader) ? [prompt, chat, prompt, nextAnswer] : [prompt, chat, answer, prompt, nextAnswer]
    assert.deepEqual(roomyConversation(events, 'discussion', { reader }).lines, expected)
    const folded = roomyConversation(events, 'discussion-thinking', { reader }).lines
    assert.deepEqual(folded.filter(row => !row._activity), expected)
    assert.equal(folded.filter(row => row._roomyWork).length, recipients.includes(reader) ? 2 : 1)
  }
  assert.deepEqual(roomyConversation([reply, words], 'discussion').lines, [reply, answer])
})

test('only final words become talk, including a turn without tools, leaving marked notifications out', () => {
  const other = { ...prompt, recipients: ['helper'] }
  const note = { ...words, _dbId: 2, _text: 'I wonder why?' }
  const events = [note, other, thought, tool, words, { ...words, _text: '📬 Check your inbox' }]
  assert.deepEqual(roomyConversation(events, 'discussion', { reader }).lines, [other, answer])
  assert.deepEqual(roomyConversation([words], 'discussion-thinking', { reader }).lines, [answer])
  assert.deepEqual(roomyConversation([words, tool], 'discussion', { reader }).lines, [])
})

test('work opens live, ends on idle or stop, and after quiet an answer stays visible through later work', () => {
  const time = Date.parse(words.timestamp)
  const live = { reader, now: time + 100, working: new Map([['gardener', time - 100]]) }
  const waiting = roomyConversation([words], 'discussion-thinking', live)
  assert.equal(waiting.lines[0]._roomyWork, 'Working')
  assert.ok(waiting.live.has('gardener'))
  assert.equal(waiting.revisitAt, time + 4000)
  assert.deepEqual(roomyConversation([words], 'discussion', live).lines, [])
  assert.deepEqual(roomyConversation([words], 'discussion', { ...live, ended: new Set(['gardener']) }).lines, [answer])
  assert.deepEqual(roomyConversation([words], 'discussion', { ...live, now: waiting.revisitAt }).lines, [answer])
  assert.deepEqual(roomyConversation([words, tool, reply], 'discussion', { reader, shown: new Set([4]) }).lines, [answer, reply])
  const incoming = { ...words, _liveActivityReceivedAt: time }
  assert.equal(roomyConversation([incoming], 'discussion', { now: time + 100 }).revisitAt, time + 4000)
  assert.equal(roomyConversation([incoming], 'discussion', { now: time + 4000 }).lines[0].text, words._text)
})

test('the work line holds through bursts, incomplete sentences and repeats, then clears on idle', () => {
  const reading = (n: number) => ({ ...tool, _toolName: 'Read', _toolInput: { file_path: `notes/section-${n}.tex` } })
  const first = workLineAt('a', reading(0), undefined, 0)
  assert.equal(first.line.label, 'Reading section-0.tex')
  const quick = workLineAt('a', reading(1), first.line, 300)
  assert.equal(quick.line, first.line)
  assert.equal(quick.revisitAt, 2000)
  let { line } = workLineAt('a', reading(2), quick.line, 2000)
  assert.equal(line.label, 'Reading section-2.tex')
  assert.equal(workLineAt('a', reading(0), line, 4100).line, line)
  const unfinished = { ...words, _text: 'Just a fragment' }
  assert.equal(workLineAt('a', unfinished, line, 4300).line, line)
  assert.equal(workLineAt('b', unfinished, line, 4300).line.label, 'Writing')
  const sentence = workLineAt('a', { ...words, _text: 'It is ready; there are two versions.' }, line, 5000)
  assert.equal(sentence.line.label, 'It is ready')
  assert.equal(workLineAt('a', reading(5), sentence.line, 7600).revisitAt, 10000)
  for (let n = 3; n <= 11; n++) line = workLineAt('a', reading(n), line, n * 2100).line
  assert.equal(line.recent.length, 10)
  assert.equal(workLineAt('a', reading(0), line, 26000).line.label, first.line.label)
  const live = roomyConversation([reading(0)], 'discussion-thinking', { working: new Map([['gardener', Date.parse(tool.timestamp)]]) })
  assert.equal(live.live.get('gardener')?.label, first.line.label)
  const idle = roomyConversation([reading(0)], 'discussion-thinking', { previousLines: live.live })
  assert.equal(idle.live.size, 0)
  assert.equal(idle.lines[0]._roomyWork, 'Worked')
})

test('a new busy time within a turn does not add a second disclosure that disappears on idle', () => {
  const second = { ...tool, timestamp: words.timestamp }
  const working = new Map([['gardener', Date.parse(second.timestamp)]])
  const project = (events: any[], busy = true) => roomyConversation(events, 'discussion-thinking', { reader, working: busy ? working : undefined })
  assert.deepEqual([...project([prompt]).thinking], ['gardener'])
  const burst = project([prompt, tool, second])
  assert.equal(burst.thinking.size, 0)
  assert.deepEqual(burst.lines.map(m => m._roomyWork), [undefined, 'Working', 'Working'])
  const idle = project([prompt, tool, second], false)
  assert.deepEqual(idle.lines.map(m => m._roomyWork), [undefined, 'Worked for 3 minutes', 'Worked for 3 minutes'])
  const direct = project([prompt, thought, reply])
  assert.equal(direct.thinking.size, 0)
  assert.deepEqual(direct.lines, [prompt, reply])
})

test('the next sentence appears after five seconds only if the same turn is still live', () => {
  const now = Date.parse(words.timestamp)
  const working = new Map([['gardener', now]])
  const first = roomyConversation([words], 'discussion-thinking', { now, working })
  const events = [words, { ...thought, timestamp: words.timestamp, _toolArg: 'Checking the other bed.' }]
  const queued = roomyConversation(events, 'discussion-thinking', { now: now + 300, working, previousLines: first.live })
  assert.equal(queued.live.get('gardener')?.label, words._text)
  assert.equal(queued.revisitAt, now + 5000)
  const due = { now: queued.revisitAt, previousLines: queued.live }
  const ongoing = roomyConversation(events, 'discussion-thinking', { ...due, working })
  assert.equal(ongoing.live.get('gardener')?.label, 'Checking the other bed.')
  const ended = roomyConversation(events, 'discussion-thinking', { ...due, now: now + 1000, ended: new Set(['gardener']) })
  assert.equal(ended.live.size, 0)
  assert.equal(ended.revisitAt, Infinity)
  assert.equal(roomyConversation(events, 'discussion-thinking', due).lines[0]._roomyWork, 'Worked')
  assert.equal(roomyConversation([{ ...reply, from: 'helper' }], 'discussion-thinking', due).live.size, 0)
})

test('isHostedNonDaemonSeat and buildNewChatAgentName', () => {
  assert.equal(isHostedNonDaemonSeat({ id: 'fleet:chatgpt-708e9334', friendly_name: 'dot' }), true)
  assert.equal(isHostedNonDaemonSeat({ id: 'fleet:5ad7fe4b', friendly_name: 'chat-1', runtime_status: { kind: 'idle' } }), false)

  assert.equal(buildNewChatAgentName(['dot', 'chat-1', 'chat-2']), 'chat-3')
})

test('deferred dictation hides partial words in memory and goes in at the cursor, spaced from what is there', () => {
  let buf = ''
  buf = applyDeferredDictationEdit(buf, 0, 0, 'We should check')
  buf = applyDeferredDictationEdit(buf, 0, 15, 'We should check the overlap bound')
  buf = applyDeferredDictationEdit(buf, buf.length, buf.length, ' when $h$ shrinks.')
  assert.equal(buf, 'We should check the overlap bound when $h$ shrinks.')
  assert.equal(dictationBetween('Note:', buf, ''), ' We should check the overlap bound when $h$ shrinks.')
  assert.equal(dictationBetween('', ' the bound ', 'holds'), 'the bound ')
  assert.equal(dictationBetween('Check ', 'the bound', '.'), 'the bound')
  assert.equal(dictationBetween('Existing draft', '', ''), '')
})

test('resolveDefaultIndexLayout defaults phone/narrow split to Single and 11-inch iPad+ to Browse (#12620165)', () => {
  assert.equal(BROWSE_SIDEBAR_MIN_WIDTH, 768)
  // iPhone & narrow iPad Split View collapse to Single
  assert.equal(resolveDefaultIndexLayout(390), 'single')
  assert.equal(resolveDefaultIndexLayout(460), 'single')
  assert.equal(resolveDefaultIndexLayout(767), 'single')
  // 11-inch iPad portrait (834px), landscape (1194px), and desktop default to Browse
  assert.equal(resolveDefaultIndexLayout(768), 'browse')
  assert.equal(resolveDefaultIndexLayout(834), 'browse')
  assert.equal(resolveDefaultIndexLayout(1194), 'browse')
  assert.equal(resolveDefaultIndexLayout(1440), 'browse')

  assert.equal(formatReadableAgentTitle('gardener', 'fleet:0c4ec4e1'), 'gardener')
  assert.equal(formatReadableAgentTitle('', 'fleet:0c4ec4e1'), '0c4ec4e1')
})

test('shouldSuppressTransientMintImpossibleFilter hides only transient fresh-mint lag while preserving real errors', () => {
  const pendingMint = { id: 'fleet:new12345', name: 'chat-1', mintedAt: 1000 }
  assert.equal(shouldSuppressTransientMintImpossibleFilter({
    pendingMint,
    activeTargetTokens: ['chat-1'],
    knownAgents: [{ id: 'fleet:0c4ec4e1', friendly_name: 'gardener' }],
    now: 3000,
  }), true)
  assert.equal(shouldSuppressTransientMintImpossibleFilter({
    pendingMint,
    activeTargetTokens: ['nonexistent-agent'],
    knownAgents: [{ id: 'fleet:0c4ec4e1', friendly_name: 'gardener' }],
    now: 3000,
  }), false)
  assert.equal(shouldSuppressTransientMintImpossibleFilter({
    pendingMint,
    activeTargetTokens: ['chat-1'],
    knownAgents: [{ id: 'fleet:new12345', friendly_name: 'chat-1' }],
    now: 3000,
  }), false)
  assert.equal(shouldSuppressTransientMintImpossibleFilter({
    pendingMint,
    activeTargetTokens: ['chat-1'],
    knownAgents: [],
    now: 20_000,
  }), false)
})
