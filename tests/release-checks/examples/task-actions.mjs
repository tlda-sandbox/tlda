import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createDocument, drawChats } from './app-copy.mjs'
import { READER } from './people.mjs'

export default async function check({ page, screen, copy, origin, people, shot }) {
  const press = item => screen === 'laptop' ? item.click() : item.tap()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(15000)
  const Database = createRequire(join(copy.appDir, 'package.json'))('better-sqlite3')
  const db = new Database(copy.env.TLDA_FLEET_DB, { readonly: true, fileMustExist: true })
  const status = id => db.prepare('SELECT status FROM tasks WHERE id = ?').get(id)?.status
  try {
    await createDocument(copy.origin, 'orchard')
    await drawChats(copy.origin, READER.id, 'roomy')
    const count = await people.delegate('Count the fruit', 'Count the pears.', READER.id)
    const gone = await people.delegate('Move the gate', 'Move the old gate.', READER.id)
    const options = [{ label: 'Today', command: 'Today' }, { label: 'Tomorrow', command: 'Tomorrow' }]
    await people.helperSays('When should I plant?', {
      choiceSections: [{ sectionIndex: 1, title: 'Planting day', options }],
    })
    await page.goto(origin + '/?pw=1&name=reader')
    const chat = page.locator('.index-top-chat .fleet-chat-shape').first()
    const trigger = chat.locator('.conv-picker-trigger')
    const menu = chat.locator('.conv-agent-popover')
    const details = page.locator('.index-inbox-detail')
    const button = (root, name) => root.getByRole('button', { name, exact: true })
    const row = name => menu.locator('.fleet-inbox-task').filter({ hasText: name })
    const tasks = async () => {
      if (!await menu.isVisible()) await press(trigger)
      await press(button(menu, 'Tasks'))
    }
    await chat.locator('textarea:visible').last().waitFor({ timeout: 45000 })
    await tasks()
    await row('Move the gate').waitFor()
    await shot('tasks')
    await press(button(row('Move the gate'), 'Delete'))
    await row('Move the gate').waitFor({ state: 'hidden' })
    assert.equal(await details.isVisible(), false)
    assert.equal(status(gone), 'retracted')
    await press(row('Count the fruit').locator('.fleet-inbox-task-text'))
    const entry = details.getByPlaceholder('Write something')
    await entry.fill('Two pears counted.')
    await press(button(details, 'Send'))
    await details.locator('.fleet-inbox-task-ledger').getByText('Two pears counted.', { exact: false }).first().waitFor()
    await page.waitForFunction(() => document.querySelector('.index-inbox-detail textarea')?.value === '')
    assert.notEqual(status(count), 'done')
    await shot('written')
    await press(button(details, 'Close'))
    await details.waitFor({ state: 'hidden' })
    assert.equal(status(count), 'done')
    await tasks()
    await press(row('Planting day').locator('.fleet-inbox-task-text'))
    await button(details, 'Today').waitFor()
    await shot('choice')
    await press(button(details, 'Close'))
    await details.waitFor({ state: 'hidden' })
    await page.reload()
    await chat.locator('textarea:visible').last().waitFor({ timeout: 45000 })
    await tasks()
    await menu.getByText('No open tasks.').waitFor()
    assert.deepEqual(errors, [])
  } finally { db.close() }
}
