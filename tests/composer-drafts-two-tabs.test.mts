import assert from 'node:assert/strict'
import test from 'node:test'

const saved = new Map<string, string>()
globalThis.localStorage = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => { saved.set(key, value) } } as Storage

const tab = (name: string) => import(`../src/stores/composerDraftStore.ts?tab=${name}`)

test('a half-written message in one tab survives typing and sending in another', async () => {
  const one = await tab('one')
  const two = await tab('two')
  // Both tabs have read the store before either writes.
  assert.equal(one.getComposerDraft('chat:a'), '')
  assert.equal(two.getComposerDraft('chat:b'), '')
  one.saveComposerDraft('chat:a', 'a long careful paragraph')
  one.flushAllComposerDrafts()
  two.saveComposerDraft('chat:b', 'something short')
  two.flushAllComposerDrafts()
  assert.equal((await tab('one-reloaded')).getComposerDraft('chat:a'), 'a long careful paragraph')

  // Once sent in the first tab, the second doesn't bring it back.
  one.clearComposerDraft('chat:a')
  two.clearComposerDraft('chat:b')
  assert.equal((await tab('one-again')).getComposerDraft('chat:a'), '')
})
