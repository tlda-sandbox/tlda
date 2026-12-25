import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import ts from 'typescript'

// SendHint as it ships, compiled out of the chat panel's source. The chat panel
// itself needs a tldraw editor and a server to mount.
function sendHintSource() {
  const file = new URL('../src/shapes/FleetChatShape.tsx', import.meta.url)
  const text = readFileSync(file, 'utf8')
  const source = ts.createSourceFile('FleetChatShape.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const names = new Set(['SendHint', 'computeInterruptDragTier', 'INTERRUPT_TIER_LABEL', 'KILL_PULL_MIN', 'KILL_PAST_TOP_MIN'])
  const parts = source.statements.filter(s => names.has(s.name?.text)
    || (ts.isVariableStatement(s) && s.declarationList.declarations.some(d => names.has(d.name.text))))
  assert.equal(parts.length, names.size, 'every part of the send button was found')
  return ts.transpileModule(parts.map(s => s.getText().replace(/^export /, '')).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.React },
  }).outputText
}

async function composer(t) {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true })
  const { window } = dom
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const React = (await import('react')).default
  const { createRoot } = await import('react-dom/client')
  const log = []
  const deps = {
    React, useState: React.useState, useRef: React.useRef, useCallback: React.useCallback, useEffect: React.useEffect,
    getComputedStyle: window.getComputedStyle.bind(window), document: window.document, performance,
    stopEventPropagation: e => e.stopPropagation(), sendTapLog: message => log.push(message),
    composerMicAppearance: () => ({ label: 'Mic', ariaPressed: false, slashed: false }),
    VoiceMicGlyph: () => null, PrettyName: ({ prettyName }) => prettyName,
  }
  const SendHint = new Function(...Object.keys(deps), `${sendHintSource()}\nreturn SendHint`)(...Object.values(deps))
  const sent = [], tiers = []
  let mic = 0
  function Harness() {
    const inputRef = React.useRef(null)
    return React.createElement('div', null,
      React.createElement('textarea', { ref: inputRef, defaultValue: 'hello' }),
      React.createElement(SendHint, { sendTargets: ['someone'], inputRef, recording: false,
        onToggleMic: () => { mic++ }, onSubmit: () => sent.push(inputRef.current.value), onInterruptTier: tier => tiers.push(tier) }))
  }
  const root = createRoot(window.document.getElementById('root'))
  await React.act(async () => root.render(React.createElement(Harness)))
  t.after(async () => { await React.act(async () => root.unmount()); window.close() })
  const button = { send: window.document.querySelector('.fleet-chat-send-hint'), mic: window.document.querySelector('.fleet-composer-mic-toggle') }
  // Pointers the browser still considers down on each button.
  const captured = { send: new Set(), mic: new Set() }
  for (const name of ['send', 'mic']) Object.assign(button[name], {
    setPointerCapture: id => captured[name].add(id), hasPointerCapture: id => captured[name].has(id),
  })
  const fire = (name, type, pointerId, { pointerType = 'touch', isPrimary = true, y = 0 } = {}) => React.act(async () => {
    if (type !== 'pointerdown') captured[name].delete(pointerId)
    button[name].dispatchEvent(Object.assign(new window.MouseEvent(type, { bubbles: true, clientX: 5, clientY: y, button: 0 }),
      { pointerId, pointerType, isPrimary }))
  })
  // The browser ended this touch without telling the button.
  const lose = (name, pointerId) => captured[name].delete(pointerId)
  return { fire, lose, sent, tiers, log, mic: () => mic }
}

test('a tap sends once after an earlier touch ended without the button hearing', async t => {
  const { fire, lose, sent } = await composer(t)
  await fire('send', 'pointerdown', 1)
  lose('send', 1)
  await fire('send', 'pointerdown', 2)
  await fire('send', 'pointerup', 2)
  assert.deepEqual(sent, ['hello'])
  await fire('send', 'pointerup', 1)
  assert.deepEqual(sent, ['hello'], 'the old touch ending late sends nothing more')
  await fire('send', 'pointerdown', 3)
  await fire('send', 'pointerup', 3)
  assert.equal(sent.length, 2, 'and the next tap still works')
})

test('a tap of the other kind sends when the earlier pointer is no longer down', async t => {
  const { fire, lose, sent } = await composer(t)
  await fire('send', 'pointerdown', 1, { pointerType: 'pen' })
  lose('send', 1)
  await fire('send', 'pointerdown', 2)
  await fire('send', 'pointerup', 2)
  assert.deepEqual(sent, ['hello'])
})

test('a pen that is still down keeps its press when a finger lands on either button', async t => {
  for (const finger of ['send', 'mic']) {
    const { fire, sent, mic } = await composer(t)
    await fire('send', 'pointerdown', 1, { pointerType: 'pen' })
    await fire(finger, 'pointerdown', 2)
    await fire(finger, 'pointerup', 2)
    assert.equal(sent.length + mic(), 0, `the finger on ${finger} does nothing`)
    await fire('send', 'pointerup', 1, { pointerType: 'pen' })
    assert.deepEqual(sent, ['hello'], `the pen's press still sends after a finger on ${finger}`)
  }
})

test('a second finger does not take over a held press', async t => {
  const { fire, sent } = await composer(t)
  await fire('send', 'pointerdown', 1)
  await fire('send', 'pointerdown', 2, { isPrimary: false })
  await fire('send', 'pointerup', 2, { isPrimary: false })
  assert.deepEqual(sent, [])
  await fire('send', 'pointerup', 1)
  assert.deepEqual(sent, ['hello'])
})
