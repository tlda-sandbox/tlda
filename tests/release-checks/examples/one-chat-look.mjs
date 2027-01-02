// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/one-chat-look.mjs
import assert from 'node:assert/strict'
import { createDocument, drawChats } from './app-copy.mjs'
import { OTHER_HELPER, READER } from './people.mjs'
import { dragToCanvas, placePanel, SCREENS } from './reader.mjs'

export default async function check({ page, context, browser, screen, origin, url, copy, people, shot, save }) {
  const mine = 'checks-look-' + screen
  const results = { screen, errors: [] }
  const tap = loc => screen === 'laptop' ? loc.click() : loc.tap()
  await createDocument(copy.origin, 'apple-trees')
  await drawChats(copy.origin, READER.id, 'compact')
  await people.otherWorks({ said: 'The bees are quiet.', wrote: 'Checked the hives.', ran: 'ls' })
  await people.helperSays('The trees were planted last year.')
  const front = origin + '/?pw=1&name=reader'
  if (screen === 'iphone') await page.setViewportSize({ width: 375, height: 812 })
  if (screen === 'laptop') await page.setViewportSize({ width: 2336, height: 1501 })
  const setup = p => {
    p.setDefaultTimeout(15000)
    p.on('pageerror', e => results.errors.push({ url: p.url(), error: e.message, stack: e.stack }))
  }
  setup(page)
  await page.addInitScript(id => {
    if (location.protocol === 'about:') return
    localStorage.setItem('tlda-device-id', id)
    localStorage.setItem('fleet-hud-expanded', '1')
  }, mine)
  const indexChat = p => p.locator('.index-top-chat .fleet-chat-shape:visible').first()
  const checkLook = async (chat, look) => {
    await chat.locator('textarea:visible').last().waitFor({ timeout: 45000 })
    assert.equal(await chat.evaluate(el => el.classList.contains('fleet-chat-shape--roomy')), look === 'Roomy')
    assert.equal(await chat.locator('.conv-picker-trigger').count(), look === 'Roomy' ? 1 : 0)
  }
  const choose = async (p, look) => {
    await tap(p.locator('.phone-toc-btn').first())
    await p.locator('.doc-panel-open').first().waitFor()
    const option = p.locator('[aria-label="Chats"] button', { hasText: look })
    if (!await option.isVisible()) await tap(p.getByText('Appearance', { exact: true }).first())
    await tap(option)
    assert.equal(await option.getAttribute('aria-pressed'), 'true')
    assert.equal(await p.locator('[aria-label="Chat view"]').count(), 0)
    assert.equal(await p.getByText('Conversational index chat', { exact: true }).count(), 0)
    if (screen === 'laptop') await p.mouse.click(6, 300)
    else await p.touchscreen.tap(6, 300)
    await p.locator('.doc-panel-open').first().waitFor({ state: 'hidden' })
  }
  let reopened
  try {
    await page.goto(front)
    const first = indexChat(page)
    await first.getByText('The trees were planted last year.', { exact: false }).first().waitFor({ timeout: 45000 })
    await checkLook(first, 'Compact')
    const draft = first.locator('textarea:visible').last()
    await draft.fill('Count the blossoms')
    await choose(page, 'Roomy')
    await checkLook(first, 'Roomy')
    assert.equal(await draft.inputValue(), 'Count the blossoms')
    await tap(first.locator('.conv-picker-trigger'))
    await tap(first.getByRole('menuitemradio', { name: OTHER_HELPER.name, exact: true }))
    await first.getByText('The bees are quiet.', { exact: false }).first().waitFor()
    await checkLook(first, 'Roomy')
    await shot('switched')
    await page.goto(url)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60000 })
    if (screen !== 'iphone') {
      const width = screen === 'laptop' ? 750 : 440
      await placePanel(page, { panel: { x: 80, y: 100, w: width, h: 530 }, mode: 'normal', mine })
      const firstId = await page.evaluate(() => window.__checksPanel.id)
      const chat = id => page.locator('.fleet-hud [data-shape-id="' + id + '"] .fleet-chat-shape:visible').first()
      const original = chat(firstId)
      await checkLook(original, 'Roomy')
      await page.evaluate(() => {
        const editor = window.__tldraw_editor__
        const panel = editor.getShape(window.__checksPanel.id)
        editor.createShape({ id: 'shape:next-chat', type: 'fleet-chat',
          x: panel.x + panel.props.w + 80, y: panel.y + 60,
          props: { ...panel.props, h: 420, filter: [[['dm', 'beekeeper']]] } })
      })
      const second = chat('shape:next-chat')
      await checkLook(second, 'Roomy')
      await second.getByText('The bees are quiet.', { exact: false }).first().waitFor()
      const a = await original.boundingBox()
      const b = await second.boundingBox()
      // Use the layout button to start a move in the visible HUD.
      if (screen === 'laptop') {
        await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
        await page.mouse.move(b.x + b.width - 28, b.y + b.height / 2, { steps: 12 })
      } else await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2)
      await page.waitForTimeout(900)
      await tap(page.locator('[data-fleet-chrome-owner="shape:next-chat"] .fleet-layout-btn'))
      await page.waitForFunction(() => window.__tldraw_editor__.getSelectedShapeIds().includes('shape:next-chat'))
      await dragToCanvas(page, second, [a.x + a.width + 10 + b.width / 2, a.y + b.height / 2], 'mouse')
      await page.keyboard.press('Escape')
      await page.waitForTimeout(500)
      const after = await second.boundingBox()
      results.snap = { a, b, after }
      await shot('snapped')
      assert.ok(Math.abs(a.height - b.height) > 60 && Math.abs(a.height - after.height) < 2, JSON.stringify(results.snap))
      assert.ok(Math.abs(after.x - a.x - a.width - 10) < 2, JSON.stringify(results.snap))
      await checkLook(original, 'Roomy')
      await checkLook(second, 'Roomy')
    } else {
      await checkLook(page.locator('.fleet-chat-shape:visible').first(), 'Roomy')
    }
    const storageState = await context.storageState()
    await page.goto('about:blank')
    // A new engine process gets the same device's persisted browser data.
    reopened = await browser.browserType().launch()
    const next = await reopened.newContext({ ...SCREENS[screen].context, viewport: page.viewportSize(), storageState })
    const p = await next.newPage()
    setup(p)
    await p.goto(front)
    await checkLook(indexChat(p), 'Roomy')
    await choose(p, 'Compact')
    await checkLook(indexChat(p), 'Compact')
    await p.goto(url)
    await p.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60000 })
    await checkLook(p.locator('.fleet-chat-shape:visible').first(), 'Compact')
    assert.equal(await p.locator('.fleet-chat-shape--roomy:visible').count(), 0)
    assert.deepEqual(results.errors, [])
  } finally { await reopened?.close(); save('appearance.json', results) }
}
