import test from 'node:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { readClassroomTokenFrom } from '../shared/classroom-token-read.mjs'

test('signing into a second Classroom account preserves the first and only signs out the selected account', async t => {
  const dom = new JSDOM('', { url: 'https://class.example.test/?course=course' })
  t.after(() => dom.window.close())
  Object.assign(globalThis, { window: dom.window })
  Object.assign(window, { __TLDA_CONFIG__: { database: { http: window.location.origin }, store: {} } })
  const accounts = await import('../src/classroom/classroomToken')
  const ada = { id: 'student:ada', displayName: 'Ada', token: 'ada-test' }
  const grace = { id: 'student:grace', displayName: 'Grace', token: 'grace-test' }
  const key = 'tlda-classroom-token:course'
  window.localStorage.setItem(key, ada.token)
  window.localStorage.setItem('tlda-classroom-token:other', 'other-test')
  accounts.rememberClassroomToken('course', ada.token, ada)
  accounts.rememberClassroomToken('course', grace.token, grace)
  assert.equal(accounts.readClassroomToken(), grace.token)
  assert.match(window.localStorage.getItem(key) || '', /ada-test/, 'the second sign-in must retain the previous credential')
  assert.deepEqual(accounts.rememberedClassroomAccounts('course'), [ada, grace])
  accounts.selectClassroomAccount('course', ada.id, ada.token)
  assert.equal(readClassroomTokenFrom('', 'course', key => window.localStorage.getItem(key)), ada.token)
  accounts.signOutClassroomAccount('course', ada.id)
  assert.equal(accounts.readClassroomToken(), null)
  assert.deepEqual(accounts.rememberedClassroomAccounts('course'), [grace])
  assert.equal(accounts.readClassroomToken('other'), 'other-test')
  assert.equal(readClassroomTokenFrom('?classroomToken=explicit', 'course', key => window.localStorage.getItem(key)), 'explicit')
})

test('a page opens on the canvas of whoever is signed in here, before the server says who that is', async t => {
  const dom = new JSDOM('', { url: 'https://class.example.test/?course=course' })
  t.after(() => dom.window.close())
  Object.assign(globalThis, { window: dom.window })
  Object.assign(window, { __TLDA_CONFIG__: { database: { http: window.location.origin }, store: {} } })
  const accounts = await import('../src/classroom/classroomToken')
  assert.equal(accounts.rememberedClassroomReader('course'), null)
  window.localStorage.setItem('tlda-classroom-token:course', 'a token from before accounts')
  assert.equal(accounts.rememberedClassroomReader('course'), null)
  accounts.rememberClassroomToken('course', 'ada-test', { id: 'student:ada', displayName: 'Ada' })
  assert.equal(accounts.rememberedClassroomReader('course'), 'ada')
  assert.equal(accounts.rememberedClassroomReader('other'), null)
  accounts.selectClassroomAccount('course', 'instructor:lee', null)
  assert.equal(accounts.rememberedClassroomReader('course'), 'lee')
  accounts.forgetClassroomToken('course')
  assert.equal(accounts.rememberedClassroomReader('course'), null, 'a refused sign-in opens nobody\'s canvas')
})
