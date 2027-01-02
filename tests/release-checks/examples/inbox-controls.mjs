// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/inbox-controls.mjs
import assert from 'node:assert/strict'
import { drawChats } from './app-copy.mjs'
import { HELPER, READER } from './people.mjs'
import { dragToCanvas, Reader } from './reader.mjs'

export default async function check({ browser, origin, project, screen, copy, people, save }) {
  if (screen === 'iphone') return
  for (let i = 0; i < 25; i++) await people.helperSays(people.passage(3).text)
  const results = []
  // WebKit's browser driver supports tapping and mouse dragging. Use the
  // same tablet dimensions in Chromium for the whole touch drag as well.
  const profiles = screen === 'laptop' ? ['laptop', 'ipad'] : ['ipad']
  for (const profile of profiles) for (const look of ['roomy', 'compact']) {
    await drawChats(copy.origin, READER.id, look)
    const seat = profile + '-' + look
    const reader = await Reader.open({ browser, origin, project, screen: profile, seat, mode: 'quiet' })
    const { page } = reader
    const drag = reader.touch && browser.browserType().name() === 'chromium' ? 'chromium-touch' : 'mouse'
    const record = { look, profile, drag, errors: reader.pageErrors }
    results.push(record)
    try {
      // Selecting a panel can also mount a shape with the same ID on the
      // underlying canvas. Measure and drag the copy you can actually see.
      const panel = page.locator('.fleet-hud [data-shape-id="shape:checks-beside"] .fleet-inbox-shape:visible')
      const chat = page.locator('.fleet-hud .fleet-chat-shape:visible').first()
      assert.equal(await chat.evaluate(el => el.classList.contains('fleet-chat-shape--roomy')), look === 'roomy')
      await reader.scroll(-380)
      await reader.settle()
      const arrow = chat.locator('.fleet-go-bottom:visible')
      await arrow.waitFor()
      const button = await arrow.boundingBox()
      const bounds = await chat.boundingBox()
      record.arrowOffset = button.x + button.width / 2 - bounds.x - bounds.width / 2
      save(seat + '-arrow.png.base64', (await page.screenshot({ scale: 'css' })).toString('base64'))
      assert.ok(Math.abs(record.arrowOffset) < 1, JSON.stringify(record))
      const press = el => reader.touch ? el.tap() : el.click()
      await press(arrow)
      await reader.settle()
      assert.equal(await arrow.count(), 0)
      assert.ok(await page.evaluate(() => window.__painted.panel().hasAttribute('data-chat-tail-pinned')))
      await page.evaluate(() => {
        const editor = window.__tldraw_editor__
        const chat = editor.getShape(window.__checksPanel.id)
        const { userId, deviceId } = chat.props
        editor.createShape({ id: 'shape:checks-beside', type: 'fleet-inbox',
          x: chat.x + chat.props.w + 30, y: chat.y, props: { w: 420, h: 480, userId, deviceId } })
      })
      await press(panel.locator('.fleet-inbox-thread', { hasText: HELPER.name }).locator('.fleet-inbox-thread-preview-row').first())
      const open = panel.locator('.fleet-inbox-conv-panel .chat-line').first()
      await open.waitFor()
      await page.waitForTimeout(1100)
      const composer = panel.locator('.fleet-inbox-conv-panel textarea:visible').last()
      const draft = 'Did the rain reach the north bed?'
      await press(composer)
      await composer.fill(draft)
      assert.equal(await composer.inputValue(), draft)
      const before = record.before = await panel.boundingBox()
      const at = { x: before.x + before.width / 2, y: before.y + before.height / 2 }
      if (reader.touch) await page.touchscreen.tap(at.x, at.y)
      else {
        await page.mouse.move(at.x, at.y)
        await page.mouse.move(before.x + before.width - 28, at.y, { steps: 12 })
      }
      const layout = page.locator('[data-fleet-chrome-owner="shape:checks-beside"] .fleet-layout-btn')
      // Ignore the intentional second-tap guard while the buttons appear.
      await page.waitForTimeout(reader.touch ? 650 : 900)
      record.strip = await layout.evaluate(el => {
        const strip = el.parentElement
        const rect = el.getBoundingClientRect()
        return { opacity: getComputedStyle(strip).opacity,
          hit: el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
          tapped: [...document.querySelectorAll('[data-tapped]')].map(n => n.className) }
      })
      save(seat + '-before.png.base64', (await page.screenshot({ scale: 'css' })).toString('base64'))
      assert.ok(Number(record.strip.opacity) > 0 && record.strip.hit, JSON.stringify(record))
      await press(layout)
      await page.waitForFunction(() => window.__tldraw_editor__.getSelectedShapeIds().includes('shape:checks-beside'))
      record.selected = await panel.boundingBox()
      assert.ok(Math.abs(record.selected.y - before.y) < 1, JSON.stringify(record))
      await dragToCanvas(page, panel, [at.x + 70, at.y + 60], drag)
      await page.keyboard.press('Escape')
      await page.waitForTimeout(500)
      record.after = await panel.boundingBox()
      assert.ok(record.after.x - before.x > 30 && record.after.y - before.y > 30, JSON.stringify(record))
      assert.ok(await open.isVisible())
      assert.equal(await composer.inputValue(), draft)
      await press(composer)
      await composer.fill(draft + ' Which rows?')
      assert.equal(await composer.inputValue(), draft + ' Which rows?')
      assert.deepEqual(reader.pageErrors, [])
    } finally {
      save(seat + '.png.base64', (await page.screenshot({ scale: 'css' })).toString('base64'))
      save('controls.json', results)
      await reader.close()
    }
  }
}
