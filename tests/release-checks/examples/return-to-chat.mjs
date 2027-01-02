// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/return-to-chat.mjs
import assert from 'node:assert/strict'
import { createDocument, drawChats } from './app-copy.mjs'
import { HELPER, OTHER_HELPER, READER } from './people.mjs'
import { installRecorder, judge } from './reader.mjs'

export default async function check({ page, screen, copy, origin, people, shot, save }) {
  const errors = []
  const results = { screen, errors }
  page.on('pageerror', error => errors.push(error.message))
  const press = item => screen === 'laptop' ? item.click() : item.tap()
  const href = origin + '/?pw=1&name=reader'
  const chat = page.locator('.index-top-chat .fleet-chat-shape--roomy:visible').first()
  const field = chat.locator('textarea:visible').last()
  const addressed = async name => {
    await chat.locator('textarea[placeholder="Message ' + name + '"]').waitFor({ timeout: 25_000 })
    return field.inputValue()
  }
  const pick = async name => {
    await press(chat.locator('.conv-picker-trigger'))
    if (name === HELPER.name) await press(chat.getByRole('button', { name: 'Friends', exact: true }))
    await press(chat.getByRole('menuitemradio', { name, exact: true }))
    await chat.locator('.conv-agent-popover').waitFor({ state: 'hidden' })
  }
  await createDocument(copy.origin, 'orchard')
  await drawChats(copy.origin, READER.id, 'roomy')
  await people.readerSays('How tall are the trees?')
  const second = await people.addAgent('planter')
  for (let i = 0; i < 36; ++i) await second.says(READER.name)
  try {
    await page.goto(href)
    await addressed(HELPER.name)
    await field.fill('Keep these figures for the gardener')
    await pick(second.name)
    assert.equal(await addressed(second.name), '')
    await page.evaluate(installRecorder)
    await page.waitForFunction(() => window.__painted.visibleMarks().length > 0)
    await page.waitForTimeout(600)
    const log = chat.locator('.fleet-chat-log-anchored')
    if (screen === 'laptop') {
      await log.hover()
      await page.mouse.wheel(0, -430)
    } else await page.evaluate(() => window.__painted.finger(-430))
    await page.waitForTimeout(800)
    const at = await page.evaluate(() => {
      const panel = window.__painted.panel()
      if (panel.hasAttribute('data-chat-tail-pinned')) return null
      return window.__painted.visibleMarks().find(m => m.top > 80 && m.top < panel.clientHeight * 0.8)
    })
    assert.ok(at, 'A passage above the tail must be visible before leaving')
    results.before = at
    await shot('before')
    await page.goto('about:blank')
    const mail = await people.otherWorks({ said: 'New honey.', wrote: 'Counted the hives.', ran: 'ls' })
    await page.addInitScript(`if (location.origin === ${JSON.stringify(new URL(origin).origin)}) {
      (${installRecorder.toString()})()
      window.__painted.start(${JSON.stringify(at.mark)})
    }`)
    await page.goto(href)
    assert.equal(await addressed(second.name), '')
    await page.waitForFunction(mark => window.__painted.position(mark) != null, at.mark)
    await page.waitForTimeout(1500)
    const frames = await page.evaluate(() => window.__painted.stop())
    save('frames.json', frames)
    const first = frames.findIndex(f => f.panel && f.top !== null)
    assert.ok(first >= 0)
    results.reopened = judge(frames.slice(first), { restingGap: 40 })
    results.after = await page.evaluate(mark => window.__painted.position(mark), at.mark)
    await shot('returned')
    assert.ok(results.after != null && Math.abs(results.after - at.top) < 1, JSON.stringify(results))
    assert.deepEqual(results.reopened.problems, [])
    await page.goto(href + '&message=' + mail)
    await chat.locator('[data-msg-id="' + mail + '"]').getByText('New honey.', { exact: false }).first().waitFor()
    await addressed(OTHER_HELPER.name)
    await page.goto(href)
    assert.equal(await addressed(second.name), '')
    await pick(HELPER.name)
    assert.equal(await addressed(HELPER.name), 'Keep these figures for the gardener')
    assert.deepEqual(errors, [])
  } finally { save('return.json', results) }
}
