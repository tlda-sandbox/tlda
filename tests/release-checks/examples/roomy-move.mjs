// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/roomy-move.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createProject, drawChats, saveSettings } from './app-copy.mjs'
import { READER } from './people.mjs'
import { placePanel, SCREENS } from './reader.mjs'

// Open Move from a paper before the server has returned the project names.
// The machine's reply and the names arrive independently.
export default async function check({ page, copy, people, screen, url, shot }) {
  const press = el => screen === 'laptop' ? el.click() : el.tap()
  await createProject(copy.origin, {
    name: 'article', title: 'Article', files: [['paper.md', readFileSync(copy.appDir + '/paper/paper.md', 'utf8')]],
  })
  await drawChats(copy.origin, READER.id, 'roomy')
  await saveSettings(copy.origin, READER.id, { 'conversational-tlda-trial': true })
  const contacts = []
  for (let i = 0; i < 24; ++i) {
    const agent = await people.addAgent('farmer-' + i)
    await agent.says(READER.name)
    contacts.push(agent.name)
  }
  // Put the correspondents outside the unread rail's last 60 messages.
  for (let i = 0; i < 60; ++i) await people.helperSays(people.passage(1).text)
  await people.helperSays('The beds are planted.')
  let sendContacts
  await page.routeWebSocket(/\/ws\/fleet/, socket => {
    const server = socket.connectToServer()
    const held = new Set()
    socket.onMessage(message => {
      const request = JSON.parse(String(message))
      if (request.type === 'agent-contacts') held.add(request.id)
      server.send(message)
    })
    server.onMessage(message => {
      if (held.delete(JSON.parse(String(message)).id)) sendContacts = () => socket.send(message)
      else socket.send(message)
    })
  })
  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'paper-move')
    localStorage.setItem('fleet-hud-expanded', '1')
  })
  await page.goto(url)
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
  const panel = { ...SCREENS[screen].panel }
  if (screen === 'iphone') {
    panel.w = page.viewportSize().width - panel.x * 2
    panel.h = 550
  }
  await placePanel(page, { panel, mode: 'quiet', mine: 'paper-move' })
  const chat = page.locator('.fleet-chat-shape--roomy:visible').first()
  await chat.getByText('The beds are planted.', { exact: false }).first().waitFor({ timeout: 45_000 })
  const menu = chat.locator('.conv-agent-popover')
  const rows = menu.locator('.fleet-unread-rail-project')
  const positions = () => rows.evaluateAll(nodes => nodes.map(el => [el.firstElementChild.textContent, el.getBoundingClientRect().top]))
  const pending = Promise.withResolvers()
  let claimedEmpty
  let requests = 0
  await page.route('**/api/projects', async route => {
    requests++
    await pending.promise
    await route.continue()
  })
  try {
    await press(chat.locator('.conv-picker-trigger'))
    const names = () => menu.locator('.conv-contact-name').evaluateAll(nodes =>
      nodes.map(el => [el.getAttribute('aria-label'), el.getBoundingClientRect().top]))
    for (let i = 0; i < 100 && !sendContacts; ++i) await page.waitForTimeout(100)
    assert.ok(sendContacts, 'No recent correspondents reply to hold')
    const before = await names()
    const missing = contacts.filter(name => !before.some(([shown]) => name === shown))
    assert.ok(before.length && missing.length, 'The first list needs both visible and missing contacts')
    sendContacts()
    for (const name of missing) {
      await menu.getByRole('menuitemradio', { name, exact: true }).waitFor({ timeout: 12000 })
    }
    const after = await names()
    assert.deepEqual(after.slice(0, before.length), before)
    assert.equal(new Set(after.map(([name]) => name)).size, after.length)
    console.log(screen, before.length, 'contacts stayed in place,', missing.length, 'arrived late')
    await shot('contacts')
    await press(menu.getByRole('button', { name: 'Move to project' }))
    await menu.locator('.fleet-move-heading').waitFor()
    await page.waitForTimeout(700)
    assert.ok(requests > 0)
    assert.equal(await rows.count(), 0)
    claimedEmpty = await menu.getByText('No other projects available').isVisible()
    await shot('waiting')
  } finally { pending.resolve() }
  await rows.filter({ hasText: 'Article' }).waitFor({ timeout: 12000 })
  assert.equal(claimedEmpty, false, 'The picker reported an empty list before the reply arrived')
  const first = await positions()
  assert.deepEqual(first.map(([name]) => name), ['Article', 'Garden notes'])
  await page.waitForTimeout(800)
  assert.deepEqual(await positions(), first)
  await shot('projects')
  await press(menu.getByText('Cancel', { exact: true }))
  await menu.getByRole('button', { name: 'Move to project' }).waitFor()
}
