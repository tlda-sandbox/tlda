// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/front-inbox.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createProject, drawChats, saveSettings } from './app-copy.mjs'
import { HELPER, OTHER_HELPER, READER } from './people.mjs'
import { dragToCanvas, judge, Reader } from './reader.mjs'

export default async function check({ page, context, browser, project, screen, copy, origin, people, shot, save }) {
  const press = item => screen === 'laptop' ? item.click() : item.tap()
  const errors = []
  const results = { screen, errors }
  let moveQueries = 0
  page.on('websocket', socket => socket.on('framesent', ({ payload }) => {
    if (typeof payload === 'string' && payload.includes('"agent-move-options"')) moveQueries++
  }))
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(12_000)
  await createProject(copy.origin, {
    name: 'article', title: 'Article', files: [['paper.md', readFileSync(copy.appDir + '/paper/paper.md', 'utf8')]],
  })
  await drawChats(copy.origin, READER.id, 'roomy')
  await saveSettings(copy.origin, READER.id, { 'conversational-tlda-trial': true })
  const href = origin + '/?pw=1&name=reader'
  const event = await people.helperSays('The orchard map is ready.')
  const task = await people.delegate('Review orchard map', [
    'Ask beekeeper about chat#' + event + '.', '',
    ...Array.from({length: 40}, (_, i) => 'Row ' + (i + 1) + '. Count the fruit trees.\n'),
  ].join('\n'), READER.id)
  await people.otherWorks({ said: 'The bees are quiet.', wrote: 'Looked at the hives.', ran: 'ls' })
  await people.helperSays('The beds are planted.')
  const chat = page.locator('.index-top-chat .fleet-chat-shape').first()
  const trigger = chat.locator('.conv-picker-trigger')
  const menu = chat.locator('.conv-agent-popover')
  const list = menu.locator('.conv-agent-list')
  const tab = name => menu.getByRole('button', { name, exact: true })
  const search = menu.locator('input')
  const draft = chat.locator('textarea:visible').last()
  const details = page.locator('.index-inbox-detail')
  const ledger = details.locator('.fleet-inbox-task-ledger')
  const back = () => press(details.locator('.fleet-inbox-back'))
  const load = async () => {
    await page.goto(href)
    await chat.getByText('The beds are planted.', { exact: false }).first().waitFor({ timeout: 45_000 })
    await page.waitForFunction(() => document.querySelector('.index-top-chat textarea[placeholder="Message gardener"]'))
  }
  const names = () => menu.locator('.conv-contact-name').evaluateAll(nodes => nodes.map(el => el.getAttribute('aria-label')))
  const row = list.locator('.fleet-inbox-task').filter({ hasText: 'Review orchard map' })
  const other = list.locator('.conv-contact').filter({ hasText: 'beekeeper' })
  try {
    await load()
    await draft.fill('Save these measurements')
    const bubble = await trigger.boundingBox()
    const capsule = await chat.locator('.conv-composer-capsule').boundingBox()
    await press(trigger)
    await other.waitFor()
    assert.equal(await tab('Chats').getAttribute('aria-pressed'), 'true')
    assert.equal(await row.count(), 0)
    assert.equal((await names())[0], HELPER.name)
    assert.equal(await menu.locator('.fleet-inbox-note').count(), 0)
    assert.match(await other.innerText(), /The bees are quiet/)
    assert.equal(await menu.locator('[data-rail-action="move"]').count(), 1)
    await shot('time')
    const first = await names()
    const late = await people.addAgent('late-arrival', undefined, { project: 'garden-notes' })
    await late.says(READER.name)
    await menu.getByRole('menuitemradio', { name: late.name }).waitFor()
    assert.deepEqual(await names(), [...first, late.name])
    await press(other.getByTitle('Open terminal'))
    const terminal = page.locator('.fleet-terminal-hover-pane[data-over-chat]')
    await terminal.waitFor()
    await terminal.locator('.xterm').waitFor()
    results.terminal = await terminal.boundingBox()
    if (screen === 'iphone') assert.ok(results.terminal.height >= page.viewportSize().height - 2)
    else assert.ok(results.terminal.height < (await chat.boundingBox()).height)
    await shot('terminal')
    await press(terminal.getByTitle('Close terminal'))
    await menu.waitFor()
    assert.deepEqual(await names(), [...first, late.name])
    results.moveQueriesBeforeTap = moveQueries
    assert.equal(moveQueries, 0)
    await press(menu.locator('[data-rail-action="move"]'))
    const projects = menu.locator('.fleet-unread-rail-project')
    await projects.filter({ hasText: 'Garden notes' }).waitFor()
    assert.equal(await projects.count(), 2)
    const positions = () => projects.evaluateAll(nodes => nodes.map(el => [el.firstElementChild.textContent, el.getBoundingClientRect().top]))
    const initial = await positions()
    await page.waitForTimeout(600)
    results.moveQueriesAfterTap = moveQueries
    assert.deepEqual(await positions(), initial)
    await shot('projects')
    await press(menu.getByText('Cancel', { exact: true }))
    await search.fill('orchard map')
    await row.waitFor()
    assert.equal(await list.locator('.conv-contact').count(), 0)
    await press(row)
    await ledger.waitFor()
    assert.equal(await chat.locator('textarea:visible').count(), 0)
    const backBox = await details.locator('.fleet-inbox-back').boundingBox()
    const reportBox = await details.locator('.conv-composer-capsule').boundingBox()
    results.controls = { bubble, backBox, capsule, reportBox }
    for (const key of ['x', 'y', 'width', 'height']) {
      assert.ok(Math.abs(bubble[key] - backBox[key]) < 1, JSON.stringify(results.controls))
    }
    for (const key of ['x', 'width']) assert.ok(Math.abs(capsule[key] - reportBox[key]) < 1)
    const title = ledger.locator('.fleet-inbox-detail-title')
    assert.equal(await title.innerText(), 'Review orchard map')
    const titleBox = await title.boundingBox()
    assert.ok(titleBox.x > backBox.x + backBox.width)
    assert.ok(Math.abs(titleBox.y + titleBox.height / 2 - backBox.y - backBox.height / 2) < 1)
    await shot('task')
    results.scroll = await ledger.evaluate(el => {
      const start = el.getBoundingClientRect().top
      const line = el.querySelector('.fleet-inbox-task-byline')
      const before = line.getBoundingClientRect().top
      el.scrollTop = before - start - 4
      const after = line.getBoundingClientRect().top
      return { start, before, after, scrolled: el.scrollTop, overflow: el.scrollHeight - el.clientHeight }
    })
    const header = details.locator('.fleet-inbox-header')
    assert.ok(results.scroll.overflow > 100 && results.scroll.scrolled > 0, JSON.stringify(results.scroll))
    assert.ok(Math.abs(results.scroll.start - (await header.boundingBox()).y) < 1)
    assert.ok(results.scroll.before > backBox.y + backBox.height && results.scroll.after < backBox.y)
    assert.ok((await title.boundingBox()).y + titleBox.height <= results.scroll.start)
    assert.deepEqual(await details.locator('.fleet-inbox-back').boundingBox(), backBox)
    await shot('scrolled')
    await ledger.evaluate(el => { el.scrollTop = 0 })
    const pages = context.pages().length
    await press(ledger.locator('.agent-nick[data-agent-id="' + OTHER_HELPER.id + '"]').first())
    await details.locator('.fleet-inbox-conv-panel textarea:visible').last().waitFor()
    assert.equal(await header.innerText(), '')
    await back()
    const reference = ledger.locator('[data-token="chat#' + event + '"]').first()
    await ledger.evaluate(el => { el.scrollTop = 16 })
    assert.equal(await ledger.evaluate(el => el.scrollTop), 16)
    const y = (await reference.boundingBox()).y
    await press(reference)
    await details.locator('[data-msg-id="' + event + '"]').filter({hasText:'The orchard map is ready.'}).first().waitFor()
    const linked = details.locator('.fleet-inbox-conv-panel')
    assert.equal(await header.innerText(), '')
    assert.ok(Math.abs((await linked.locator('.fleet-chat-log-anchored').boundingBox()).y - results.scroll.start) < 1)
    const chooser = linked.locator('.conv-picker-trigger')
    assert.ok((await chooser.boundingBox()).x >= backBox.x + backBox.width)
    await press(chooser)
    await linked.locator('.conv-agent-popover').waitFor()
    await page.keyboard.press('Escape')
    await linked.locator('.conv-agent-popover').waitFor({ state: 'hidden' })
    assert.equal(await chat.locator('textarea:visible').count(), 0)
    assert.equal(context.pages().length, pages)
    await shot('linked')
    await back()
    results.shift = (await reference.boundingBox()).y - y
    assert.ok(Math.abs(results.shift) < 1)
    await back()
    assert.equal(await search.inputValue(), 'orchard map')
    assert.equal(await draft.inputValue(), 'Save these measurements')
    await search.fill('')
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    await press(trigger)
    assert.ok((await names()).includes('late-arrival'))
    assert.match(await list.locator('.conv-contact').filter({ hasText: 'late-arrival' }).innerText(), /garden-notes/)
    await shot('project-names')
    // Following the name from the task read this conversation. Only fresh
    // mail should bring it into Chats on this opening.
    await people.otherWorks({ said: 'The hives are ready.', wrote: 'Checked the bees.', ran: 'ls' })
    await other.getByText('The hives are ready.', { exact: false }).waitFor()
    const target = await tab('Tasks').boundingBox()
    await dragToCanvas(page, other.locator('.conv-popover-item-title'), [target.x + target.width / 2, target.y + 20],
      screen === 'laptop' ? 'mouse' : context.browser().browserType().name() === 'chromium' ? 'chromium-touch' : 'touch',
      async move => {
        await row.waitFor()
        assert.equal(await row.locator('.fleet-inbox-task-text').innerText(), 'Review orchard map')
        const box = await row.boundingBox()
        await move([box.x + 30, box.y + 16])
      })
    await row.waitFor({ state: 'hidden' })
    assert.equal(await people.taskOwner(task), OTHER_HELPER.id)
    await press(tab('Chats'))
    await press(other.locator('.conv-popover-item-title'))
    await chat.getByText('The bees are quiet.', { exact: false }).first().waitFor()
    await shot('switched')
    await press(trigger)
    await search.fill(HELPER.name)
    await press(list.getByRole('menuitemradio', { name: HELPER.name, exact: true }))
    await chat.getByText('The beds are planted.', { exact: false }).first().waitFor()
    assert.equal(await draft.inputValue(), 'Save these measurements')
    await page.evaluate(() => localStorage.setItem('fleet-inbox-sort', 'type'))
    await page.goto('about:blank')
    for (let i = 1; i <= 12; i++) await people.delegate('Check row ' + i, 'Count the pear trees.', READER.id)
    await people.helperSays('The beds are planted.')
    await load()
    await page.waitForTimeout(600)
    await press(trigger)
    await press(tab('Tasks'))
    await list.locator('.fleet-inbox-task').first().waitFor()
    assert.equal(await list.locator('.fleet-inbox-task').count(), 12)
    assert.equal(await list.locator('.conv-contact').count(), 0)
    results.type = await list.evaluate(el => { el.scrollTop = 96; return el.scrollTop })
    assert.ok(results.type > 0)
    await page.waitForTimeout(100)
    await press(tab('Friends'))
    await press(tab('Tasks'))
    assert.equal(await list.evaluate(el => el.scrollTop), results.type)
    console.log(screen, '12 tasks', JSON.stringify(results.type))
    await shot('type')
    await search.fill('row 11')
    assert.equal(await list.locator('.fleet-inbox-task').count(), 1)
    await press(list.locator('.fleet-inbox-task'))
    const report = details.locator('textarea:visible')
    await report.fill('Two pears counted.')
    await press(details.getByRole('button', { name: 'Send', exact: true }))
    await ledger.getByText('Two pears counted.', { exact: false }).first().waitFor()
    assert.equal(await report.inputValue(), '')
    await shot('report')
    await press(details.getByRole('button', { name: 'Close', exact: true }))
    await details.waitFor({ state: 'hidden' })
    assert.equal(await list.locator('.fleet-inbox-task').count(), 0)
    assert.equal(await draft.inputValue(), 'Save these measurements')
    await page.goto('about:blank')
    await drawChats(copy.origin, READER.id, 'compact')
    await page.goto(href)
    await chat.locator('.fleet-unread-rail-chip').waitFor({ timeout: 45_000 })
    await press(chat.locator('.fleet-unread-rail-chip'))
    if (await chat.locator('[data-rail-mode="compact"]').count()) await press(chat.locator('[data-rail-action="enlarged"]'))
    await chat.locator('.fleet-inbox-task').first().waitFor()
    await shot('compact')
    await press(chat.locator('.fleet-inbox-task').first())
    await ledger.waitFor()
    assert.equal(await details.locator('.conv-composer-capsule').count(), 0)
    assert.equal(await chat.locator('textarea:visible').count(), 0)
    await back()
    await chat.locator('.fleet-inbox-task').first().waitFor()
    assert.equal(await chat.locator('[data-rail-mode="enlarged"]').count(), 1)
    assert.ok(results.moveQueriesAfterTap > 0)
    assert.deepEqual(errors, [])
    await shot('end')

    // Return to a passage above the latest message. Another person writes
    // while the Inbox is closed. The unsent text still belongs to gardener.
    await page.goto('about:blank')
    await drawChats(copy.origin, READER.id, 'roomy')
    await people.readerSays('How are the trees?')
    for (let i = 0; i < 15; i++) await people.helperSays(people.passage(2).text)
    const reader = await Reader.open({ browser, project, screen, origin, seat: 'reopen', mode: 'quiet', place: 'the front page' })
    try {
      const field = reader.page.locator('.index-top-chat textarea:visible').last()
      await field.fill('Keep these figures')
      const mark = await reader.readNearNewest(350)
      const before = await reader.position(mark)
      const otherNote = people.passage(1)
      const arrival = await reader.record(mark, async () => {
        await people.otherWorks({ said: otherNote.text, wrote: 'Counted rows.', ran: 'ls' })
        await reader.waitToArrive(otherNote.mark)
        await reader.settle()
      })
      const opening = await reader.recordOpening(mark, 1500)
      const at = await reader.position(mark)
      results.reopen = {
        before, at, firstPaintMs: Math.round(opening[0]?.at),
        arrival: judge(arrival, reader), opening: judge(opening, reader),
      }
      save('paint.json', { mark, arrival, opening })
      assert.deepEqual(reader.pageErrors, [])
      assert.equal(await field.inputValue(), 'Keep these figures')
      assert.equal(await field.getAttribute('placeholder'), 'Message ' + HELPER.name)
      assert.ok(before !== null && at !== null && Math.abs(at - before) < 1, JSON.stringify(results.reopen))
      assert.deepEqual(results.reopen.arrival.problems, [])
      assert.deepEqual(results.reopen.opening.problems, [])
    } finally { await reader.close() }
  } finally {
    save('front.json', results)
  }
}
