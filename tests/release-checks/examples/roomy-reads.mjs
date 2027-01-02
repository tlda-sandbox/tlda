// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/roomy-reads.mjs
import assert from 'node:assert/strict'
import { createDocument, drawChats } from './app-copy.mjs'
import { HELPER, OTHER_HELPER, READER } from './people.mjs'
import { installRecorder, Reader, SCREENS } from './reader.mjs'

export default async function check({ page, browser, screen, copy, origin, people, shot, save }) {
  const result = { screen, receipts: [], attempts: [], errors: [], expected: {} }
  const press = el => screen === 'laptop' ? el.click() : el.tap()
  const href = origin + '/?pw=1&name=reader'
  const chat = p => p.locator('.index-top-chat .fleet-chat-shape--roomy').first()
  const addressed = (p, name) => chat(p).locator('textarea[placeholder="Message ' + name + '"]').waitFor({ timeout: 45_000 })
  const trigger = p => chat(p).locator('.conv-picker-trigger')
  const menu = p => chat(p).locator('.conv-agent-popover')
  const pick = async (p, name) => {
    await trigger(p).click()
    await chat(p).getByRole('menuitemradio', { name, exact: true }).click()
    await addressed(p, name)
    await menu(p).waitFor({ state: 'hidden' })
  }
  page.setDefaultTimeout(12_000)
  page.on('pageerror', e => result.errors.push(e.message))
  // Observe the real server's acknowledgement, not just a browser's request.
  page.on('websocket', socket => {
    if (!socket.url().includes('/ws/fleet')) return
    socket.on('framesent', ({ payload }) => {
      const m = JSON.parse(String(payload))
      if (m.type === 'mark-event-read' && m.agent === READER.id) result.attempts.push(Number(m.event_id))
    })
    socket.on('framereceived', ({ payload }) => {
      const m = JSON.parse(String(payload))
      if (m.event === 'read-receipt' && m.data?.agent === READER.id) result.receipts.push(...m.data.event_ids.map(Number))
    })
  })
  const seen = async id => {
    for (let i = 0; i < 80 && !result.receipts.includes(id); i++) await page.waitForTimeout(100)
    result.foreground = await page.evaluate(() => [document.visibilityState, document.hasFocus()])
    assert.ok(result.receipts.includes(id), 'No receipt for ' + id + ' in ' + JSON.stringify(result))
  }
  const unseen = id => {
    assert.ok(!result.attempts.includes(id) && !result.receipts.includes(id), 'Never exposed ' + id + ' in ' + JSON.stringify(result))
  }
  const ids = result.expected
  // With just one document the app opens it directly, bypassing the Inbox.
  await createDocument(copy.origin, 'orchard')
  await drawChats(copy.origin, READER.id, 'roomy')
  await people.delegate('Check the orchard', 'How are the trees?', READER.id)
  ids.unopened = await people.otherWorks({ said: 'The bees are quiet.', wrote: 'Counted the hives.', ran: 'ls' })
  ids.older = await people.helperSays('The first tree was planted last year.')
  for (let i = 0; i < 24; ++i) await people.helperSays(people.passage(3).text)
  await people.readerSays('How tall are they now?')
  ids.initial = await people.helperSays('Three feet now.')
  const other = await browser.newContext(SCREENS[screen === 'ipad' ? 'iphone' : screen === 'iphone' ? 'ipad' : 'laptop'].context)
  try {
    await page.goto(href)
    await addressed(page, HELPER.name)
    await seen(ids.initial)
    unseen(ids.older)
    unseen(ids.unopened)
    await shot('initial')
    for (const line of ['The soil is dry.', 'It will rain tomorrow.', 'The buds have opened.']) {
      const id = await people.helperSays(line)
      await seen(id)
    }
    // Simulate a background tab without navigating away from the real chat.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    ids.hidden = await people.helperSays('The path needs weeding.')
    await chat(page).getByText('The path needs weeding.', { exact: false }).first().waitFor()
    await page.waitForTimeout(600)
    unseen(ids.hidden)
    await page.evaluate(() => {
      delete document.visibilityState
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await seen(ids.hidden)
    await press(trigger(page))
    await press(menu(page).getByRole('button', { name: 'Tasks', exact: true }))
    await press(menu(page).locator('.fleet-inbox-task').filter({ hasText: 'Check the orchard' }))
    const back = page.locator('.index-inbox-detail .fleet-inbox-back')
    await back.waitFor()
    ids.covered = await people.helperSays('The full count is ready.')
    await page.waitForTimeout(850)
    unseen(ids.covered)
    await press(back)
    if (await menu(page).isVisible()) {
      await page.keyboard.press('Escape')
      await menu(page).waitFor({ state: 'hidden' })
    }
    await seen(ids.covered)

    // Keep an independent browser's menu open as the other device reads.
    const second = await other.newPage()
    await second.goto(href)
    await addressed(second, HELPER.name)
    await second.bringToFront()
    await trigger(second).locator('.conv-unread-dot').waitFor()
    await trigger(second).click()
    const row = menu(second).getByRole('menuitemradio', { name: OTHER_HELPER.name, exact: true })
    const dot = row.locator('.conv-popover-unread-dot')
    await dot.waitFor()
    const top = (await row.boundingBox()).y
    await page.bringToFront()
    await pick(page, OTHER_HELPER.name)
    await seen(ids.unopened)
    await dot.waitFor({ state: 'hidden' })
    assert.equal((await row.boundingBox()).y, top)
    await trigger(second).locator('.conv-unread-dot').waitFor({ state: 'hidden' })
    await other.close()
    await page.bringToFront()
    const observer = await people.addAgent('planter')
    ids.betweenAgents = await observer.says(OTHER_HELPER.name)
    await page.waitForTimeout(500)
    unseen(ids.betweenAgents)
    assert.equal(await trigger(page).locator('.conv-unread-dot').count(), 0)

    const long = people.passagesOf(40, 3)
    ids.long = await people.helperSays(long.text)
    ids.last = await people.helperSays('That completes the count.')
    await trigger(page).locator('.conv-unread-dot').waitFor()
    await pick(page, HELPER.name)
    await seen(ids.last)
    unseen(ids.older)
    unseen(ids.long)
    const reader = Object.assign(new Reader(), { page, touch: screen !== 'laptop', screen })
    await page.evaluate(installRecorder)
    await reader.read(long.marks[0])
    await seen(ids.long)
    const log = chat(page).locator('.fleet-chat-log-anchored')
    const longBox = await log.locator('[data-msg-id="' + ids.long + '"]').first().boundingBox()
    assert.ok(longBox.y + longBox.height > page.viewportSize().height)
    ids.below = await people.helperSays('One more tree in the west bed.')
    await page.waitForTimeout(800)
    unseen(ids.below)
    await shot('long')
    const arrow = chat(page).locator('.conv-to-bottom')
    const button = await arrow.boundingBox()
    const box = await chat(page).boundingBox()
    assert.ok(Math.abs(button.x + button.width / 2 - box.x - box.width / 2) < 1)
    await press(arrow)
    await seen(ids.below)
    await page.goto('about:blank')
    ids.restored = await people.helperSays('The notebook is ready.')
    await page.goto(href)
    await addressed(page, HELPER.name)
    await seen(ids.restored)
    unseen(ids.older)
    assert.deepEqual(result.errors, [])
  } finally {
    save('reads.json', result)
    await other.close()
  }
}
