import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as feedback from './tlda-feedback.mjs'
import { broadcastSignal, initSyncRooms, getOrCreateRoom, putShape, onShapeChange, withRoomDisposed } from './sync-rooms.mjs'

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

test('passive feedback pauses for hibernating subscribers and resumes without replacing subscriptions', async () => {
  const subscriptions = [{ owner: 'fleet:sleeper', doc: 'deck' }, { owner: 'fleet:person', doc: 'deck' }]
  let status = 'hibernating'
  const messages = []
  feedback.configure({
    listDocSubscriptions: async () => subscriptions,
    findAgent: async id => id === 'fleet:person' ? { id, human: true } : { id, runtime_status: { kind: 'ai', status } },
    deliverChat: message => messages.push(message),
  })
  feedback.arm('deck')
  const signal = async () => {
    broadcastSignal('doc-deck', 'signal:build-progress', { value: { phase: 'done' } })
    await new Promise(resolve => setImmediate(resolve))
  }
  await signal()
  assert.deepEqual(messages.map(message => message.to), ['fleet:person'])
  assert.deepEqual(await feedback.subscribers('deck'), ['fleet:sleeper', 'fleet:person'], 'durable subscription survives')
  status = 'awake'
  await signal()
  assert.deepEqual(messages.slice(1).map(message => message.to), ['fleet:sleeper', 'fleet:person'])
  subscriptions.length = 0
  await feedback.releaseIfUnsubscribed('deck')
})

test('highlight create -> snap -> voiceComments delivers one settled notice with exact text and verbatim comment', async () => {
  const subscriptions = [
    { owner: 'fleet:awake', doc: 'hl-paper' },
    { owner: 'fleet:sleeper', doc: 'hl-paper' },
    { owner: 'fleet:blocked', doc: 'hl-paper' },
  ]
  const records = new Map()
  const messages = []
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fb-hl-'))
  mkdirSync(join(dir, 'hl-paper'), { recursive: true })
  initSyncRooms(dir, { evictIdleRooms: false })
  try {
    feedback.configure({
      listDocSubscriptions: async () => subscriptions,
      findAgent: async id => ({
        id,
        runtime_status: { kind: 'ai', status: id === 'fleet:sleeper' ? 'hibernating' : 'awake' },
      }),
      canReadDoc: (_doc, agent) => agent.id !== 'fleet:blocked',
      getRecord: async (_docName, id) => records.get(id) ?? null,
      deliverChat: message => messages.push(message),
      settleMs: 30,
      highlightSettleMs: 180,
      voiceSettleMs: 30,
    })
    feedback.arm('hl-paper')
    const room = await getOrCreateRoom('doc-hl-paper')
    const hlId = 'shape:hl1'
    const base = {
      id: hlId,
      typeName: 'shape',
      type: 'highlight',
      x: 100,
      y: 200,
      rotation: 0,
      index: 'a1',
      parentId: 'page:page',
      isLocked: false,
      opacity: 1,
      props: {
        segments: [{ type: 'free', path: 'AAAAQgAAAABAAAAA' }],
        color: 'yellow',
        size: 'm',
        isComplete: false,
        isPen: false,
        scale: 1,
        scaleX: 1,
        scaleY: 1,
      },
      meta: {},
    }
    records.set(hlId, base)
    await putShape('doc-hl-paper', base)
    await wait(90)
    assert.equal(messages.length, 0, 'unfinished highlight stroke must stay quiet')

    const completed = { ...base, props: { ...base.props, isComplete: true } }
    records.set(hlId, completed)
    await putShape('doc-hl-paper', completed)
    await wait(90)
    assert.equal(messages.length, 0, 'unsnapped highlight create must not emit empty notice')

    const snapped = {
      ...completed,
      meta: {
        highlightText: 'the dual formulation separates cleanly',
        highlightedText: 'We see that ⟦the dual formulation separates cleanly⟧ across regimes.',
        sourceLines: [{ file: './main.tex', line: 42, content: 'We see that the dual formulation separates cleanly across regimes.', highlighted: true, hlStart: 12, hlEnd: 50 }],
        sourceAnchor: { file: './main.tex', line: 42, anchored: true },
      },
    }
    records.set(hlId, snapped)
    await putShape('doc-hl-paper', snapped)
    await wait(80)
    assert.equal(messages.length, 0, 'snapped highlight waits briefly for spoken comment before emitting')

    const verbatim = 'Start with the one-step estimator before introducing the dual objective, and check that the remainder bound still matches Lemma 2 even when the tilting weights are unbounded near the boundary.'
    const voiced = {
      ...snapped,
      meta: {
        ...snapped.meta,
        voiceComments: [{ author: 'Skip', authorId: 'fleet:skip', createdAt: 1000, text: verbatim }],
      },
    }
    records.set(hlId, voiced)
    await putShape('doc-hl-paper', voiced)
    await wait(160)
    assert.equal(messages.length, 1, 'delivers one settled notice to exact authorized awake recipient')
    assert.equal(messages[0].to, 'fleet:awake')
    assert.match(messages[0].text, /L42/)
    assert.match(messages[0].text, /\.\/main\.tex/)
    assert.match(messages[0].text, /⟦the dual formulation separates cleanly⟧/)
    assert.ok(messages[0].text.includes(verbatim), 'spoken comment must be verbatim and untruncated')

    // Duplicate update with identical state must not re-emit.
    await putShape('doc-hl-paper', { ...voiced, meta: { ...voiced.meta } })
    await wait(160)
    assert.equal(messages.length, 1, 'duplicate update must not re-emit')

    // A 1-leading-space highlightRemap shift must not re-emit either.
    const remapped = {
      ...voiced,
      meta: {
        ...voiced.meta,
        highlightText: ' the dual formulation separates cleanly',
        highlightedText: ' We see that ⟦the dual formulation separates cleanly⟧ across regimes.',
      },
    }
    records.set(hlId, remapped)
    await putShape('doc-hl-paper', remapped)
    await wait(160)
    assert.equal(messages.length, 1, 'leading-space highlightRemap shift must not re-emit')

    void room
  } finally {
    await withRoomDisposed('doc-hl-paper', () => {}).catch(() => {})
    subscriptions.length = 0
    await feedback.releaseIfUnsubscribed('hl-paper')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('voice note create -> streaming -> commit delivers one settled verbatim notice with zero empty creates', async () => {
  const subscriptions = [{ owner: 'fleet:awake', doc: 'vn-paper' }]
  const records = new Map()
  const messages = []
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fb-vn-'))
  mkdirSync(join(dir, 'vn-paper'), { recursive: true })
  initSyncRooms(dir, { evictIdleRooms: false })
  try {
    feedback.configure({
      listDocSubscriptions: async () => subscriptions,
      findAgent: async id => ({ id, runtime_status: { kind: 'ai', status: 'awake' } }),
      getRecord: async (_docName, id) => records.get(id) ?? null,
      deliverChat: message => messages.push(message),
      settleMs: 50,
    })
    feedback.arm('vn-paper')
    await getOrCreateRoom('doc-vn-paper')
    const id = 'shape:vn1'
    const base = {
      id,
      typeName: 'shape',
      type: 'math-note',
      x: 50,
      y: 80,
      rotation: 0,
      index: 'a1',
      parentId: 'page:page',
      isLocked: false,
      opacity: 1,
      props: { w: 300, h: 50, text: '', color: 'yellow', autoSize: true, collapsed: false },
      meta: { createdAt: 1000 },
    }
    records.set(id, base)
    await putShape('doc-vn-paper', base)
    await wait(120)
    assert.equal(messages.length, 0, 'empty math-note create must not emit')

    const partial = { ...base, props: { ...base.props, text: 'Drafting partial' } }
    records.set(id, partial)
    await putShape('doc-vn-paper', partial)
    await wait(25)

    const transcript = 'Please tighten Proposition 3.1 so the variance term uses the exact sample weight rather than the population surrogate, and add a short remark explaining why the cross term vanishes under randomization.'
    const committed = {
      ...base,
      props: { ...base.props, text: transcript },
      meta: {
        createdAt: 1000,
        voiceNote: true,
        rawTranscript: transcript,
        sourceAnchor: { file: './intro.tex', line: 88, anchored: true },
      },
    }
    records.set(id, committed)
    await putShape('doc-vn-paper', committed)
    await wait(180)
    assert.equal(messages.length, 1, 'delivers one settled voice note notice')
    assert.match(messages[0].text, /L88/)
    assert.match(messages[0].text, /\.\/intro\.tex/)
    assert.ok(messages[0].text.includes(transcript), 'voice note transcript must be verbatim and untruncated')
  } finally {
    await withRoomDisposed('doc-vn-paper', () => {}).catch(() => {})
    subscriptions.length = 0
    await feedback.releaseIfUnsubscribed('vn-paper')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cold-room first shape is emitted instead of absorbed into baseline, and arrow richText/draw geometry survive', async () => {
  const subscriptions = [{ owner: 'fleet:awake', doc: 'cold-paper' }]
  const records = new Map()
  const messages = []
  const dir = mkdtempSync(join(tmpdir(), 'tlda-fb-cold-'))
  mkdirSync(join(dir, 'cold-paper'), { recursive: true })
  initSyncRooms(dir, { evictIdleRooms: false })
  let unsub = null
  try {
    const events = []
    unsub = onShapeChange('doc-cold-paper', e => events.push(e))
    feedback.configure({
      listDocSubscriptions: async () => subscriptions,
      findAgent: async id => ({ id, runtime_status: { kind: 'ai', status: 'awake' } }),
      getRecord: async (_docName, id) => records.get(id) ?? null,
      describeShape: async (_docName, shape) => shape.id === 'shape:arrow1'
        ? { startPage: 2, endPage: 2, startLines: [{ line: 120, content: 'assumption A' }], endLines: [{ line: 145, content: 'lemma B' }], rendered: 'A implies B' }
        : { page: 2, rendered: 'x_i = y_i' },
      deliverChat: message => messages.push(message),
      settleMs: 30,
    })
    feedback.arm('cold-paper')
    // Brand-new room with no snapshot on disk: very first shape must emit create,
    // while hidden internal wm-project-layer-model records must stay quiet.
    await getOrCreateRoom('doc-cold-paper')
    const layerModel = {
      id: 'shape:wm-project-layer-model',
      typeName: 'shape',
      type: 'geo',
      x: 0,
      y: 0,
      rotation: 0,
      index: 'a0',
      parentId: 'page:page',
      isLocked: true,
      opacity: 0,
      props: { w: 1, h: 1, geo: 'rectangle', color: 'black' },
      meta: { wmLayerModel: { version: 1, rootLayerId: 'layer:root', revision: 0, layers: [] } },
    }
    records.set(layerModel.id, layerModel)
    await putShape('doc-cold-paper', layerModel)
    await wait(100)
    assert.equal(messages.length, 0, 'hidden wm-project-layer-model shape must not emit feedback notice')

    const arrow = {
      id: 'shape:arrow1',
      typeName: 'shape',
      type: 'arrow',
      x: 100,
      y: 200,
      rotation: 0,
      index: 'a1',
      parentId: 'page:page',
      isLocked: false,
      opacity: 1,
      props: {
        start: { x: 0, y: 0 },
        end: { x: 80, y: 120 },
        color: 'blue',
        richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'check bound' }] }] },
      },
      meta: {},
    }
    records.set(arrow.id, arrow)
    await putShape('doc-cold-paper', arrow)
    await wait(160)
    assert.ok(events.some(e => e.changes?.some(c => c.action === 'create' && c.id === 'shape:arrow1')), 'first shape in cold room must emit create')
    assert.equal(messages.length, 1, 'arrow emits one settled notice')
    assert.match(messages[0].text, /check bound/)
    assert.match(messages[0].text, /L120/)
    assert.match(messages[0].text, /L145/)
    assert.match(messages[0].text, /crop:/)

    const drawOpen = {
      id: 'shape:draw1',
      typeName: 'shape',
      type: 'draw',
      x: 50,
      y: 60,
      rotation: 0,
      index: 'a2',
      parentId: 'page:page',
      isLocked: false,
      opacity: 1,
      props: {
        segments: [{ type: 'free', path: 'AAAAQgAAAABAAAAA' }],
        color: 'red',
        isComplete: false,
      },
      meta: { transcription: 'x_i = y_i' },
    }
    records.set(drawOpen.id, drawOpen)
    await putShape('doc-cold-paper', drawOpen)
    await wait(140)
    assert.equal(messages.length, 1, 'unfinished draw stays quiet')

    const drawDone = { ...drawOpen, props: { ...drawOpen.props, isComplete: true } }
    records.set(drawDone.id, drawDone)
    await putShape('doc-cold-paper', drawDone)
    await wait(160)
    assert.equal(messages.length, 2, 'completed draw emits one settled notice')
    assert.match(messages[1].text, /transcription: "x_i = y_i"/)
    assert.match(messages[1].text, /rendered: "x_i = y_i"/)
    assert.match(messages[1].text, /crop:/)
    unsub?.()
  } finally {
    unsub?.()
    await withRoomDisposed('doc-cold-paper', () => {}).catch(() => {})
    subscriptions.length = 0
    await feedback.releaseIfUnsubscribed('cold-paper')
    rmSync(dir, { recursive: true, force: true })
  }
})
