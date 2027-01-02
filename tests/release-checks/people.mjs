// The made-up people and agents in the checks' conversation. Chats go in over
// the fleet connection agents use, and tool calls over the connection a
// machine's daemon uses, so both take the app's normal path to the page.
//
// Every paragraph starts with its own word, q00001, q00002 and so on in the
// order sent, so a check can follow one passage however often it is redrawn.
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { deflateSync, crc32 } from 'node:zlib'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const READER = { id: 'fleet:reader', name: 'reader' }
export const HELPER = { id: 'fleet:0c4ec4e1', name: 'gardener' }
export const OTHER_HELPER = { id: 'fleet:0c4ec4e2', name: 'beekeeper' }
const MACHINE = 'checks'
const ENVIRONMENT = 'local'

const SENTENCES = [
  'The north bed dried out faster than the south one, so I moved the soaker hose and checked it again after lunch.',
  'Two of the tomato labels were swapped.',
  'I compared the seed list with last year’s order and found four varieties we never planted.',
  'The compost is warm in the middle and cool at the edges, which means it needs turning before the weekend.',
  'Nothing has come up in the third row yet, though the packet says ten to fourteen days and this is only day nine.',
  'The gate latch sticks.',
  'If the frost holds off we can put the squash out on Thursday; otherwise the cold frame has room for about half of them.',
  'I left the measurements in the notebook so you can check them against yours.',
]

/** Opens a fleet connection to the copy, as an agent's tools or a browser do. */
function openLine({ origin, appDir }) {
  const WebSocket = createRequire(join(appDir, 'package.json'))('ws')
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/ws/fleet`)
    const waiting = new Map()
    socket.once('error', reject)
    socket.on('message', raw => {
      const frame = JSON.parse(String(raw))
      const pending = frame.id && waiting.get(frame.id)
      if (!pending) return
      waiting.delete(frame.id)
      if (frame.error) pending.reject(new Error(typeof frame.error === 'string' ? frame.error : JSON.stringify(frame.error)))
      else pending.resolve(frame.result)
    })
    socket.once('open', () => resolve({
      close: () => socket.close(),
      ask: (type, body) => new Promise((resolveAsk, rejectAsk) => {
        const id = randomUUID()
        const timer = setTimeout(() => { waiting.delete(id); rejectAsk(new Error(`no answer to "${type}" within 20 s`)) }, 20_000)
        waiting.set(id, {
          resolve: value => { clearTimeout(timer); resolveAsk(value) },
          reject: error => { clearTimeout(timer); rejectAsk(error) },
        })
        socket.send(JSON.stringify({ ...body, type, id }))
      }),
    }))
  })
}

async function openReaderLine(where, person = READER) {
  const line = await openLine(where)
  await line.ask('register', { agent_id: person.id, name: person.name, human: true })
  return line
}

/** Makes the reader known to the copy, as signing in the first time does. */
export async function registerReader(where, person = READER) { (await openReaderLine(where, person)).close() }

export async function openPeople({ origin, appDir, dir }) {
  const load = path => import(pathToFileURL(join(appDir, path)).href)
  const { openBrokerDaemon } = await load('server/lib/test-support/broker-daemon.mjs')
  const { sendActivityEvents } = await load('agent-runtime/activity-send.mjs')

  let passages = 0
  let sentence = 0
  const passage = (sentences = 2, prefix = 'q') => {
    const mark = `${prefix}${String(++passages).padStart(5, '0')}`
    const text = Array.from({ length: sentences }, () => SENTENCES[sentence++ % SENTENCES.length]).join(' ')
    return { mark, text: `${mark} ${text}` }
  }
  const passagesOf = (count, sentences = 2, prefix = 'q') => {
    const list = Array.from({ length: count }, () => passage(sentences, prefix))
    return { marks: list.map(item => item.mark), text: list.map(item => item.text).join('\n\n') }
  }

  const readerLine = await openReaderLine({ origin, appDir })
  const screens = new Map()
  const daemon = await openBrokerDaemon({
    brokerHttpUrl: origin, dir, machineId: MACHINE, envName: ENVIRONMENT,
    reply: message => {
      if (screens.has(message.agent_id)) {
        if (message.op === 'start-terminal-watch') return { cols: 80, rows: 24 }
        if (message.op === 'capture-pane') return { pane: screens.get(message.agent_id) }
      }
      return { ok: true }
    },
  })
  const helperLine = await openLine({ origin, appDir })
  const seatAgent = async (line, agent) => {
    const seat = { agent_id: agent.id, machine_id: MACHINE, env_name: ENVIRONMENT, kind: 'claude' }
    await line.ask('reserve-shell', { ...seat, name: agent.name, metadata: agent.metadata })
    await line.ask('login', seat)
  }
  await seatAgent(helperLine, HELPER)
  const otherLine = await openLine({ origin, appDir })
  await seatAgent(otherLine, OTHER_HELPER)

  const chatFrom = async (line, from, to, message, extra = {}) => {
    const result = await line.ask('chat', { from, to, message, ...extra })
    const id = result?.event_ids?.[0]
    if (!id) throw new Error(`The copy of tlda did not store a chat message: ${JSON.stringify(result).slice(0, 300)}`)
    return id
  }
  let calls = 0
  const activity = (event, agent = HELPER) => {
    const sent = sendActivityEvents(agent.id, [{ ts: new Date().toISOString(), ...event }], message => { daemon.socket.send(message); return true })
    if (!sent) throw new Error('The daemon connection did not take an activity event')
  }

  const extraLines = []
  let extras = 0
  return {
    passage, passagesOf, picture,
    /** One more agent. By default it talks to the gardener, outside the reader's inbox. */
    addAgent: async (name, id = `fleet:0c4ed${String(++extras).padStart(3, '0')}`, metadata) => {
      const agent = { id, name, metadata }
      const line = await openLine({ origin, appDir })
      extraLines.push(line)
      await seatAgent(line, agent)
      return {
        ...agent,
        says: (to = HELPER.name) => chatFrom(line, agent.id, to, passage(1).text),
        alive: alive => daemon.socket.send(JSON.stringify({ type: 'process-liveness', agent_id: agent.id, alive })),
      }
    },
    /** One more human on their own fleet line, for a check whose mail is
     *  addressed to a named person (the server owner's terminal notices). */
    addPerson: async (person = READER) => {
      const line = await openReaderLine({ origin, appDir }, person)
      extraLines.push(line)
      return {
        ...person,
        says: (message, to = HELPER.name, extra) => chatFrom(line, person.id, to, message, extra),
      }
    },
    /** A subagent of `parent`, made known the way a machine does when one of its agents starts one. `works` counts as being active. */
    addSubagent: async (parent, name) => {
      const { observeNativeSubagent } = await load('daemon/jsonl-ingestor.mjs')
      const ask = message => new Promise((resolve, reject) => {
        const id = `subagent-${++extras}`
        const timer = setTimeout(() => { daemon.socket.off('message', hear); reject(new Error(`the copy didn't answer about the subagent ${name}`)) }, 15_000)
        const hear = raw => {
          const answer = JSON.parse(String(raw))
          if (answer.id !== id) return
          clearTimeout(timer); daemon.socket.off('message', hear)
          if (answer.error) reject(new Error(String(answer.error))); else resolve(answer.result ?? answer)
        }
        daemon.socket.on('message', hear)
        daemon.socket.send({ ...message, id })
      })
      const id = await observeNativeSubagent(ask, `${MACHINE}:${ENVIRONMENT}`, parent.id, { harnessKind: 'claude', harnessChildId: `child-${extras}-${name}`, childName: name })
      return { id, name: `${parent.name}:${name}`, works: () => activity({ tool: '_text', arg: passage(1).text }, { id }) }
    },
    helperSays: (message, extra) => chatFrom(helperLine, HELPER.id, READER.name, message, extra),
    helperSaysTo: (to, message, extra) => chatFrom(helperLine, HELPER.id, to, message, extra),
    // Send the app's own completion notice to the reader of this copy.
    wakeNotice: async () => {
      const { deliverWakeCompletion } = await load('server/lib/wake-completion.mjs')
      const app = await openLine({ origin, appDir })
      try {
        return await deliverWakeCompletion({
          kind: 'spawn', id: randomUUID(), status: 'completed', ownerId: READER.id,
          result: { agentId: HELPER.id, label: HELPER.name, alreadyAlive: true },
        }, {
          operationId: randomUUID(),
          chat: (from, to, text, metadata) => chatFrom(app, from, to, text, { metadata }),
        })
      } finally { app.close() }
    },
    readerSays: message => chatFrom(readerLine, READER.id, HELPER.name, message),
    /** The other agent sends a chat, writes in its terminal and runs a tool. */
    otherWorks: async ({ said, wrote, ran }) => {
      const id = await chatFrom(otherLine, OTHER_HELPER.id, READER.name, said)
      const correlationId = `call-${++calls}`
      activity({ tool: 'Bash', arg: ran, input: { command: ran }, status: 'started', correlationId }, OTHER_HELPER)
      activity({ tool: 'Bash', arg: ran, input: { command: ran }, status: 'completed', correlationId, result: { line: 'done' } }, OTHER_HELPER)
      activity({ tool: '_text', arg: wrote }, OTHER_HELPER)
      return id
    },
    /** What the server has stored of the reader's chats to an agent, oldest first. */
    storedFromReader: async words => {
      const found = await helperLine.ask('fleet-search', { query: words, me: READER.id, limit: 50, eventType: 'chat' })
      return (found?.results || []).filter(row => (row.from || row.from_id) === READER.id && String(row.text || row.content || row.snippet || '').includes(words))
    },
    amend: async (id, message) => {
      const result = await helperLine.ask('amend', { from: HELPER.id, event_id: id, message })
      if (!result?.ok) throw new Error(`The copy of tlda did not store the amendment: ${JSON.stringify(result).slice(0, 300)}`)
    },
    /** The helper gives another agent or the reader a task. Returns its id. */
    delegate: async (description, message, agent = OTHER_HELPER.id) => {
      const result = await helperLine.ask('delegate', { from: HELPER.id, agent, description, message })
      const id = result?.task_id || result?.task?.id || /fleet:[0-9a-f]{4}-[0-9a-z]{6,}/.exec(JSON.stringify(result))?.[0]
      if (!id) throw new Error(`The copy of tlda did not store a task: ${JSON.stringify(result).slice(0, 300)}`)
      return id
    },
    appendTask: (task_id, message) => helperLine.ask('task-append', { from: HELPER.id, task_id, message }),
    taskOwner: async task_id => (await helperLine.ask('task-by-id', { task_id })).task?.agent,
    /** What the agent writes in its own terminal, between tool calls. */
    helperWrites: text => activity({ tool: '_text', arg: text }),
    helperStatus: activity => daemon.socket.send(JSON.stringify({
      type: 'agent-status', agent_id: HELPER.id, activity, ts: new Date().toISOString(),
    })),
    /** The daemon surfaces a question the agent is blocked on, the frame a
     *  real pane scrape sends when a permission prompt will not move. */
    helperWaitsForYes: (reason = 'permission prompt: Write(lasso-size.md)', snippet = 'Write(lasso-size.md)', agent = HELPER) => {
      screens.set(agent.id, snippet)
      daemon.socket.send(JSON.stringify({
        type: 'terminal_attention', agent_id: agent.id, text: reason, reason, snippet, ts: new Date().toISOString(),
      }))
    },
    helperAtComposer: () => daemon.socket.send(JSON.stringify({
      type: 'agent-startup-problem', agent_id: HELPER.id, resolved: true, ts: new Date().toISOString(),
    })),
    helperAlive: alive => daemon.socket.send(JSON.stringify({ type: 'process-liveness', agent_id: HELPER.id, alive })),
    /** What the agent thinks before it acts, where its harness shows that. */
    helperThinks: text => activity({ tool: '_reasoning', arg: text, status: 'completed' }),
    startTool: (command, input = { command }, tool = 'Bash') => {
      const correlationId = `call-${++calls}`
      activity({ tool, arg: command, input, status: 'started', correlationId })
      return {
        finish: result => activity({ tool, arg: command, input, status: 'completed', correlationId, result }),
      }
    },
    sendImage: async (message, { width = 640, height = 420 } = {}) => {
      const response = await fetch(`${origin}/api/upload`, { method: 'POST', headers: { 'x-filename': 'bed-plan.png' }, body: picture(width, height) })
      if (!response.ok) throw new Error(`Uploading an image answered HTTP ${response.status}`)
      const { url } = await response.json()
      return chatFrom(helperLine, HELPER.id, READER.name, `${message}\n\n![bed plan](${url})`)
    },
    close: () => { for (const line of extraLines) line.close(); readerLine.close(); helperLine.close(); otherLine.close(); daemon.close() },
  }
}

/** A striped PNG, made here so the checks ship no image files. */
function picture(width, height) {
  const rows = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = y * (width * 3 + 1) + 1 + x * 3
      rows[at] = 90 + ((x >> 5) % 4) * 30; rows[at + 1] = 140 + ((y >> 5) % 3) * 30; rows[at + 2] = 90
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length)
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, sum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}
