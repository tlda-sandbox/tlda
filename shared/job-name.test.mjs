import assert from 'node:assert/strict'
import test from 'node:test'
import { jobName, nameFromTitle } from './job-name.mjs'

test('a job description becomes a short addressable name', () => {
  assert.equal(jobName('Fix the phone zoom in decks'), 'phone-zoom-decks')
  assert.equal(jobName('Please build the homework links page for students.'), 'homework-links-page')
  assert.equal(jobName('Vérifier l’état'), 'verifier-l-etat')
  assert.equal(jobName('**Fix** `chat_send` (and) | labels'), 'chat-send-labels')
})
test('a description with only filler words keeps them rather than naming nothing', () => {
  assert.equal(jobName('Fix it'), 'fix-it')
  assert.equal(jobName('  ...  '), null)
  assert.equal(jobName(undefined), null)
})
test('a claude.ai title keeps its words, and a tlda name passes through unchanged', () => {
  assert.equal(nameFromTitle('Homework links'), 'homework-links')
  assert.equal(nameFromTitle('phone-zoom'), 'phone-zoom')
  assert.equal(nameFromTitle('chief:day'), 'chief:day')
  assert.equal(nameFromTitle('🎉'), null)
  assert.ok(nameFromTitle('one two three four five six seven eight nine ten eleven').length <= 40)
})
