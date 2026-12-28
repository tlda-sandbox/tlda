import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

process.env.FLEET_ID = 'fleet:test-agent'
const CONFIG_DIR_FIXTURE = mkdtempSync(join(tmpdir(), 'agy-parked-doorbell-'))
process.env.TLDA_CONFIG_DIR = CONFIG_DIR_FIXTURE
process.env.TLDA_ENV = 'agy-parked-doorbell-test'
process.env.TLDA_PANE_INPUT_DIR = join(CONFIG_DIR_FIXTURE, 'pane-input')
// Every tmux this process and the module under test runs talks to a private
// server, never the one the fleet lives on.
process.env.TMUX_TMPDIR = mkdtempSync(join(tmpdir(), 'agy-parked-doorbell-tmux-'))
delete process.env.TMUX
writeFileSync(join(CONFIG_DIR_FIXTURE, 'daemon.yaml'), [
  'environments:',
  '  default: agy-parked-doorbell-test',
  '  values:',
  '    agy-parked-doorbell-test:',
  '      database: http://127.0.0.1:1',
  '      store: http://127.0.0.1:1',
  '      licenseKey: ""',
  '',
].join('\n'))

const { deliverChannelNotice } = await import('./fleet-tools.mjs')
const { createTerminalNoticeGate } = await import('./lib/terminal-notice-gate.mjs')

// agy 1.5.18 (Antigravity CLI), measured live 2026-11-28: an interrupt put
// the doorbell queued behind the turn back in the composer, unsubmitted.
// Every later doorbell was then held behind that composer, so the agent never
// read its mail. The pane below draws that captured frame, with the `●` line
// of the interrupted turn's transcript above it, records what Enter submits,
// and empties its composer on C-u as agy 1.5.20 does.
const MARKER = 'AGY-SUBMITTED:'
const DOORBELL = '📬 Check your inbox(). You have a message from appm-pm-sonnet: Task B1...'
const NEXT = '📬 Check your inbox(). You have a message from appm-pm-sonnet: Task C1...'
const PANE = draft => `
const RULE = '${'─'.repeat(64)}'
let lines = ${JSON.stringify(String(draft).split('\n'))}
let row = lines.length - 1
let col = lines[row].length
const submitted = []
const frame = () => {
  process.stdout.write('\\x1b[2J\\x1b[H')
  const out = ['● Bash(sleep 600)', '  ⎿  Interrupted · What should Antigravity CLI do instead?']
  for (const text of submitted) out.push('> ' + text, '${MARKER}' + text)
  out.push(RULE)
  if (lines.length === 1 && lines[0] === '') out.push('>')
  else lines.forEach((l, i) => out.push((i === 0 ? '> ' : '  ') + l))
  out.push(RULE, '                                    auto · Gemini 4 Neon · low')
  process.stdout.write(out.join('\\r\\n'))
}
process.stdin.setRawMode(true)
process.stdin.on('data', data => {
  const s = data.toString('utf8').replace(/\\x1b\\[20[01]~/g, '')
  for (let i = 0; i < s.length; i++) {
    if (s.slice(i, i + 3) === '\\x1b[B') {
      if (row < lines.length - 1) { row++; col = Math.min(col, lines[row].length) }
      i += 2
      continue
    }
    const ch = s[i]
    if (ch === '\\r' || ch === '\\n') {
      const joined = lines.join('\\n')
      if (joined) { submitted.push(joined); lines = ['']; row = 0; col = 0 }
    } else if (ch === '\\x05') {
      col = lines[row].length
    } else if (ch === '\\x15') {
      // agy 1.6.4: C-u clears only the current line before the cursor.
      lines[row] = lines[row].slice(col)
      col = 0
    } else if (ch === '\\x7f' || ch === '\\x08') {
      if (col > 0) { lines[row] = lines[row].slice(0, col - 1) + lines[row].slice(col); col-- }
      else if (row > 0) { col = lines[row - 1].length; lines[row - 1] += lines[row]; lines.splice(row, 1); row-- }
    } else {
      lines[row] = lines[row].slice(0, col) + ch + lines[row].slice(col)
      col++
    }
  }
  frame()
})
frame()
setTimeout(() => {}, 60000)
`

function tmuxAvailable() {
  try { execFileSync('tmux', ['-V'], { timeout: 5000, stdio: 'ignore' }); return true } catch { return false }
}
const skipWithoutTmux = tmuxAvailable() ? false : 'tmux not available'

const capture = name => execFileSync('tmux', ['capture-pane', '-p', '-t', name], { timeout: 5000, encoding: 'utf8' })
const killPane = name => { try { execFileSync('tmux', ['kill-session', '-t', name], { timeout: 5000 }) } catch { /* already gone */ } }

let panes = 0
function startPane(draft) {
  const name = `agy-parked-${process.pid}-${++panes}`
  const script = join(CONFIG_DIR_FIXTURE, `${name}.cjs`)
  writeFileSync(script, PANE(draft))
  execFileSync('tmux', ['new-session', '-d', '-x', '100', '-y', '30', '-s', name, process.execPath, script], { timeout: 5000 })
  // Wait until the pane has drawn its composer holding the draft. A delivery
  // made before the frame is drawn reads no composer and holds the notice,
  // which is not the behaviour under test.
  const firstLine = `> ${String(draft).split('\n')[0]}`.replace(/\s+/g, '')
  const lastLine = String(draft).split('\n').at(-1).replace(/\s+/g, '')
  let pane = ''
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; execFileSync('sleep', ['0.05'])) {
    pane = capture(name)
    const compactPane = pane.replace(/\s+/g, '')
    if (compactPane.includes(firstLine) && (!lastLine || compactPane.includes(lastLine))) return name
  }
  killPane(name)
  throw new Error(`the test pane ${name} did not draw its composer holding ${JSON.stringify(draft)} within 10 s; it showed:\n${pane}`)
}

async function withAgy(session, fn) {
  const previous = [process.env.FLEET_HARNESS, process.env.FLEET_TMUX_SESSION]
  process.env.FLEET_HARNESS = 'agy'
  process.env.FLEET_TMUX_SESSION = session
  try { return await fn() } finally {
    if (previous[0] === undefined) delete process.env.FLEET_HARNESS; else process.env.FLEET_HARNESS = previous[0]
    if (previous[1] === undefined) delete process.env.FLEET_TMUX_SESSION; else process.env.FLEET_TMUX_SESSION = previous[1]
  }
}

const gate = () => createTerminalNoticeGate()
// The gate's record that this pane was given DOORBELL.
const recordDoorbell = session => gate().noteNoticeSubmitted({ agentId: 'fleet:test-agent', session, harness: 'agy', text: DOORBELL, eventIds: [101] })
// inbox() ran during the interrupted turn and read everything.
const readInbox = session => gate().noteInboxRead({ agentId: 'fleet:test-agent', session, harness: 'agy', eventIds: [101], drainedAll: true })
// An ordinary mail offer from the broker, as the sidecar receives one.
const offer = eventId => ({ event_type: 'chat', eventIds: [eventId], fromBroker: true, unread: 1, publishedAtMs: Date.now() })
const submittedLines = pane => pane.split('\n').filter(line => line.startsWith(MARKER))

test('agy: the next doorbell submits an unread doorbell an interrupt left in the composer', { skip: skipWithoutTmux }, async () => {
  const session = startPane(DOORBELL)
  try {
    recordDoorbell(session)
    const result = await withAgy(session, () => deliverChannelNotice(NEXT, offer(102)))
    const pane = capture(session)
    assert.deepEqual(submittedLines(pane), [`${MARKER}${DOORBELL}`], pane)
    assert.doesNotMatch(pane, /Task C1/, 'the newer doorbell is offered again later, not typed behind the old one')
    assert.equal(result, 'hold')
  } finally {
    killPane(session)
  }
})

test('agy: an already-read doorbell an interrupt left in the composer is cleared and the next doorbell is delivered', { skip: skipWithoutTmux }, async () => {
  const session = startPane(DOORBELL)
  try {
    recordDoorbell(session)
    readInbox(session)
    const result = await withAgy(session, () => deliverChannelNotice(NEXT, offer(102)))
    const pane = capture(session)
    assert.deepEqual(submittedLines(pane), [`${MARKER}${NEXT}`], `only the new doorbell ran a turn\n${pane}`)
    assert.equal(result, true)
  } finally {
    killPane(session)
  }
})

test('agy: a person\'s draft in the composer is never submitted or cleared by a doorbell', { skip: skipWithoutTmux }, async () => {
  for (const draft of ['please stop and wait for me', `${DOORBELL} and also check the build`]) {
    for (const read of [false, true]) {
      const session = startPane(draft)
      try {
        recordDoorbell(session)
        if (read) readInbox(session)
        await withAgy(session, () => deliverChannelNotice(NEXT, offer(103)))
        const pane = capture(session)
        assert.deepEqual(submittedLines(pane), [], `${draft}: nothing was submitted\n${pane}`)
        assert.ok(pane.replace(/\s+/g, '').includes(`>${draft}`.replace(/\s+/g, '')), `${draft}: the draft is still in the composer\n${pane}`)
      } finally {
        killPane(session)
      }
    }
  }
})

test('agy: a doorbell in the composer that this gate never typed into the pane is left alone', { skip: skipWithoutTmux }, async () => {
  const session = startPane(DOORBELL)
  try {
    gate().noteNoticeSubmitted({ agentId: 'fleet:test-agent', session: 'another-pane', harness: 'agy', text: DOORBELL, eventIds: [101] })
    const result = await withAgy(session, () => deliverChannelNotice(NEXT, offer(104)))
    const pane = capture(session)
    assert.deepEqual(submittedLines(pane), [], pane)
    assert.ok(pane.replace(/\s+/g, '').includes(`>${DOORBELL}`.replace(/\s+/g, '')), pane)
    assert.equal(result, 'hold')
  } finally {
    killPane(session)
  }
})

test('agy: stacked multi-line doorbells left by an interrupt are cleared across every line and the next doorbell delivers cleanly', { skip: skipWithoutTmux }, async () => {
  const B2 = '📬 Check your inbox(). You have a message from appm-pm-sonnet: Task B2...'
  const B3 = '📬 Check your inbox(). You have a message from appm-pm-sonnet: Task B3...'
  for (const allRead of [true, false]) {
    const session = startPane([DOORBELL, B2, B3].join('\n'))
    try {
      const g = gate()
      g.noteNoticeSubmitted({ agentId: 'fleet:test-agent', session, harness: 'agy', text: DOORBELL, eventIds: [201] })
      g.noteInboxRead({ agentId: 'fleet:test-agent', session, harness: 'agy', eventIds: [201], drainedAll: true })
      g.noteNoticeSubmitted({ agentId: 'fleet:test-agent', session, harness: 'agy', text: B2, eventIds: [202] })
      g.noteNoticeSubmitted({ agentId: 'fleet:test-agent', session, harness: 'agy', text: B3, eventIds: [203] })
      if (allRead) g.noteInboxRead({ agentId: 'fleet:test-agent', session, harness: 'agy', eventIds: [202, 203], drainedAll: true })
      const result = await withAgy(session, () => deliverChannelNotice(NEXT, offer(204)))
      const pane = capture(session)
      assert.deepEqual(submittedLines(pane), [`${MARKER}${NEXT}`], `allRead=${allRead}: stacked pile cleared and fresh notice delivered\n${pane}`)
      assert.equal(result, true)
    } finally {
      killPane(session)
    }
  }
})

test('agy: stacked doorbells with human text added are never cleared or submitted', { skip: skipWithoutTmux }, async () => {
  const B2 = '📬 Check your inbox(). You have a message from appm-pm-sonnet: Task B2...'
  const session = startPane([DOORBELL, `${B2} wait`].join('\n'))
  try {
    const g = gate()
    g.noteNoticeSubmitted({ agentId: 'fleet:test-agent', session, harness: 'agy', text: DOORBELL, eventIds: [301] })
    g.noteNoticeSubmitted({ agentId: 'fleet:test-agent', session, harness: 'agy', text: B2, eventIds: [302] })
    const result = await withAgy(session, () => deliverChannelNotice(NEXT, offer(303)))
    const pane = capture(session)
    assert.deepEqual(submittedLines(pane), [], pane)
    assert.equal(result, 'hold')
  } finally {
    killPane(session)
  }
})

// The private server exists only if a pane was started; anything else is a real failure.
test.after(() => {
  try { execFileSync('tmux', ['kill-server'], { timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] }) } catch (error) {
    if (!/no server running|error connecting/.test(String(error.stderr || error.message))) throw error
  }
})
