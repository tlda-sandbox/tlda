// node bin/release-checks.mjs <commit> --try tests/release-checks/examples/phone-tasks.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createProject, drawChats } from './app-copy.mjs'
import { OTHER_HELPER, READER } from './people.mjs'
import { placePanel, SCREENS } from './reader.mjs'

async function dragToCanvas(page, item, target, mode) {
  const box = await item.boundingBox()
  const from = [box.x + box.width / 2, box.y + box.height / 2]
  if (mode === 'mouse') {
    await page.mouse.move(...from)
    await page.mouse.down()
    await page.mouse.move(...target, { steps: 16 })
    await page.mouse.up()
    return
  }
  // WebKit's driver can tap but cannot slide a finger. Exercise the hold and
  // drag handlers there, and the full browser gesture under Chromium.
  const session = mode === 'chromium-touch' ? await page.context().newCDPSession(page) : null
  const send = (type, position) => {
    const [x, y] = position
    if (session) return session.send('Input.dispatchTouchEvent', {
      type: 'touch' + type, touchPoints: type === 'End' ? [] : [{ x, y, id: 1 }],
    })
    return item.evaluate((node, { type, x, y }) => {
      node.dispatchEvent(new PointerEvent({ Start: 'pointerdown', Move: 'pointermove', End: 'pointerup' }[type], {
        bubbles: true, cancelable: true, pointerId: 17, pointerType: 'touch', isPrimary: true,
        button: type === 'Move' ? -1 : 0, buttons: type === 'End' ? 0 : 1, clientX: x, clientY: y,
      }))
    }, { type, x, y })
  }
  try {
    await send('Start', from)
    await page.waitForTimeout(320)
    for (let step = 1; step <= 12; step++) {
      await send('Move', from.map((v, i) => v + (target[i] - v) * step / 12))
      await page.waitForTimeout(16)
    }
    await send('End', target)
  } finally { await session?.detach() }
}

export default async function check({ page, context, copy, people, origin, url, screen, shot, save }) {
  if (screen === 'iphone') await page.setViewportSize({ width: 375, height: 812 })
  const press = item => screen === 'laptop' ? item.click() : item.tap()
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.setDefaultTimeout(12_000)
  await context.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'checks-tasks')
    localStorage.setItem('fleet-hud-expanded', '1')
    // Inspect the exact string passed to the OS, including spaces and line endings.
    window.copies = []
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copies.push(text) } } })
  })
  await drawChats(copy.origin, READER.id, 'roomy')
  await createProject(copy.origin, {
    name: 'article', title: 'Article', files: [['paper.md', readFileSync(copy.appDir + '/paper/paper.md', 'utf8')]],
  })
  const uploaded = await fetch(copy.origin + '/api/upload', { method: 'POST', headers: { 'x-filename': 'plan.png' }, body: people.picture(360, 95) })
  assert.equal(uploaded.ok, true)
  const imageUrl = (await uploaded.json()).url
  const note = 'The north row has eight apple trees.'
  const notes = await fetch(copy.origin + '/api/upload', {
    method: 'POST', headers: { 'x-filename': 'notes.md' }, body: '# Orchard notes\n\n' + note + '\n',
  })
  assert.equal(notes.ok, true)
  const notesUrl = (await notes.json()).url
  const event = await people.helperSays('The map is ready.')
  const command = 'printf "%s" "red  blue"'
  const brief = [
    '**The orchard**', '', 'Ask beekeeper, `beekeeper` or **beekeeper**.',
    '', '[Open the paper](/?project=article) · chat#' + event + ' · [Notes](' + notesUrl + ')', '',
    'Each row has $2^3$ trees.', '', '| Paper | Editor |', '| --- | --- |', '| Orchard | gardener |',
    '', '```sh', command, '```', '', '![Map](' + imageUrl + ')', '',
    ...Array.from({length: 18}, (_, index) => 'Row ' + (index + 1) + '. Check the number of fruit trees.\n'),
  ].join('\n')
  const task = await people.delegate('**Your papers** with `beekeeper`', brief, READER.id)
  const results = { screen, task, errors }
  const copyCommand = async root => {
    const before = await page.evaluate(() => window.copies.length)
    await press(root.locator('.code-block-copy').first())
    await page.waitForFunction(n => window.copies.length > n, before)
    return page.evaluate(() => window.copies.at(-1))
  }
  const inspect = root => root.evaluate(el => ({
    names: [...el.querySelectorAll('.agent-nick')].map(n => n.dataset.agentId),
    code: el.querySelectorAll('.code-block-copy').length,
    math: el.querySelectorAll('.katex').length,
    table: el.querySelectorAll('table').length,
    images: [...el.querySelectorAll('img')].map(i => i.naturalWidth),
    refs: [...el.querySelectorAll('.ref-chip[data-token]')].map(n => n.dataset.token),
    hrefs: [...el.querySelectorAll('a')].map(a => a.getAttribute('href')),
    width: [el.clientWidth, el.scrollWidth],
    text: el.innerText.slice(0, 420),
  }))
  try {
    await page.goto(origin + '/?pw=1&name=reader')
    await page.locator('.fleet-chat-log-anchored').first().waitFor({ timeout: 60_000 })
    await page.waitForTimeout(1800)
    results.frontInboxes = await page.locator('.fleet-inbox-shape').count()
    const notice = page.locator('.lc-delegate').filter({ hasText: 'Your papers' }).last()
    if (await notice.count()) {
      await press(notice.locator('.lc-expand-btn'))
      await page.waitForTimeout(800)
      results.notice = await inspect(notice)
      results.noticeTitle = await notice.locator('.lc-title').first().innerText()
      await shot('notice')
      if (results.notice.code) {
        results.noticeCopy = await copyCommand(notice)
        console.log(screen, 'notice copy matches', results.noticeCopy === command, JSON.stringify(results.noticeCopy))
      }
    } else await shot('front')
    await page.goto(url)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    // Put the inbox where this private reader's chat was, in the visible
    // part of the canvas. A new paper on the phone opens with only a chat.
    const panel = { ...SCREENS[screen].panel, w: screen === 'iphone' ? 351 : 460 }
    results.placed = await placePanel(page, { panel, mode: 'quiet', mine: 'checks-tasks' })
    await page.evaluate(() => {
      const editor = window.__tldraw_editor__
      const chat = editor.getShape(window.__checksPanel.id)
      const { w, h, userId, deviceId } = chat.props
      editor.updateShape({ id: chat.id, type: chat.type, x: chat.x - w - 40 })
      editor.createShape({ id: 'shape:checks-inbox', type: 'fleet-inbox', x: chat.x, y: chat.y, props: { w, h, userId, deviceId } })
    })
    const inbox = page.locator('[data-shape-id="shape:checks-inbox"] .fleet-inbox-shape').first()
    const row = inbox.locator('.fleet-inbox-task').filter({ hasText: 'Your papers' }).first()
    await row.waitFor({ timeout: 18_000 })
    await page.waitForTimeout(750)
    await shot('list')
    results.title = await row.locator('.fleet-inbox-task-text').innerText()
    await press(row)
    const ledger = inbox.locator('.fleet-inbox-task-ledger')
    if (process.env.CONTROL === '1' && !(await ledger.isVisible())) {
      await page.waitForTimeout(800)
      if (!(await ledger.isVisible())) {
        results.tapFailed = true
        await row.click()
      }
    }
    await ledger.waitFor()
    await page.waitForTimeout(1200)
    await shot('opened')
    results.body = await inspect(ledger)
    if (results.body.code) {
      results.bodyCopy = await copyCommand(ledger)
      console.log(screen, 'task copy matches', results.bodyCopy === command, JSON.stringify(results.bodyCopy))
    }
    if (!results.body.names.length && process.env.CONTROL === '1') return
    assert.equal(results.noticeCopy, command)
    const names = ledger.locator('.message-body .agent-nick[data-agent-id="' + OTHER_HELPER.id + '"]')
    assert.equal(await names.count(), 3)
    for (let i = 0; i < 3; ++i) {
      await press(names.nth(i))
      await inbox.locator('.fleet-inbox-conv-panel textarea:visible').last().waitFor()
      assert.match(await inbox.locator('.fleet-inbox-thread-name:visible').first().innerText(), /beekeeper/)
      if (i === 0) await shot('chat')
      await press(inbox.locator('.fleet-inbox-back:visible').first())
      await ledger.waitFor()
      if (i === 0) await shot('back')
    }
    await ledger.evaluate(el => { el.scrollTop = 290 })
    const mark = ledger.getByText('Row 5.', { exact: false }).last()
    const y = () => mark.evaluate(el => el.getBoundingClientRect().y)
    const before = await y()
    await people.appendTask(task, 'The list is current. **beekeeper** has the map.')
    await ledger.getByText('The list is current.', { exact: false }).first().waitFor()
    results.shift = (await y()) - before
    await ledger.evaluate(el => { el.scrollTop = el.scrollHeight })
    await shot('follow-up')
    const followUp = ledger.locator('.message-body .agent-nick').last()
    const top = () => ledger.evaluate(el => el.scrollTop)
    const atEnd = await top()
    await press(followUp)
    await inbox.locator('.fleet-inbox-conv-panel textarea:visible').last().waitFor()
    await press(inbox.locator('.fleet-inbox-back:visible').first())
    await ledger.waitFor()
    results.returnShift = (await top()) - atEnd
    assert.ok(Math.abs(results.returnShift) < 1)
    assert.equal(results.bodyCopy, command)
    assert.equal(results.body.math, 1)
    assert.equal(results.body.table, 1)
    assert.ok(results.body.images.some(width => width === 360))
    assert.ok(results.body.refs.includes('chat#' + event))
    assert.ok(results.body.hrefs.includes('/?project=article'))
    assert.ok(results.body.hrefs.includes(notesUrl))
    assert.ok(Math.abs(results.shift) < 1)
    assert.equal(results.title, 'Your papers with beekeeper')
    assert.equal(results.noticeTitle, results.title)
    assert.equal(await ledger.locator('.message-body .agent-nick[data-agent-id="' + OTHER_HELPER.id + '"]').count(), 4)
    await ledger.evaluate(el => { el.scrollTop = 0 })
    const paper = context.waitForEvent('page', { timeout: 15_000 })
    await press(ledger.locator('a[href="/?project=article"]'))
    const article = await paper
    await article.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    results.paper = new URL(article.url()).searchParams.get('project')
    assert.equal(results.paper, 'article')
    await article.close()
    await page.bringToFront()
    await press(ledger.locator('a.ref-chip[data-path]').first())
    await page.waitForFunction(text => {
      const viewer = document.querySelector('.annotation-viewer')
      return viewer?.innerText.includes(text) || [...(viewer?.querySelectorAll('iframe') ?? [])].some(
        frame => frame.contentDocument?.body?.innerText.includes(text))
    }, note, { timeout: 20_000 })
    results.file = note
    await shot('file')
    await press(page.locator('.annotation-viewer button[aria-label="Close viewer"]:visible').first())
    await page.locator('.annotation-viewer:visible').first().waitFor({ state: 'hidden' })
    const chats = () => page.evaluate(() => window.__tldraw_editor__.getCurrentPageShapes()
      .filter(s => s.type.includes('chat')).map(s => ({ id: s.id, filter: s.props.filter, message: s.meta?.homeMessage })))
    const reference = ledger.locator('[data-token="chat#' + event + '"]').first()
    const beforeTap = await chats()
    await ledger.evaluate(el => { el.scrollTop = 28 })
    const taskPosition = await top()
    const line = () => reference.evaluate(el => el.getBoundingClientRect().top)
    const taskLine = await line()
    const pages = context.pages().length
    assert.ok(taskPosition > 0)
    await press(reference)
    const conversation = inbox.locator('.fleet-inbox-conv-panel')
    const addressed = conversation.locator('[data-msg-id="' + event + '"]').filter({ hasText: 'The map is ready.' }).first()
    await addressed.waitFor({ timeout: 45_000 })
    await page.waitForFunction(id => {
      const panel = document.querySelector('[data-shape-id="shape:checks-inbox"] .fleet-inbox-conv-panel')
      const row = panel?.querySelector('[data-msg-id="' + id + '"]')
      if (!row) return false
      const box = row.getBoundingClientRect()
      const bounds = panel.getBoundingClientRect()
      return box.height > 0 && box.top >= Math.max(0, bounds.top) && box.bottom <= Math.min(innerHeight, bounds.bottom)
    }, event)
    results.addressed = await addressed.innerText()
    await shot('message')
    assert.equal(context.pages().length, pages)
    assert.equal(await ledger.isVisible(), false)
    assert.deepEqual(await chats(), beforeTap)
    await press(inbox.locator('.fleet-inbox-back:visible').first())
    await ledger.waitFor()
    assert.equal(await inbox.locator('.fleet-inbox-detail-title').innerText(), results.title)
    assert.equal(await top(), taskPosition)
    results.messageReturnShift = await line() - taskLine
    assert.ok(Math.abs(results.messageReturnShift) < 1)
    await shot('message-back')
    const target = screen === 'iphone' ? [200, 740] : [790, 380]
    const mode = screen === 'laptop' ? 'mouse'
      : context.browser().browserType().name() === 'chromium' ? 'chromium-touch' : 'webkit-pointer'
    results.dragMode = mode
    results.owners = [await people.taskOwner(task)]
    assert.equal(results.owners[0], READER.id)
    const drag = async item => {
      await dragToCanvas(page, item, target, mode)
      await page.waitForTimeout(850)
      results.owners.push(await people.taskOwner(task))
      assert.equal(results.owners.at(-1), READER.id)
    }
    await drag(names.first())
    results.drag = await chats()
    await shot('drag')
    const added = results.drag.filter(s => !beforeTap.some(t => t.id === s.id))
    assert.equal(added.length, 1)
    assert.match(JSON.stringify(added), /beekeeper/)
    // Clear the dropped chat so that the next drop is on the canvas again.
    await page.evaluate(id => { window.__tldraw_editor__.deleteShapes([id]) }, added[0].id)
    await drag(reference)
    results.message = await chats()
    await shot('message-drag')
    assert.ok(results.message.some(s => s.message === String(event)))
    assert.deepEqual(errors, [])
  } finally { save('task.json', results) }
}
