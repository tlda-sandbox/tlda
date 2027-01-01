import assert from 'node:assert/strict'
import test from 'node:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { url: 'https://example.test/' })
Object.assign(dom.window, { __TLDA_CONFIG__: { name: 'testing', database: { http: 'https://example.test', ws: 'wss://example.test' }, store: { http: 'https://example.test', ws: 'wss://example.test' }, licenseKey: '' } })
for (const name of ['location', 'window', 'document', 'localStorage', 'HTMLElement', 'HTMLTextAreaElement', 'Event', 'Node'] as const) {
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: name === 'window' ? dom.window : dom.window[name] })
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: (run: () => void) => setTimeout(run, 0), cancelAnimationFrame: clearTimeout })

const PANEL = 'shape:standalone-chat:index'

test('a half-written message stays with the agent it was written to', async t => {
  const React = await import('react')
  Object.assign(globalThis, { React })
  const { createRoot } = await import('react-dom/client')
  const { ChatComposer } = await import('../src/shapes/ChatComposer')
  const { chatDraftKey, chatDraftTargets, getComposerDraft, saveComposerDraft } = await import('../src/stores/composerDraftStore')
  const root = createRoot(document.getElementById('root')!)
  t.after(() => { React.act(() => root.unmount()); setTimeout(() => process.exit(), 50).unref() })
  const sent: Array<[string, string[]]> = []
  let finishLookup!: (ok: boolean) => void
  const lookup = new Promise<boolean>(resolve => { finishLookup = resolve })
  const handle = React.createRef<() => import('../src/shapes/ChatComposer').VoiceTargetHandle>()
  const show = (to: string[], follows = false) => React.act(async () => root.render(React.createElement(ChatComposer, {
    sendTargets: to, agentNames: {}, onSend: (text, targets) => {
      sent.push([text, targets])
      return targets[0] === 'beekeeper' ? lookup : true
    },
    draftKey: chatDraftKey(PANEL, to), draftFollows: follows, voiceTargetSnapshotRef: handle,
  })))
  const field = () => document.querySelector('textarea')!
  const write = (words: string) => React.act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), words)
    field().dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })

  await show(['gardener'])
  await write('cut the second paragraph')
  await show(['beekeeper'])
  assert.equal(field().value, '', 'words to one agent are not in the box to another')
  await write('how is the hive')
  await show(['gardener'])
  assert.equal(field().value, 'cut the second paragraph')
  await show(['beekeeper'])
  assert.equal(field().value, 'how is the hive')

  // The agent was renamed, or the send target picked by hand: the same words, still here.
  await show(['hive-keeper'], true)
  assert.equal(field().value, 'how is the hive')
  assert.equal(getComposerDraft(chatDraftKey(PANEL, ['beekeeper'])), '')

  // The front page comes back to the newest one, for as long as it is asked to.
  assert.deepEqual(chatDraftTargets(PANEL, Date.now() - 1000), ['hive-keeper'])
  assert.deepEqual(chatDraftTargets(PANEL, Date.now() + 1000), [])

  // The final comes back after switching conversations and starting a new draft.
  await show(['gardener'])
  const finish = handle.current!().captureSubmit()
  await show(['beekeeper'])
  await write('new draft')
  saveComposerDraft(chatDraftKey(PANEL, ['gardener']), 'cut the second paragraph please')
  await React.act(async () => { assert.ok(finish()) })
  assert.deepEqual(sent, [['cut the second paragraph please', ['gardener']]])
  assert.equal(field().value, 'new draft')
  await show(['gardener'])
  assert.equal(field().value, '')

  // The beekeeper needs a lookup just as the gardener's last word arrives.
  await write('water the garden')
  const afterSpeech = handle.current!().captureSubmit()
  await show(['beekeeper'])
  const resolveRecipient = handle.current!().captureSubmit()
  await React.act(async () => {
    assert.ok(resolveRecipient())
    assert.equal(resolveRecipient(), false, 'another tap on the same draft is ignored')
    assert.ok(afterSpeech(), 'the other draft can still go out')
    assert.equal(resolveRecipient(), false, 'sending elsewhere does not end the lookup')
  })
  assert.deepEqual(sent.slice(1), [['new draft', ['beekeeper']], ['water the garden', ['gardener']]])
  assert.equal(field().value, 'new draft')
  await React.act(async () => { finishLookup(true) })
  assert.equal(field().value, '')
  assert.equal(getComposerDraft(chatDraftKey(PANEL, ['gardener'])), '')

  // A draft saved before this, with no agent on it, is kept.
  saveComposerDraft('chat:shape:old', 'from last week')
  assert.equal(getComposerDraft(chatDraftKey('shape:old', ['gardener'])), 'from last week')
})
