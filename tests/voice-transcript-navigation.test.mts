import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import test, { type TestContext } from 'node:test'
import { atom } from '@tldraw/state'
import { JSDOM } from 'jsdom'
import type { Editor, TLShapeId } from 'tldraw'
import { htmlIframeElements, noteHtmlIframeLoaded, disposeHtmlIframeLoadWaiters } from '../src/htmlIframeRegistry'

const project = 'paper'
const shapeId = 'shape:voice-transcript' as TLShapeId

// Placement's HUD ownership is outside these reader-local camera checks.
const ownershipHook = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/src/shapes/fleet-ownership.ts')) {
      return { format: 'module', shortCircuit: true, source: 'export const isMyFleetShape = () => false' }
    }
    return nextLoad(url, context)
  },
})

// tldraw opens its preferences channel when the reader module loads. Close the
// Node channel at suite teardown along with the other test-owned resources.
const NodeBroadcastChannel = globalThis.BroadcastChannel
const channels = new Set<BroadcastChannel>()
globalThis.BroadcastChannel = class extends NodeBroadcastChannel {
  constructor(name: string) {
    super(name)
    channels.add(this)
  }
}
test.after(() => {
  for (const channel of channels) channel.close()
  globalThis.BroadcastChannel = NodeBroadcastChannel
  ownershipHook.deregister()
})

async function reader(t: TestContext, startY = -100, {
  origin = 100, zoom = 0.5, viewportHeight = 100, initialHeight = 140, paragraphHeight = 60,
} = {}) {
  const top = new JSDOM('<!doctype html>', { url: 'https://example.invalid/', pretendToBeVisual: true })
  Object.assign(top.window, { __TLDA_CONFIG__: {
    name: 'test', database: { http: 'https://example.invalid', ws: 'wss://example.invalid' },
    store: { http: 'https://example.invalid', ws: 'wss://example.invalid' },
    licenseKey: '', pages: 'store', basePath: '/',
  } })
  const page = new JSDOM('<body data-tlda-markdown></body>', {
    url: 'https://example.invalid/api/projects/paper/voice-transcript.md?render=1',
  })
  const doc = page.window.document
  const replacements = {
    window: top.window,
    document: top.window.document,
    DOMParser: top.window.DOMParser,
    AbortController: top.window.AbortController,
    localStorage: top.window.localStorage,
  }
  const globals = new Map(Object.keys({ ...replacements, fetch: null })
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(replacements)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const events = new EventEmitter()
  const camera = atom('test transcript camera', { x: 0, y: startY, z: zoom })
  const cameraState = atom<'idle' | 'moving'>('test transcript camera state', 'idle')
  const height = atom('test transcript height', initialHeight)
  const cameraWrites: number[] = []
  const editor = Object.assign(events, {
    getCamera: () => camera.get(),
    setCamera: (next: { x: number; y: number; z: number }) => {
      cameraWrites.push(next.y)
      camera.set(next)
    },
    getCurrentPageId: () => 'page:reader',
    getSelectedShapeIds: () => [],
    getCameraState: () => cameraState.get(),
    getShape: (id: TLShapeId) => id === shapeId ? { id } : undefined,
    getShapePageBounds: () => ({ x: 0, y: origin, w: 800, maxX: 800, maxY: origin + height.get() }),
    getViewportPageBounds: () => {
      const { y, z } = camera.get()
      const viewHeight = viewportHeight / z
      return { y: -y, maxY: -y + viewHeight, center: { x: 400 } }
    },
    inputs: { getIsPointing: () => false },
    isDisposed: false,
  }) as unknown as Editor

  const frame = {
    contentDocument: doc, contentWindow: page.window, isConnected: true, clientWidth: 800,
  } as unknown as HTMLIFrameElement
  const anchor = (line: number) => `<p id="line-${line}" data-source-end-line="${line}">Turn ${line}</p>`
  doc.body.innerHTML = [1, 2, 3, 4].map(anchor).join('')
  Object.defineProperty(doc.body, 'offsetHeight', { get: () => doc.body.querySelectorAll('p').length * paragraphHeight })
  function lineRect(this: HTMLElement) {
    const slot = Array.from(doc.body.children).indexOf(this)
    return { top: slot * paragraphHeight, bottom: (slot + 1) * paragraphHeight } as DOMRect
  }
  page.window.HTMLElement.prototype.getBoundingClientRect = lineRect
  top.window.HTMLElement.prototype.getBoundingClientRect = lineRect

  let next = 0
  globalThis.fetch = async (input, init) => {
    assert.match(String(input), /\/voice-transcript\.md\?render=1&after=\d+$/)
    assert.equal(init?.method ?? 'GET', 'GET')
    return next ? new Response(anchor(next)) : new Response(null, { status: 204 })
  }
  const turn = () => new Promise<void>(resolve => setImmediate(resolve))
  let detach: (() => void) | undefined
  t.after(() => {
    detach?.()
    events.emit('dispose')
    htmlIframeElements.delete(shapeId)
    disposeHtmlIframeLoadWaiters(shapeId)
    top.window.close()
    page.window.close()
    for (const [key, original] of globals) {
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const navigation = await import('../src/shapes/voiceTranscriptPage')
  return {
    editor, events, camera, cameraState, cameraWrites, doc, height, ...navigation,
    paragraphY: (element: Element) => origin + element.getBoundingClientRect().top,
    reportHeight: (nextHeight: number) => {
      // The height handler retains the incoming camera across the shape update.
      const incomingCamera = camera.get()
      height.set(nextHeight)
      if (camera.get() !== incomingCamera) editor.setCamera(incomingCamera)
    },
    open: async () => {
      noteHtmlIframeLoaded(shapeId, frame)
      detach = navigation.attachVoiceTranscript({ editor, shapeId, frame: () => frame }, doc, project)
      await turn()
    },
    append: async (line: number) => {
      next = line
      top.window.dispatchEvent(new top.window.Event('online'))
      await turn()
      next = 0
    },
  }
}

test('End waits for both the frame and canvas height, then leaves later speech in place', async t => {
  const r = await reader(t)
  r.navigateVoiceTranscript(r.editor, project, shapeId, 'end')
  assert.deepEqual(r.cameraWrites, [])
  await r.open()
  assert.deepEqual(r.cameraWrites, [], 'a short canvas shape has not reached the speech yet')
  r.cameraState.set('moving')
  r.height.set(600)
  assert.deepEqual(r.cameraWrites, [], 'the opening camera is still moving')
  r.cameraState.set('idle')
  await Promise.resolve()
  assert.deepEqual(r.cameraWrites, [-140])
  assert.equal(r.isFollowingVoiceTranscript(r.editor, project), false)
  await r.append(5)
  assert.equal(r.doc.body.lastElementChild?.id, 'line-5')
  assert.deepEqual(r.cameraWrites, [-140])
})

test('cold End lands after the height report restores the camera', async t => {
  const incomingY = 43.63636363636363
  const r = await reader(t, incomingY, {
    origin: 0, zoom: 1.1, viewportHeight: 832, initialHeight: 1200, paragraphHeight: 4704.26953125,
  })
  r.navigateVoiceTranscript(r.editor, project, shapeId, 'end')
  await r.open()
  assert.deepEqual(r.cameraWrites, [])

  // Match the geometry and timing of the observed WebKit height report.
  r.reportHeight(18_911)
  assert.equal(r.camera.get().y, incomingY)
  await Promise.resolve()

  assert.equal(r.camera.get().y, -18060.714488636364)
  assert.deepEqual(r.cameraWrites, [-18060.714488636364])
})

test('panning after the height report cancels a queued End', async t => {
  const r = await reader(t)
  r.navigateVoiceTranscript(r.editor, project, shapeId, 'end')
  await r.open()
  r.height.set(600)
  r.editor.setCamera({ x: 0, y: -122, z: 0.5 })
  await Promise.resolve()

  assert.deepEqual(r.cameraWrites, [-122])
})

test('Follow moves only the camera by the overflow at non-1 zoom, and panning away ends it', async t => {
  const r = await reader(t, -210)
  r.height.set(300)
  await r.open()
  const first = r.doc.getElementById('line-1')!
  const firstY = r.paragraphY(first)
  r.navigateVoiceTranscript(r.editor, project, shapeId, 'follow')
  assert.equal(r.isFollowingVoiceTranscript(r.editor, project), true)
  assert.deepEqual(r.cameraWrites, [])

  await r.append(5) // Bottom 400, viewport bottom 410.
  assert.deepEqual(r.cameraWrites, [])
  r.navigateVoiceTranscript(r.editor, project, shapeId, 'end')
  assert.equal(r.isFollowingVoiceTranscript(r.editor, project), true)
  await r.append(6) // Bottom 460, overflow 50 page px at zoom 0.5.
  assert.deepEqual(r.cameraWrites, [], 'wait for the new canvas extent before following')
  r.reportHeight(360)
  assert.equal(r.camera.get().y, -210)
  await Promise.resolve()
  assert.deepEqual(r.camera.get(), { x: 0, y: -260, z: 0.5 })
  assert.equal(r.doc.getElementById('line-1'), first)
  assert.equal(r.paragraphY(first), firstY)

  await r.append(7)
  r.editor.setCamera({ x: 0, y: -130, z: 0.5 })
  assert.equal(r.isFollowingVoiceTranscript(r.editor, project), false)
  r.height.set(440)
  await Promise.resolve()
  assert.equal(r.camera.get().y, -130)
  assert.equal(r.paragraphY(first), firstY)
})

test('Turning Follow off cancels a cold jump, and selecting speech ends a running Follow', async t => {
  const r = await reader(t)
  r.navigateVoiceTranscript(r.editor, project, shapeId, 'follow')
  r.stopVoiceTranscriptFollow(r.editor)
  r.height.set(1000)
  await r.open()
  assert.deepEqual(r.cameraWrites, [])

  r.navigateVoiceTranscript(r.editor, project, shapeId, 'follow')
  await Promise.resolve()
  assert.equal(r.camera.get().y, -140)
  const selection = r.doc.getSelection()!
  selection.selectAllChildren(r.doc.getElementById('line-1')!)
  r.doc.dispatchEvent(new r.doc.defaultView!.Event('selectionchange'))
  assert.equal(r.isFollowingVoiceTranscript(r.editor, project), false)
  await r.append(5)
  assert.equal(r.camera.get().y, -140)
})

test('An ordinary open still follows an append when idle at the bottom', async t => {
  const r = await reader(t, -140)
  r.height.set(1000)
  await r.open()
  await r.append(5)
  assert.equal(r.camera.get().y, -200)
  assert.equal(r.isFollowingVoiceTranscript(r.editor, project), false)
})

test('Panning during a cold jump and interacting with a highlight cancel automatic movement', async t => {
  const r = await reader(t)
  r.navigateVoiceTranscript(r.editor, project, shapeId, 'follow')
  r.editor.setCamera({ x: 0, y: -110, z: 0.5 })
  r.height.set(1000)
  await r.open()
  assert.deepEqual(r.cameraWrites, [-110], 'a newly ready frame cannot pull the reader back')
  assert.equal(r.isFollowingVoiceTranscript(r.editor, project), false)

  r.navigateVoiceTranscript(r.editor, project, shapeId, 'follow')
  await Promise.resolve()
  assert.equal(r.camera.get().y, -140)
  r.events.emit('before-event', { type: 'pointer', name: 'pointer_down', target: 'shape', shape: { type: 'highlight' } })
  await r.append(5)
  assert.equal(r.isFollowingVoiceTranscript(r.editor, project), false)
  assert.equal(r.camera.get().y, -140)
})
