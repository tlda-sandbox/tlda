// The editor's second pane talks to the live source room. A room that keeps
// text, as the server's does, stands in for the server.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import * as Y from 'yjs'

Object.assign(globalThis, { window: globalThis, document: new EventTarget(), addEventListener() {}, removeEventListener() {} })
Object.defineProperty(document, 'visibilityState', { value: 'visible' })
const { WebSocketServer } = createRequire(import.meta.url)('ws')
const { joinSourceRoom } = await import('../src/shapes/source-room-client')

const until = async (true_: () => boolean) => {
  for (let i = 0; i < 400 && !true_(); i++) await new Promise(resolve => setTimeout(resolve, 25))
  assert.ok(true_())
}

async function openRoom(text: string) {
  const doc = new Y.Doc()
  doc.getText('source').insert(0, text)
  const room = { doc, flushes: 0, sockets: new Set<any>(), url: '', close: () => {} }
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  server.on('connection', (socket: any) => {
    room.sockets.add(socket)
    socket.on('close', () => room.sockets.delete(socket))
    socket.send(JSON.stringify({ type: 'sync', update: Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64'), sourceRevision: 'r1' }))
    socket.on('message', (raw: Buffer) => {
      const message = JSON.parse(String(raw))
      if (message.type === 'update') Y.applyUpdate(doc, Buffer.from(message.update, 'base64'))
      if (message.type === 'flush') room.flushes += 1
    })
  })
  await new Promise(resolve => server.once('listening', resolve))
  room.url = `ws://127.0.0.1:${server.address().port}`
  room.close = () => { for (const socket of room.sockets) socket.terminate(); server.close() }
  return room
}
const join = (url: string) => joinSourceRoom({ url: () => url, editedBy: () => 'fleet:reader', onStatus() {}, onRemote: apply => apply() })

test('words typed right before the pane goes away reach the room', async t => {
  const room = await openRoom('one two')
  t.after(room.close)
  const client = join(room.url)
  assert.equal(await client.ready, 'r1')
  client.ytext.insert(7, ' three')
  client.flush()
  client.close()
  await until(() => room.flushes === 1 && room.sockets.size === 0)
  assert.equal(room.doc.getText('source').toString(), 'one two three')
})

test('words typed while the connection is down reach the room when it is back, even from a closed pane', async t => {
  const room = await openRoom('one two')
  t.after(room.close)
  const client = join(room.url)
  await client.ready
  for (const socket of room.sockets) socket.terminate()
  await until(() => room.sockets.size === 0)
  await new Promise(resolve => setTimeout(resolve, 50))
  client.ytext.insert(7, ' three')
  client.flush()
  client.close()
  await until(() => room.flushes === 1)
  assert.equal(room.doc.getText('source').toString(), 'one two three')
})
