// A send the person asks for while the editor's room connection is down is
// owed to that room: it goes when that room reconnects, through the editor's
// own flushSourceRoom (so the editor says it is syncing, which also keeps
// Follow from moving it), and it never goes to the room of a file the editor
// moved to afterwards.
//
// The component's own room code runs here: its connection (from creating the
// Y.Doc to waiting for the first sync) and its send handlers, lifted from
// src/shapes/FleetSourceEditorShape.tsx the way source-editor-focus-out.test
// does, against the real room server (server/lib/source-room-daemon.mjs) over
// a stand-in for the socket, with a publisher that commits to a real Git
// repository and refuses a stale pin.
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'
import ts from 'typescript'
import { formatActorTrailers, parseActorTrailers } from '../shared/revision-actor-trailers.mjs'

const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://example.test' })
for (const key of ['window', 'document', 'navigator'] as const) {
  Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true, writable: true })
}

const Y = await import('yjs')
const { ReconnectManager } = await import('@tldraw/sync-core') as unknown as { ReconnectManager: unknown }
const { withDelivered } = await import('../src/shapes/source-room-client')
const { createSourceRoomDaemon } = await import('../server/lib/source-room-daemon.mjs')

const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const PROJECT = 'paper'

// The component's code, as it is in the source.
const source = readFileSync(new URL('../src/shapes/FleetSourceEditorShape.tsx', import.meta.url), 'utf8')
function between(start: string, end: string) {
  const from = source.indexOf(start)
  const to = source.indexOf(end, from)
  assert.ok(from >= 0 && to > from, `${start} … ${end} is gone from the component`)
  return source.slice(from, to)
}
const js = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const encoding = js(between('function uint8ToBase64', 'function getFleetStyleVars'))
const handlers = js(between('  const showSourceRoomDisconnected =', '  const runEditorUndoRedo ='))
const connection = js(between('        const ydoc = new Y.Doc()', '        const sourceRevision = await initialSync'))

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'source-room-owed-'))
  const working = join(root, PROJECT, '.source-room', 'working')
  mkdirSync(working, { recursive: true })
  const git = (args: string[], input?: string) => execFileSync('git', args, { cwd: working, encoding: 'utf8', input }).trim()
  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.email', 'test@example.invalid'])
  git(['config', 'user.name', 'test'])
  writeFileSync(join(working, 'a.qmd'), 'A1\nA2\nA3\n')
  writeFileSync(join(working, 'b.qmd'), 'B1\nB2\nB3\n')
  git(['add', '.'])
  git(['commit', '-q', '-m', 'base'])
  let head = git(['rev-parse', 'HEAD'])
  const files = (revision: string) => new Map(git(['ls-tree', '-r', revision]).split('\n').filter(Boolean).map(line => {
    const [meta, path] = line.split('\t')
    return [path, meta.split(' ')[2]] as const
  }))
  const repository = {
    head: async () => head,
    readManifest: async (revision: string) => [...files(revision)].map(([path, sha256]) => ({ path, mode: '100644', sha256 })),
    readBlobBytes: async (sha: string) => execFileSync('git', ['cat-file', 'blob', sha], { cwd: working }),
  }
  const published: Array<{ path: string; text: string }> = []
  let signedInEditor = 'fleet:writer'
  const refused: string[] = []
  const manager = {
    bindSource() {}, sync: async () => {}, headChanged: async () => ({ ok: true }),
    standOnWorkBranch: async () => ({ ok: true }),
    // The real publisher's contract: the pin must be the accepted head.
    submitRoomFiles: async (_project: string, operation: { files: Array<{ path: string; content: Buffer }>; expectedRevision: string | null; revisionActor: { actor?: string; unknown?: string } }) => {
      if (operation.expectedRevision !== head) {
        refused.push(`${operation.files[0]?.path} pinned ${operation.expectedRevision}, head ${head}`)
        return { ok: false, status: 409, reason: 'stale base' }
      }
      const tree = files(head)
      for (const file of operation.files) {
        published.push({ path: file.path, text: file.content.toString() })
        tree.set(file.path, git(['hash-object', '-w', '--stdin'], file.content.toString()))
      }
      const treeSha = git(['mktree'], [...tree].map(([path, blob]) => `100644 blob ${blob}\t${path}\n`).join(''))
      head = git(['commit-tree', treeSha, '-p', head, '-m', 'room publish', '-m', formatActorTrailers(operation.revisionActor)])
      return { ok: true, revision: head }
    },
  }
  const daemon = createSourceRoomDaemon({
    projectDir: (project: string) => join(root, project),
    readProject: async (name: string) => ({ name, mainFile: 'a.qmd' }),
    sourceLifecycleStore: async () => ({ gitRepository: async () => repository }),
    readClientSourceManifest: async () => ['a.qmd', 'b.qmd'],
    gitSyncManagerForProject: () => manager,
    serializedPublication: async (_project: string, operation: () => unknown) => operation(),
    pushDelayMs: 5,
    log: { info() {}, warn() {}, error() {} },
  })

  // The browser socket, connected straight to the room server; drop() cuts it.
  const sockets: Array<{ file: string; drop: () => void }> = []
  class RoomSocket extends dom.window.EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    readyState = 0
    server = new EventEmitter() as EventEmitter & { readyState: number; send: (data: string) => void; close: () => void }
    constructor(url: string) {
      super()
      const file = decodeURIComponent(new URL(url).pathname.split('/').pop() || '')
      this.server.readyState = 1
      this.server.send = (data: string) => { setTimeout(() => this.dispatchEvent(new dom.window.MessageEvent('message', { data })), 0) }
      this.server.close = () => {}
      sockets.push({ file, drop: () => {
        if (this.readyState === 3) return
        this.readyState = 3
        this.server.emit('close')
        this.dispatchEvent(new dom.window.CloseEvent('close', { code: 1006 }))
      } })
      setTimeout(async () => {
        this.readyState = 1
        this.dispatchEvent(new dom.window.Event('open'))
        await daemon.handleSocket(PROJECT, file, this.server)
      }, 0)
    }
    send(data: string) { setTimeout(() => this.server.emit('message', data), 0) }
    close() {
      if (this.readyState === 3) return
      this.readyState = 3
      this.server.emit('close')
    }
  }
  Object.defineProperty(globalThis, 'WebSocket', { value: RoomSocket, configurable: true, writable: true })

  // One editor component: its refs and status, shared by the files it opens.
  const statuses: string[] = []
  const editor = {
    sourceRoomSocketRef: { current: null as null | { close: () => void } },
    // The component-wide flag this repair replaced; unused by the current code.
    flushOwedRef: { current: false },
    statuses,
  }
  // The component's effect for one file: open its room; cleanup as the
  // component's does when the file changes.
  function openFile(file: string) {
    const scope = { cancelled: false }
    const bindings: Record<string, unknown> = {
      Y, ReconnectManager, WebSocket: RoomSocket, requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
      window: dom.window, document: dom.window.document,
      setStatus: (value: string) => statuses.push(value), setStatusText: (value: string) => statuses.push(value),
      setSourceConnectionNotice: (value: string) => statuses.push(value),
      setHeldConflictFile: () => {}, setServerConflictFiles: () => {}, setCheckedRevision: () => {}, withDelivered, buildQueuedRef: { current: false }, normalizeFile: (f: string) => f,
      roomTextRef: { current: null }, setChoiceKeepsBoth: () => {}, loadedSourceRevisionRef: { current: null }, savedTextRef: { current: '' },
      sourceRoomApplyingRemoteRef: { current: false }, sourceRoomRemoteUpdateRef: { current: false },
      sourceRoomDisconnectReasonRef: { current: '' },
      sourceRoomReconnectRef: { current: '' },
      sourceRoomSocketRef: editor.sourceRoomSocketRef, flushOwedRef: editor.flushOwedRef,
      saveSeqRef: { current: 0 }, writeTimerRef: { current: null }, fullSourceRef: { current: '' },
      saveTriggerRef: { current: 'manual' }, idleWriteMs: () => 10000, HELD_WRITE: -1,
      queueWriteRef: { current: null }, flushWriteRef: { current: null },
      sourceSyncPath: (_project: string, path: string) => `ws://example.test/source-sync/${PROJECT}/${encodeURIComponent(path)}`,
      onBackendRecovered: () => () => {}, browserEditedBy: () => signedInEditor,
      recoverySnapshotStore: { clearSourceEditorDraft() {}, saveSourceEditorDraft() {} },
      doc: { projectName: PROJECT }, sourcePath: file, file, shape: { props: { userId: 'tester' } }, scope,
    }
    const body = `${encoding}\n${handlers}\nlet roomDoc = null, roomSocket = null\nconst cancelledNow = () => scope.cancelled\n${
      connection.replace(/\bcancelled\b/g, 'cancelledNow()')
    }\nreturn { ydoc, ytext, socket, initialSync, flushSourceRoom, close() { scope.cancelled = true; if (sourceRoomSocketRef.current === roomSocket) sourceRoomSocketRef.current = null; roomSocket?.close(); roomDoc?.destroy() } }`
    const room = new Function(...Object.keys(bindings), body)(...Object.values(bindings)) as {
      ydoc: { transact: (operation: () => void, origin: string) => void }
      ytext: { insert: (at: number, text: string) => void; delete: (at: number, count: number) => void; toString: () => string }
      initialSync: Promise<unknown>
      flushSourceRoom: () => void
      close: () => void
    }
    return room
  }

  return {
    openFile, published, refused, statuses,
    setEditor(id: string) { signedInEditor = id },
    acceptedHeadChanged: () => daemon.headChanged(PROJECT, head),
    get revisionActor() { return parseActorTrailers(git(['show', '-s', '--format=%B', head])) },
    drop: (file: string) => sockets.filter(s => s.file === file).forEach(s => s.drop()),
    cleanup() { daemon.closeAll(); rmSync(root, { recursive: true, force: true }) },
  }
}

test('a send owed while disconnected goes to its own room when it reconnects, once, and the editor says it is syncing', async () => {
  const f = fixture()
  try {
    const a = f.openFile('a.qmd')
    await a.initialSync
    f.drop('a.qmd')
    await settle(50)
    a.ytext.insert(0, 'offline ')
    f.setEditor('fleet:viewer')
    f.statuses.length = 0
    a.flushSourceRoom()
    assert.match(f.statuses[0], /Not connected.*new edits remain/, 'not connected: the editor says so and the send is owed')
    assert.deepEqual(f.published, [])
    await settle(4500)
    assert.deepEqual(f.published.map(p => p.text), ['offline A1\nA2\nA3\n'], 'the owed send went to A, with the offline typing, once')
    assert.equal(f.revisionActor.actor, 'fleet:writer', 'the login when typing gets credit after a login switch')
    assert.ok(f.statuses.includes('syncing'), `the replayed send put the editor in syncing; it said ${JSON.stringify(f.statuses)}`)
    assert.ok(f.statuses.indexOf('syncing') > f.statuses.findLastIndex(status => status.startsWith('Not connected')), 'syncing came after the disconnected notice')
    a.close()
  } finally { f.cleanup() }
})

test('a reconnect carrying both a recovered draft and signed typing has no verified writer', async () => {
  const f = fixture()
  try {
    const a = f.openFile('a.qmd')
    await a.initialSync
    f.drop('a.qmd')
    a.ydoc.transact(() => a.ytext.insert(0, 'recovered '), 'recovery-draft')
    a.ytext.insert(0, 'signed ')
    a.flushSourceRoom()
    const deadline = Date.now() + 9000
    while (!f.published.length && Date.now() < deadline) await settle(50)
    assert.deepEqual(f.published.map(save => save.text), ['signed recovered A1\nA2\nA3\n'])
    assert.equal(f.revisionActor.actor, null)
    assert.equal(f.revisionActor.unknown, 'browser-actor-unwired')
    a.close()
  } finally { f.cleanup() }
})

test('a reconnect carrying edits from two Fleet logins has no verified writer', async () => {
  const f = fixture()
  try {
    const a = f.openFile('a.qmd')
    await a.initialSync
    f.drop('a.qmd')
    a.ytext.insert(0, 'first ')
    f.setEditor('fleet:coauthor')
    a.ytext.insert(0, 'second ')
    a.flushSourceRoom()
    const deadline = Date.now() + 9000
    while (!f.published.length && Date.now() < deadline) await settle(50)
    assert.deepEqual(f.published.map(save => save.text), ['second first A1\nA2\nA3\n'])
    assert.equal(f.revisionActor.actor, null)
    assert.equal(f.revisionActor.unknown, 'browser-actor-unwired')
    a.close()
  } finally { f.cleanup() }
})

test('an acknowledged deletion does not carry its old editor into a later offline deletion', async () => {
  const f = fixture()
  try {
    const a = f.openFile('a.qmd')
    await a.initialSync
    a.ytext.delete(0, 2)
    a.flushSourceRoom()
    let deadline = Date.now() + 9000
    while (!f.published.length && Date.now() < deadline) await settle(50)
    assert.equal(f.revisionActor.actor, 'fleet:writer')
    await f.acceptedHeadChanged()
    while (!f.statuses.includes('Synced') && Date.now() < deadline) await settle(50)
    assert.ok(f.statuses.includes('Synced'), 'the client received the accepted status after the edit echo')
    f.drop('a.qmd')
    f.setEditor('fleet:coauthor')
    a.ytext.delete(1, 2)
    a.flushSourceRoom()
    deadline = Date.now() + 9000
    while (f.published.length < 2 && Date.now() < deadline) await settle(50)
    assert.deepEqual(f.published.map(save => save.text), ['\nA2\nA3\n', '\n\nA3\n'])
    assert.equal(f.revisionActor.actor, 'fleet:coauthor')
    a.close()
  } finally { f.cleanup() }
})

test('a send owed to A never makes B send: A closed by a jump, B typed, dropped and reconnected', async () => {
  const f = fixture()
  try {
    // Manual sending: nothing goes unless asked. A is cut off, typed in, and asked to send.
    const a = f.openFile('a.qmd')
    await a.initialSync
    a.ytext.insert(0, 'online ')
    await settle(300)
    f.drop('a.qmd')
    await settle(50)
    a.ytext.insert(0, 'offline ')
    a.flushSourceRoom()
    // The editor jumps to B: A's room closes.
    a.close()
    const b = f.openFile('b.qmd')
    await b.initialSync
    b.ytext.insert(0, 'typed ')
    await settle(300)
    f.drop('b.qmd')
    await settle(4500)
    assert.deepEqual(f.published, [], 'B sent nothing, and nothing else was sent')
    assert.deepEqual(f.refused, [])
    b.close()
    // What A's room holds: the typing that reached it before the drop.
    const again = f.openFile('a.qmd')
    await again.initialSync
    assert.equal(again.ytext.toString(), 'online A1\nA2\nA3\n', 'A keeps what reached its room; the offline typing was only in the closed connection')
    again.close()
  } finally { f.cleanup() }
})
