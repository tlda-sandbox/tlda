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

test('reload requires readback of the actual composer text', async () => {
  const composer = await tab('reload-check')
  const field = { dataset: { composerDraftKey: 'chat:reload-check' }, value: 'Typed and dictated words' }
  const previousDocument = globalThis.document
  const previousSetItem = localStorage.setItem
  globalThis.document = { querySelectorAll: () => [field] } as unknown as Document
  try {
    localStorage.setItem = () => { throw new DOMException('Storage is full', 'QuotaExceededError') }
    composer.saveComposerDraft(field.dataset.composerDraftKey, field.value)
    assert.equal(composer.confirmComposerDraftsForReload(), false)
    assert.equal(composer.getComposerDraft(field.dataset.composerDraftKey), field.value)

    localStorage.setItem = previousSetItem
    assert.equal(composer.confirmComposerDraftsForReload(), true)
    field.value += ' which have not reached the draft store'
    assert.equal(composer.confirmComposerDraftsForReload(), false)
  } finally {
    globalThis.document = previousDocument
    localStorage.setItem = previousSetItem
  }
})
