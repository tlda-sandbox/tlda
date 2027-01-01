// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/roomy-picker.mjs --together 1
import assert from 'node:assert/strict'
import { createDocument, drawChats, saveSettings } from './app-copy.mjs'
import { READER } from './people.mjs'

export default async function check({ page, screen, copy, origin, people, shot }) {
  const press = el => screen === 'laptop' ? el.click({ timeout: 5000 }) : el.tap({ timeout: 5000 })
  const href = origin + '/?pw=1&name=reader'
  const chat = page.locator('.index-top-chat .fleet-chat-shape--roomy')
  const pick = chat => press(chat.getByRole('button', { name: 'Conversations' }))
  const list = chat => chat.locator('.conv-agent-list')
  const selected = chat => chat.locator('[aria-label="Show in this chat"] [aria-checked="true"]')
  const checkScope = async (chat, scope) => {
    const add = chat.locator('.conv-add-btn')
    await press(add)
    const active = chat.locator('[aria-label="Traffic"] [aria-pressed="true"]')
    assert.equal(await active.innerText(), scope)
    await press(add)
  }
  const open = async mode => {
    await saveSettings(copy.origin, READER.id, { 'fleet-chat-default-mode': mode })
    await page.goto(href)
    await chat.getByText('The beds are planted.', { exact: false }).first().waitFor({ timeout: 45000 })
  }
  // A server with just one project opens it directly, skipping the front page.
  await createDocument(copy.origin, 'orchard-notes')
  await drawChats(copy.origin, READER.id, 'roomy')
  await saveSettings(copy.origin, READER.id, { 'conversational-tlda-trial': true })
  await people.otherWorks({ said: 'The bees are quiet.', wrote: 'I checked the frames.', ran: 'ls hives' })
  await people.helperSays('The beds are planted.')
  for (const [mode, label] of [['dm-chat', 'Just talk'], ['dm', 'Everything'], ['agent', 'Everything']]) {
    await open(mode)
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
    await page.goto('about:blank')
  }

  for (let i = 1; i <= 24; i++) {
    const contact = await people.addAgent('orchard-' + i)
    await contact.says(READER.name)
  }
  // This person has never written to the reader. Only a server search can find them.
  await people.addAgent('arborist')
  await people.helperSays('The beds are planted.')
  await open('dm-quiet')
  await chat.locator('.conv-unread-dot').waitFor()
  await pick(chat)
  assert.ok((await selected(chat).innerText()).includes('With work folded'))
  const names = list(chat)
  await names.locator('button').nth(25).waitFor()
  assert.ok(await names.locator('.conv-popover-unread-dot').count() > 0)
  const find = chat.getByRole('searchbox', { name: 'Find by name' })
  const positions = async () => [(await find.boundingBox()).y, (await selected(chat).boundingBox()).y]
  const before = await positions()
  await shot('picker')
  await names.locator('button').last().scrollIntoViewIfNeeded()
  assert.ok(await names.evaluate(el => el.scrollTop > 0))
  assert.deepEqual(await positions(), before)
  assert.equal(await names.getByText('arborist').count(), 0)
  await find.fill('Arbor')
  await names.getByText('arborist', { exact: true }).waitFor()
  assert.deepEqual(await positions(), before)
  await shot('find')
  await find.fill('')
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
  await pick(chat)
  assert.ok((await selected(chat).innerText()).includes('Just talk'))
  console.log(screen, 'dm-quiet, 26 contacts, remote Find, fixed controls, explicit choice across retarget and reload', before)
}
