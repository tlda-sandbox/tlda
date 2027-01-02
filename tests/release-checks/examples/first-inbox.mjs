// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/first-inbox.mjs
import assert from 'node:assert/strict'
import { createDocument, drawChats } from './app-copy.mjs'
import { HELPER, READER } from './people.mjs'

// Open before the first tasks and earlier unread chats arrive. Only delay
// replies from the private server, leaving their contents untouched.
export default async function check({ page, screen, copy, origin, people, save, shot }) {
  const press = item => screen === 'laptop' ? item.click() : item.tap()
  const results = { screen, filters: [], errors: [] }
  page.on('pageerror', e => results.errors.push(e.message))
  await createDocument(copy.origin, 'orchard')
  await drawChats(copy.origin, READER.id, 'roomy')
  const old = []
  for (let i = 0; i < 24; ++i) {
    const contact = await people.addAgent('farmer-' + i)
    await contact.says(READER.name)
    old.push(contact.name)
  }
  for (let i = 0; i < 201; ++i) await people.helperSays(people.passage(1).text)
  assert.ok(await people.wakeNotice())
  await people.delegate('Inspect orchard paths', 'Count the gates.', READER.id)
  await people.readerSays('Where are the trees?')
  const held = new Map(['tasks-page', 'agent-contacts'].map(type => [type, {}]))
  await page.routeWebSocket(/\/ws\/fleet/, socket => {
    const server = socket.connectToServer()
    const replies = new Map()
    socket.onMessage(message => {
      const request = JSON.parse(String(message))
      if (held.has(request.type) && request.order !== 'friends') replies.set(request.id, request.type)
      if (request.type === 'subscribe-filter') results.filters.push(request.filter)
      server.send(message)
    })
    server.onMessage(message => {
      const id = JSON.parse(String(message)).id
      const pending = held.get(replies.get(id))
      if (pending && !pending.release) pending.release = () => socket.send(message)
      else socket.send(message)
    })
  })
  const deliver = async type => {
    for (let i = 0; i < 100 && !held.get(type).release; ++i) await page.waitForTimeout(100)
    const { release } = held.get(type)
    assert.ok(release, 'No reply from the private server for ' + type)
    held.delete(type)
    release()
  }
  const chat = page.locator('.index-top-chat .fleet-chat-shape').first()
  const menu = chat.locator('.conv-agent-popover')
  const names = () => menu.locator('.conv-contact-name').evaluateAll(nodes => nodes.map(node => ({
    name: node.getAttribute('aria-label'), top: node.getBoundingClientRect().top,
  })))
  try {
    await page.goto(origin + '/?pw=1&name=reader')
    await chat.locator('textarea[placeholder="Message ' + HELPER.name + '"]').waitFor({ timeout: 45000 })
    if (!await menu.isVisible()) await press(chat.locator('.conv-picker-trigger'))
    const find = menu.locator('input')
    const top = await find.boundingBox()
    await find.fill('orchard paths')
    const task = menu.locator('.fleet-inbox-task').filter({ hasText: 'Inspect orchard paths' })
    assert.equal(await task.count(), 0)
    await deliver('tasks-page')
    await task.waitFor()
    assert.deepEqual(await find.boundingBox(), top)
    await find.fill('')
    const notice = menu.locator('.conv-contact').filter({ hasText: 'wake completed' })
    results.before = await names()
    const absent = old.filter(name => !results.before.some(row => row.name === name))
    assert.ok(absent.length, 'At least one correspondent must need the older page')
    await deliver('agent-contacts')
    await notice.waitFor()
    for (const name of absent) await menu.getByRole('menuitemradio', { name, exact: true }).waitFor()
    results.after = await names()
    assert.deepEqual(results.after.slice(0, results.before.length), results.before)
    assert.equal(new Set(results.after.map(row => row.name)).size, results.after.length)
    await shot('first-open')
    results.filters.length = 0
    await press(notice.locator('.conv-contact-name'))
    await chat.locator('.fleet-chat-log').getByText('wake completed', { exact: false }).first().waitFor()
    const labels = results.filters.flat(2).map(term => term[1])
    assert.ok(labels.includes('fleet:tlda') && !labels.includes('tlda'), JSON.stringify(results.filters))
    assert.deepEqual(results.errors, [])
    await shot('notice')
  } finally { save('first.json', results) }
}
