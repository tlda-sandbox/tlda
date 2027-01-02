// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/roomy-drops.mjs
// Only the two agents registered by this private copy receive messages.
import assert from 'node:assert/strict'
import { createDocument, drawChats, saveSettings } from './app-copy.mjs'
import { HELPER, OTHER_HELPER, READER } from './people.mjs'
import { dragToCanvas, placePanel, SCREENS } from './reader.mjs'

export default async function check({ page, copy, people, screen, origin, url, shot, save }) {
  const errors = []
  const results = { errors }
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(12_000)
  const press = el => screen === 'laptop' ? el.click() : el.tap()
  const mode = screen === 'laptop' ? 'mouse' : page.context().browser().browserType().name() === 'chromium' ? 'chromium-touch' : 'touch'
  await page.addInitScript(appOrigin => {
    if (location.origin !== appOrigin) return
    localStorage.setItem('tlda-device-id', 'check-drops')
    localStorage.setItem('fleet-hud-expanded', '1')
  }, new URL(origin).origin)
  await createDocument(copy.origin, 'orchard')
  await drawChats(copy.origin, READER.id, 'roomy')
  await saveSettings(copy.origin, READER.id, { 'conversational-tlda-trial': true })
  await people.otherWorks({ said: 'The bees are quiet.', wrote: 'Checked the bees.', ran: 'ls' })
  for (const where of ['paper', 'index']) {
    const start = await people.helperSays('The beds are planted.')
    const words = 'Orchard count from the ' + where
    const seen = results[where] = {}
    try {
      await page.goto(where === 'paper' ? url : origin + '/?pw=1&name=reader')
      if (where === 'paper') {
        await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
        // Leave room for the paper's floating controls on a narrow phone.
        const panel = { ...SCREENS[screen].panel }
        if (screen === 'iphone') {
          panel.w = page.viewportSize().width - panel.x * 2
          panel.h = 550
        }
        assert.ok(await placePanel(page, { panel, mode: 'quiet', mine: 'check-drops' }))
      }
      const chat = page.locator('.fleet-chat-shape--roomy:visible').first()
      await chat.getByText('The beds are planted.', { exact: false }).first().waitFor({ timeout: 45_000 })
      const composer = chat.locator('textarea:visible').last()
      const menu = chat.locator('.conv-agent-popover')
      const name = menu.locator('.conv-contact-name').getByText(OTHER_HELPER.name, { exact: true })
      const open = async () => {
        if (!await menu.isVisible()) await press(chat.locator('.conv-picker-trigger'))
        await name.waitFor()
      }
      await composer.fill(words)
      await open()
      const field = await composer.boundingBox()
      await dragToCanvas(page, name, [field.x + field.width / 2, field.y + field.height / 2], mode)
      await chat.locator('.fleet-filter-mode-overlay').waitFor({ state: 'hidden' })
      seen.text = await composer.inputValue()
      seen.recipient = await composer.getAttribute('placeholder')
      await shot(where + '-text')
      await open()
      const body = await chat.locator('.fleet-chat-body').boundingBox()
      const outside = [body.x + body.width - 12, body.y + body.height / 4]
      await dragToCanvas(page, name, outside, mode, async move => {
        const send = chat.locator('.fleet-filter-send-zone')
        await send.waitFor()
        const box = await send.boundingBox()
        const point = [box.x + box.width / 2, box.y + box.height / 2]
        await move(point)
        await page.waitForTimeout(200)
        seen.zone = await send.evaluate((el, [x, y]) => ({
          visible: el.contains(document.elementFromPoint(x, y)), text: el.innerText,
        }), point)
        await shot(where + '-send')
      })
      if (await menu.isVisible()) await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'hidden' })
      assert.equal(await composer.inputValue(), words)
      await press(chat.locator('.conv-send-btn'))
      for (let i = 0; i < 40 && !(await people.storedFromReader(words)).length; ++i) await page.waitForTimeout(100)
      const end = await people.helperSays('Thanks for counting.')
      const response = await fetch(copy.origin + '/api/events/range?type=chat&start=' + start + '&end=' + end)
      const { events } = await response.json()
      seen.sent = events.filter(event => event.from === READER.id && event.text === words).map(event => event.recipients.sort())
      await shot(where + '-after')
    } catch (error) {
      errors.push(where + ': ' + error.message)
      await shot(where + '-failed')
    } finally {
      console.log(screen, where, JSON.stringify(seen))
      save('drops.json', results)
      await page.goto('about:blank')
    }
  }
  assert.deepEqual(errors, [])
  for (const where of ['paper', 'index']) {
    const seen = results[where]
    assert.equal(seen.text, 'Orchard count from the ' + where)
    assert.equal(seen.recipient, 'Message ' + HELPER.name)
    assert.ok(seen.zone.visible)
    assert.deepEqual(seen.sent, [[HELPER.id, OTHER_HELPER.id].sort()])
  }
}
