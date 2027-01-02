// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/roomy-picker.mjs --together 1
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createProject, drawChats, saveSettings } from './app-copy.mjs'
import { READER } from './people.mjs'
import { placePanel, SCREENS } from './reader.mjs'

export default async function check({ page, screen, copy, origin, people, shot }) {
  const press = el => screen === 'laptop' ? el.click({ timeout: 5000 }) : el.tap({ timeout: 5000 })
  const href = origin + '/?pw=1&name=reader'
  const chat = page.locator('.index-top-chat .fleet-chat-shape--roomy')
  const pick = chat => press(chat.getByRole('button', { name: 'Conversations' }))
  const list = chat => chat.locator('.conv-agent-list')
  const selected = chat => chat.locator('[aria-label="Show in this chat"] [aria-checked="true"]')
  const search = chat => chat.getByRole('searchbox', { name: 'Find by name' })
  const fit = async (panel, label) => {
    const dimensions = await panel.evaluate(root => {
      const menu = root.querySelector('.conv-agent-popover')
      const find = menu.querySelector('input')
      const field = find.getBoundingClientRect()
      const results = menu.querySelector('.conv-agent-list').getBoundingClientRect()
      const choices = menu.querySelector('[role="group"]')
      const group = choices.getBoundingClientRect()
      const bounds = menu.getBoundingClientRect()
      const composer = root.querySelector('.conv-composer-capsule').getBoundingClientRect()
      const { offsetTop, height } = window.visualViewport
      const hit = [field.top + 1, field.bottom - 1].every(y => document.elementFromPoint(field.left + field.width / 2, y) === find)
      const reachable = button => {
        const box = button.getBoundingClientRect()
        const y = box.top + box.height / 2
        return y >= offsetTop && y <= offsetTop + height && button.contains(document.elementFromPoint(box.left + box.width / 2, y))
      }
      return {
        hit, height: field.height, list: results.height, scroll: menu.scrollHeight - menu.clientHeight,
        result: reachable(menu.querySelector('.conv-agent-list button')),
        choices: [...choices.querySelectorAll('button')].filter(reachable).length,
        above: bounds.top - Math.max(offsetTop, root.getBoundingClientRect().top),
        below: Math.min(offsetTop + height, composer.top) - bounds.bottom,
        separate: field.bottom <= results.top && results.bottom <= group.top && group.bottom <= bounds.bottom,
      }
    })
    console.log(screen, label, JSON.stringify(dimensions))
    await shot(label)
    assert.ok(dimensions.hit && dimensions.height >= (screen === 'laptop' ? 32 : 44))
    assert.ok(dimensions.above >= -1 && dimensions.below >= -1)
    if (screen === 'iphone' && label === 'picker') assert.ok(dimensions.below <= 5, 'A long phone list uses the space down to the composer')
    assert.ok(dimensions.list >= 44 && dimensions.scroll <= 1 && dimensions.separate)
    assert.ok(dimensions.result && dimensions.choices === 3)
  }
  // As in the maximized-chat check, simulate the keyboard's resize and
  // pan. Headless WebKit has no system keyboard. Keep the layout unchanged.
  const typeOnShortScreen = async (panel, label) => {
    const field = search(panel)
    await press(field)
    assert.ok(await field.evaluate(el => el === document.activeElement))
    const keyboard = open => page.evaluate(({ open, top }) => {
      if (open) {
        Object.defineProperty(visualViewport, 'height', { value: 390, configurable: true })
        Object.defineProperty(visualViewport, 'offsetTop', { value: top, configurable: true })
      } else {
        delete visualViewport.height
        delete visualViewport.offsetTop
      }
      visualViewport.dispatchEvent(new Event('resize'))
      visualViewport.dispatchEvent(new Event('scroll'))
    }, { open, top: screen === 'ipad' ? 130 : 74 })
    try {
      await keyboard(true)
      await field.fill('Arbor')
      await list(panel).getByText('arborist', { exact: true }).waitFor()
      await fit(panel, label)
      await field.fill('')
    } finally {
      await keyboard(false)
    }
    await panel.locator('.conv-contact-name').nth(25).waitFor()
  }
  const checkScope = async (chat, scope) => {
    const add = chat.locator('.conv-add-btn')
    await press(add)
    const active = chat.locator('[aria-label="Traffic"] [aria-pressed="true"]')
    assert.equal(await active.innerText(), scope)
    await press(add)
  }
  const open = async mode => {
    if (mode) await saveSettings(copy.origin, READER.id, { 'fleet-chat-default-mode': mode })
    await page.goto(href)
    await chat.getByText('The beds are planted.', { exact: false }).first().waitFor({ timeout: 45000 })
  }
  // Each default is a first visit. Keep the person's other choices.
  const leaveFirstVisit = async () => {
    await page.evaluate(id => {
      const panels = JSON.parse(localStorage.getItem('fleet-panel-state') ?? '{}')
      delete panels[JSON.stringify(['index', id])]
      localStorage.setItem('fleet-panel-state', JSON.stringify(panels))
    }, READER.id)
    await page.goto('about:blank')
  }
  const startChat = async (label, scope) => {
    const response = page.waitForResponse(r => r.url().endsWith('/api/agents/mint') && r.request().method() === 'POST')
    await press(chat.getByRole('menuitem', { name: 'New Chat', exact: true }))
    const mint = await response
    assert.ok(mint.ok(), await mint.text())
    const { agent_id } = await mint.json()
    assert.ok(agent_id)
    const { name } = mint.request().postDataJSON()
    // The daemon on this private server answers the mint. Sign in the new
    // participant on that same seat so the chat has a real reply to show.
    const agent = await people.addAgent(name, agent_id)
    const reply = await agent.says(READER.name)
    await chat.locator('.conv-agent-popover').waitFor({ state: 'hidden' })
    await chat.locator(`[data-chat-item-key="${reply}"] .chat-line`).waitFor()
    await checkScope(chat, scope)
    await pick(chat)
    assert.ok((await selected(chat).innerText()).includes(label))
    console.log(screen, 'New Chat', label, scope)
    return reply
  }
  // A server with just one project opens it directly, skipping the front page.
  const project = await createProject(copy.origin, {
    name: 'article', title: 'Article', files: [['paper.md', readFileSync(copy.appDir + '/paper/paper.md', 'utf8')]],
  })
  await drawChats(copy.origin, READER.id, 'roomy')
  await saveSettings(copy.origin, READER.id, { 'conversational-tlda-trial': true })
  await people.otherWorks({ said: 'The bees are quiet.', wrote: 'I checked the frames.', ran: 'ls hives' })
  for (let i = 1; i <= 24; i++) {
    const contact = await people.addAgent('orchard-' + i)
    await contact.says(READER.name)
  }
  // This person has never written to the reader. Only a server search can find them.
  await people.addAgent('arborist')
  await people.readerSays('How are the beds?')
  await people.helperSays('The beds are planted.')
  if (screen === 'ipad') {
    await page.addInitScript(appOrigin => {
      if (location.origin !== appOrigin) return
      localStorage.setItem('tlda-device-id', 'checks-one')
      localStorage.setItem('fleet-hud-expanded', '1')
    }, new URL(origin).origin)
    await page.goto(href + '&project=' + project)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60000 })
    const panel = page.locator('.fleet-chat-shape--roomy:visible').first()
    for (const h of [700, 460]) {
      const size = { ...SCREENS.ipad.panel, x: 640, y: 60, h }
      assert.ok(await placePanel(page, { panel: size, mode: 'quiet', mine: 'checks-one' }))
      await pick(panel)
      await panel.locator('.conv-contact-name').nth(25).waitFor()
      await fit(panel, 'paper-' + h)
      await typeOnShortScreen(panel, 'typing-' + h)
      await page.keyboard.press('Escape')
      await list(panel).waitFor({ state: 'hidden' })
    }
    await page.goto('about:blank')
  }
  // An untouched setting and a saved choice of DM with tools must differ.
  // Use the actual select so a fallback that already reads "with tools" fails.
  await open()
  await pick(chat)
  assert.ok((await selected(chat).innerText()).includes('With work folded'))
  await startChat('With work folded', 'Direct messages')
  await page.keyboard.press('Escape')
  await list(chat).waitFor({ state: 'hidden' })
  const opener = page.locator('.phone-toc-btn:visible').first()
  if (await opener.count()) await press(opener)
  await press(page.locator('.doc-panel-tab[aria-label="Settings"]'))
  const section = page.locator('.prefs-section-toggle[aria-controls="prefs-section-chat-activity"]')
  if (await section.getAttribute('aria-expanded') !== 'true') await press(section)
  const setting = page.getByLabel('New chats default', { exact: true })
  assert.equal(await setting.inputValue(), 'dm-quiet')
  await setting.selectOption('dm')
  await page.locator('.index-top-chat .fleet-chat-shape--roomy[data-focus="everything"]').waitFor()
  await page.waitForFunction(async user => {
    const response = await fetch('/api/fleet/prefs?user=' + encodeURIComponent(user))
    return response.ok && (await response.json())['fleet-chat-default-mode'] === 'dm'
  }, READER.id, { polling: 250, timeout: 10000 })
  await leaveFirstVisit()
  await people.helperSays('The beds are planted.')
  for (const [mode, label] of [['dm', 'Everything'], ['dm-chat', 'Just talk'], ['agent', 'Everything']]) {
    await open(mode === 'dm' ? undefined : mode)
    const scope = mode === 'agent' ? 'All' : 'Direct messages'
    await checkScope(chat, scope)
    await pick(chat)
    assert.ok((await selected(chat).innerText()).includes(label))
    await press(list(chat).getByText('beekeeper', { exact: true }))
    await chat.getByText('The bees are quiet.', { exact: false }).first().waitFor()
    await checkScope(chat, scope)
    await pick(chat)
    assert.ok((await selected(chat).innerText()).includes(label))
    console.log(screen, mode, label, scope, 'before and after switching')
    await startChat(label, scope)
    await leaveFirstVisit()
    await people.helperSays('The beds are planted.')
  }

  await open('dm-quiet')
  await chat.locator('.conv-unread-dot').waitFor()
  await pick(chat)
  assert.ok((await selected(chat).innerText()).includes('With work folded'))
  const names = list(chat)
  await chat.locator('.conv-contact-name').nth(25).waitFor()
  assert.ok(await names.locator('.conv-popover-unread-dot').count() > 0)
  const find = search(chat)
  const positions = async () => [(await find.boundingBox()).y, (await selected(chat).boundingBox()).y]
  const before = await positions()
  await fit(chat, 'picker')
  await names.locator('button').last().scrollIntoViewIfNeeded()
  assert.ok(await names.evaluate(el => el.scrollTop > 0))
  assert.deepEqual(await positions(), before)
  assert.equal(await names.getByText('arborist').count(), 0)
  await find.fill('Arbor')
  await names.getByText('arborist', { exact: true }).waitFor()
  assert.deepEqual(await positions(), before)
  await shot('find')
  await find.fill('')
  if (screen === 'iphone') await typeOnShortScreen(chat, 'typing')
  await press(chat.getByRole('menuitemradio', { name: 'Just talk', exact: true }))
  await pick(chat)
  await find.fill('BEE')
  await press(names.getByText('beekeeper', { exact: true }))
  await chat.getByText('The bees are quiet.', { exact: false }).first().waitFor()
  await pick(chat)
  assert.ok((await selected(chat).innerText()).includes('Just talk'))
  await page.keyboard.press('Escape')
  await names.waitFor({ state: 'hidden' })
  await page.reload()
  // Just talk was chosen for gardener. It carries across a switch, but
  // on a fresh visit to beekeeper the default applies again.
  await chat.getByText('The bees are quiet.', { exact: false }).first().waitFor()
  await pick(chat)
  assert.ok((await selected(chat).innerText()).includes('With work folded'))
  await press(names.getByText('gardener', { exact: true }))
  await chat.getByText('The beds are planted.', { exact: false }).first().waitFor()
  await pick(chat)
  assert.ok((await selected(chat).innerText()).includes('Just talk'))
  const reply = await startChat('With work folded', 'Direct messages')
  await page.goto('about:blank')
  await people.otherWorks({ said: 'The honey is ready.', wrote: 'I counted the jars.', ran: 'ls jars' })
  await page.goto(href)
  await chat.locator(`[data-chat-item-key="${reply}"] .chat-line`).waitFor()
  await pick(chat)
  await press(names.getByText('beekeeper', { exact: true }))
  await chat.getByText('The honey is ready.', { exact: false }).first().waitFor()
  await pick(chat)
  assert.ok((await selected(chat).innerText()).includes('With work folded'))
  console.log(screen, 'dm-quiet, 26 contacts, remote Find, fixed controls, explicit choice across retarget and by person on reload', before)

  if (screen === 'ipad') {
    await saveSettings(copy.origin, READER.id, { 'fleet-chat-default-mode': 'dm' })
    await page.goto(href + '&project=' + project)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60000 })
    const menu = page.locator('.fleet-layout-options')
    const layout = async name => {
      await press(page.locator('.fleet-icon-pill-badge:visible').first())
      await press(page.locator('.fleet-layout-slider [title^="Custom layouts"], .fleet-layout-slider [aria-label^="Custom layouts"]').first())
      await press(menu.getByRole('button', { name, exact: true }))
      if (name === 'Save 1') await press(menu.getByRole('button', { name: 'Done' }))
      await menu.waitFor({ state: 'hidden' })
    }
    const panel = page.locator('.fleet-chat-shape--roomy:visible').first()
    const panelId = () => panel.evaluate(el => el.closest('[data-shape-id]').dataset.shapeId)
    const create = async name => {
      await layout('Editor')
      await panel.waitFor({ state: 'hidden' })
      await layout(name)
      await page.locator('.fleet-chat-shape--roomy:visible[data-focus="everything"]').waitFor()
      return panelId()
    }
    const original = await create('Chat')
    await layout('Save 1')
    await pick(panel)
    await press(panel.getByRole('menuitemradio', { name: 'Just talk', exact: true }))
    await layout('Chat over editor')
    assert.equal(await panelId(), original)
    assert.equal(await panel.getAttribute('data-focus'), 'discussion')
    const recalled = await create('Recall 1')
    const stacked = await create('Chat over editor')
    assert.equal(new Set([original, recalled, stacked]).size, 3)
    console.log(screen, 'Chat, Recall and Chat over editor take the saved default on creation and preserve a reused chat')
  }
}
