// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/roomy.mjs --together 1
// A conversation through Fleet on the private server. Use the same exchange
// at all three widths so the text, folded work and choices are comparable.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { createProject, drawChats } from './app-copy.mjs'
import { HELPER, READER } from './people.mjs'
import { addMicrophone, addSpeechService } from './speech.mjs'
import { installRecorder, Reader } from './reader.mjs'
import { watchChat } from './microphone.mjs'

export async function conversation({ copy, people }) {
  const project = 'article', file = 'paper.md'
  const text = readFileSync(copy.appDir + '/paper/' + file, 'utf8')
  await createProject(copy.origin, { name: project, title: 'Article', files: [[file, text]] })
  const post = async (path, data) => {
    const response = await fetch(copy.origin + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    })
    if (!response.ok) throw Error(await response.text())
    return response.json()
  }
  const before = 'This produces a specific and recurring failure.'
  const after = 'This produces a recurring failure.'
  const why = 'The next sentence already gives the specifics.'
  const { slot_id, option_id } = await post('/api/projects/' + project + '/passage-options',
    { file, before, after, why, author: HELPER.id, author_name: HELPER.name, edited: false })
  const { comparisonMessage } = await import(copy.appDir + '/shared/compare-text.mjs')
  // Activities travel through the broker. The direct chat socket can otherwise
  // get the answer into the server's log before the last command it answers.
  const waitForCommand = async (start, command) => {
    for (let i = 0; i < 100; i++) {
      const res = await fetch(copy.origin + '/api/events/range?type=activity&start=' + start + '&end=' + (Number(start) + 24))
      assert.ok(res.ok)
      const { events } = await res.json()
      if (events.some(({ metadata }) => {
        const meta = typeof metadata === 'string' ? JSON.parse(metadata) : metadata
        return meta?.arg === command && meta.status === 'completed'
      })) return
      await pause(75)
    }
    throw Error('Command never completed in the conversation: ' + command)
  }
  const line = text.slice(0, text.indexOf(before)).split('\n').length
  const editsHref = '/?project=' + project + '&edits=' + slot_id
  for (let day = 1; day <= 75; day++) {
    await people.readerSays('How did the beds look on day ' + day + '?')
    await people.helperSays(people.passagesOf(day % 7 ? 2 : 10).text)
    if (day % 5 === 0) people.startTool('wc -l beds.csv').finish({ line: String(day * 4) })
    await people.helperSays(people.passage(3).text)
  }
  await people.readerSays('How many shoots did we count in the end?')
  await people.sendImage('The green strips show where the beds overlap.', { width: 360, height: 128 })
  await people.helperSays([
    'I counted each plant once, even where the strips overlap. Here are the last two rows from the [garden notebook](/?project=garden-notes).',
    '| Bed | Seeds | Shoots |\n| --- | ---: | ---: |\n| North | 24 | 18 |\n| South | 36 | 27 |',
    'Both came to $3/4$. For the whole garden,',
    '$$\\frac{18 + 27}{24 + 36} = 0.75.$$',
    '~~~python\nshoots = [18, 27]\nseeds = [24, 36]\nrate = sum(shoots) / sum(seeds)\n~~~',
  ].join('\n\n'))
  const opening = await people.readerSays('Back to the paper. Could you shorten the opening without losing the example?')
  people.helperThinks('The next sentence already shows what went wrong.')
  people.startTool('grep -n recurring paper.md').finish({ line: before })
  people.helperWrites('I found the repeated phrase.')
  await waitForCommand(opening, 'grep -n recurring paper.md')
  await people.helperSays(comparisonMessage({ file, line, why, versions: [], now: before, option: after, editsHref }),
    { metadata: { compare: { project, file, line, slot_id, option_id, edited: false } } })
  const example = await people.readerSays('Yes. What about the example?')
  people.helperThinks('Check the two references before moving the paragraph.')
  people.startTool('grep -n example paper.md').finish({ line: 'Two matches' })
  people.startTool('wc -l paper.md').finish({ line: '52' })
  await waitForCommand(example, 'wc -l paper.md')
  await people.helperSays('I’d keep it where it is. The example lets the reader see the problem before we introduce the notation.')
  const messageId = await people.helperSays('Should I make the shorter edit or leave the passage as it stands?')
  await post('/api/suggestions', { agentId: HELPER.id, suggestions: ['Make the edit', 'Leave it'].map(label =>
    ({ id: label, label, text: label, messageId, group: 'sentence', targetId: HELPER.id })) })
}

export default async function check(options) {
  const { page, context, screen, copy, people, origin, shot } = options
  await conversation(options)
  await addMicrophone(context)
  const words = ['apples', 'baskets', 'carrots', 'daisies']
  // Let a tone stand for a phrase so the microphone can dictate a whole message.
  const phrases = [
    'I was wondering whether we could use the example to make a slightly different point. When I first read the notebook I thought the two beds had been planted on the same day. Then I looked at the drawing and noticed that the path between them used to be a ditch.',
    'Can we keep the drawing next to the first observation, so the reader sees the slope before we say anything about water? I would also like to leave in the note about the cold night. That was the part that made me wonder whether we should have waited another week to count the shoots.',
    'Maybe the simplest way to do it is to tell the story in order. Start with what we saw on Monday, show both rows on Friday, and put the fractions at the end. Then we can ask which of the two beds we should water first.',
  ].flatMap(paragraph => paragraph.split(/(?<=[.?]) /))
  const speech = await addSpeechService(page, { vocabulary: [...words, ...phrases] })
  const press = el => screen === 'laptop' ? el.click() : el.tap()
  const log = page.locator('.fleet-chat-log-anchored:visible').first()
  const chat = page.locator('.fleet-chat-shape:visible').first()
  const arrow = chat.locator('.fleet-chat-body > .conv-to-bottom')
  const reader = Object.assign(new Reader(), { page, touch: screen !== 'laptop' })
  const problems = []
  const wait = ms => page.waitForTimeout(ms)
  const checkTarget = async (locator, name) => {
    if (screen !== 'iphone') return
    const hit = await locator.evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect()
      const reachable = [y + 1, y + height - 1].every(top => el.contains(document.elementFromPoint(x + 22, top)))
      return { width, height, reachable }
    })
    console.log(screen, name, hit)
    if (hit.width < 44 || hit.height < 44 || !hit.reachable) problems.push('Short tap area on ' + name)
  }
  page.setDefaultTimeout(12000)
  await page.addInitScript(() => {
    const params = new URL(location.href).searchParams
    localStorage.setItem('tlda-theme-family', params.get('family') || '')
    localStorage.setItem('tlda-color-scheme', params.get('scheme') || 'light')
  })
  const open = async (look, scheme, family = '') => {
    await drawChats(copy.origin, READER.id, look)
    await page.goto(origin + '/?pw=1&name=reader&scheme=' + scheme + '&family=' + family)
    await page.evaluate(installRecorder)
    await log.locator('.chat-line').filter({ hasText: /shorter edit/ }).first().waitFor({ timeout: 45000 })
    await wait(1000)
    assert.equal(await chat.evaluate(el => el.classList.contains('fleet-chat-shape--roomy')), look === 'roomy')
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), scheme)
    if (family) assert.ok(await page.evaluate(cls => document.body.classList.contains(cls), family + '-' + scheme + '-mode'))
  }
  const scroll = async distance => { await reader.scroll(distance); await wait(600) }
  for (const scheme of ['light', 'dark']) {
    people.helperAlive(true)
    await open('compact', scheme)
    await shot('compact-' + scheme)
    await open('roomy', scheme)
    const question = log.locator('.chat-line').filter({ hasText: /shorter edit/ }).first()
    await chat.getByText('Make the edit', { exact: true }).waitFor()
    const atRest = await question.boundingBox()
    await shot('rest-' + scheme)
    people.helperAlive(false)
    await wait(1400)
    await press(chat.getByRole('button', { name: 'Conversations' }))
    const names = await chat.locator('.conv-agent-list').boundingBox()
    const modes = await chat.getByRole('group', { name: 'Show in this chat' }).boundingBox()
    assert.ok(names.y + names.height <= modes.y && modes.y + modes.height <= page.viewportSize().height)
    await shot('picker-' + scheme)
    await press(chat.getByRole('button', { name: 'Conversations' }))
    assert.equal(await chat.locator('[data-chat-item-key="__status__"]').count(), 0)
    await shot('asleep-' + scheme)
    people.helperAlive(true)
    await wait(600)
    people.helperStatus('thinking')
    await wait(850)
    const questionRow = question.locator('xpath=ancestor::*[@data-chat-item-key][1]')
    await questionRow.getByText('Make the edit', { exact: true }).waitFor()
    assert.equal(await chat.locator('[data-chat-item-key="__status__"]').count(), 0)
    await shot('reading-' + scheme)
    if ((await question.boundingBox())?.y !== atRest.y) problems.push('Status shifted the question')
    const work = log.locator('.roomy-work > .activity-header').last()
    await work.waitFor()
    const folded = await work.boundingBox()
    await checkTarget(work, 'work')
    const summary = work.locator('.activity-latest-prose')
    assert.match(await summary.innerText(), /^Worked/)
    if (!await summary.evaluate(el => el.clientWidth >= el.scrollWidth)) problems.push('Clipped summary')
    const detail = log.locator('.roomy-work > .activity-detail').last()
    assert.ok(!await detail.isVisible())
    if (screen === 'iphone') await work.tap({ position: { x: 22, y: 43 } })
    else await press(work)
    await wait(600)
    await shot('expanded-' + scheme)
    if (Math.abs((await work.boundingBox()).y - folded.y) > 1) problems.push('Opening moved the work line')
    assert.match(await detail.innerText(), /grep/)
    assert.match(await detail.innerText(), /wc -l/)
    assert.doesNotMatch(await detail.innerText(), /Bash|⎘/)
    if (screen === 'iphone') await work.tap({ position: { x: 22, y: 1 } })
    else await press(work)
    await wait(700)
    if (Math.abs((await work.boundingBox()).y - folded.y) > 1 || await detail.isVisible()) problems.push('Closing failed to restore work line')
    if (screen === 'iphone') {
      await press(work)
      await wait(600)
      await scroll(320)
      await shot('answer-' + scheme)
      await press(work)
      await wait(700)
    }
    const choose = async label => {
      await press(chat.getByRole('button', { name: 'Conversations' }))
      await press(chat.getByRole('menuitemradio', { name: label, exact: true }))
      await wait(750)
    }
    await choose('Just talk')
    await shot('talk-' + scheme)
    if (await log.locator('.chat-activity-inline-wrap').count()) problems.push('Activity in Just talk')
    await open('roomy', scheme)
    assert.equal(await chat.getAttribute('data-focus'), 'discussion')
    await choose('Everything')
    await shot('everything-' + scheme)
    const command = log.locator('.code-card-bash').filter({ hasText: /wc -l/ }).last()
    if (!await command.isVisible() || !/wc -l paper.md/.test(await command.innerText())) problems.push('Everything hid commands')
    await choose('With work folded')
    await scroll(-340)
    await shot('earlier-' + scheme)
    await scroll(-430)
    await shot('math-' + scheme)
    if (await arrow.isVisible()) {
      await checkTarget(arrow, 'arrow')
      if (await log.evaluate(el => el.hasAttribute('data-chat-tail-pinned'))) problems.push('Still following after scrolling')
      await press(arrow)
      await wait(900)
      if (await arrow.isVisible() || !(await log.evaluate(el => el.hasAttribute('data-chat-tail-pinned')))) problems.push('Did not return to the end')
    } else problems.push('No down arrow after scrolling')
    people.helperStatus('idle')
    people.helperAlive(false)
    await wait(1400)
    await page.keyboard.press('Escape')
    await wait(400)
    assert.equal(await chat.locator('.roomy-thinking, [data-chat-item-key="__status__"]').count(), 0)
    await shot('escape-' + scheme)
    people.helperAlive(true)
  }
  for (const family of ['fog', 'warm', 'power']) {
    for (const scheme of ['light', 'dark']) {
      await open('roomy', scheme, family)
      await shot(family + '-' + scheme)
      const fills = await chat.evaluate(root => [root, ...root.querySelectorAll('.fleet-chat-body, .chat-line:not(.from-user), .conv-composer-capsule, .compare-card, .chat-activity-card')]
        .filter(el => getComputedStyle(el).backgroundColor !== 'rgba(0, 0, 0, 0)').map(el => el.className))
      if (fills.length) problems.push(family + ' ' + scheme + ' painted ' + fills.join(', '))
      const bubble = await chat.locator('.chat-line.from-user').first().evaluate(el => getComputedStyle(el).backgroundColor)
      if (bubble === 'rgba(0, 0, 0, 0)') problems.push(family + ' ' + scheme + ' missing the reader bubble')
    }
  }
  const theme = screen === 'iphone' ? 'light' : 'dark'
  await open('roomy', theme)
  const mic = chat.locator('.conv-mic-btn')
  const input = chat.locator('textarea').last()
  for (const draft of ['', 'The north bed is dry.\nThe south bed is shaded.\nCheck again on Friday.']) {
    await input.fill(draft)
    await wait(1000)
    await page.evaluate(watchChat, { panel: '.fleet-chat-shape--roomy', mic: '.conv-mic-btn', paint: true })
    if (!draft && screen === 'iphone') {
      // WebKit can finish tap() hundreds of milliseconds after the click.
      // Take the first frame from the click itself.
      await page.exposeFunction('captureWave', async (ms, elapsed) => {
        console.log(screen, 'wave', ms, 'screenshot requested at', elapsed)
        await shot('wave-' + ms)
      })
      await mic.evaluate(el => el.addEventListener('click', () => {
        const start = performance.now()
        window.__waveFrames = Promise.all([0, 300, 600].map(ms => new Promise(resolve => {
          setTimeout(() => resolve(window.captureWave(ms, Math.round(performance.now() - start))), ms)
        })))
      }, { once: true }))
    }
    await press(mic)
    if (!draft && screen === 'iphone') await page.evaluate(() => window.__waveFrames)
    for (let i = 0; i < 80 && !speech.connected(); i++) await wait(100)
    assert.ok(speech.connected(), 'The microphone never connected')
    await wait(1000)
    const speaking = speech.say(words)
    await wait(800)
    await shot(draft ? 'speaking-draft' : 'speaking')
    await speaking
    await wait(550)
    await shot(draft ? 'dictating-draft' : 'dictating')
    const { changes, frames } = await page.evaluate(() => window.__micWatch.stop())
    console.log(screen, 'mic frames', frames, changes.slice(0, 4))
    if (frames < 20 || changes.length) problems.push('Mic moved the row', ...changes.slice(0, 4))
    assert.equal(await input.inputValue(), draft)
    const heights = await page.locator('.conv-wave > span').evaluateAll(bars => bars.map(bar => bar.getBoundingClientRect().height))
    if (!heights.length || Math.max(...heights) <= Math.min(...heights)) problems.push('No response to sound')
    await press(draft ? chat.getByLabel('Cancel dictation') : mic)
    await wait(1800)
    if (draft) assert.equal(await input.inputValue(), draft)
    else assert.equal((await input.inputValue()).toLowerCase().match(/[a-z]+/g)?.join(' '), words.join(' '))
  }
  await input.fill('Keep the example in place.')
  await press(chat.locator('.conv-send-btn'))
  await log.locator('.chat-line').filter({ hasText: /Keep the example in place/ }).first().waitFor()
  await chat.getByText('Make the edit', { exact: true }).waitFor({ state: 'hidden' })
  await shot('sent')
  await people.helperSays('The garden record shows a steady difference. The north bed was dry by noon on all three visits, even when the south bed was still damp. The south bed sits in shade until lunch, and the path between the two slopes toward it.')
  await press(mic)
  await wait(1100)
  const message = speech.say(phrases, { wordMs: 520, gapMs: 180 })
  await wait(5300)
  await shot('speaking-long')
  await message
  await press(mic)
  await page.waitForFunction(end => [...document.querySelectorAll('textarea')].some(input => input.value.includes(end)), phrases.at(-1))
  assert.equal((await input.inputValue()).trim(), phrases.join(' '))
  await shot('long-draft')
  await press(chat.locator('.conv-send-btn'))
  await log.locator('.chat-line').filter({ hasText: phrases.at(-1) }).first().waitFor()
  await people.helperSays('I’d open with Monday morning. The path was wet and the soil beside it was dry. Then the drawing answers a question the reader already has. We can leave the figures until Friday, when the shoots were tall enough to count.')
  await wait(900)
  await shot('long')
  const marks = () => page.evaluate(() => window.__painted.visibleMarks()
    .filter(m => m.top >= 0 && m.top < window.__painted.panel().clientHeight))
  for (let i = 0; i < 130 && !(await marks()).some(m => m.mark === 'q00001'); i++) {
    await reader.scroll(-650)
    if (i % 10 === 0) { await wait(450); await shot('history-' + i) }
  }
  await wait(900)
  const top = await marks()
  console.log(screen, 'oldest passage', top[0]?.mark)
  if (!top.some(m => m.mark === 'q00001')) problems.push('Did not reach the first passage')
  await page.evaluate(mark => window.__painted.start(mark), top[0]?.mark)
  people.helperStatus('thinking')
  people.helperThinks('Check how many rows were filled in.')
  people.startTool('wc -l beds.csv').finish({ line: '45 beds.csv' })
  await wait(1200)
  await people.helperSays('The garden notebook is ready.')
  people.helperStatus('idle')
  await wait(800)
  const frames = await page.evaluate(() => window.__painted.stop())
  console.log(screen, 'arrival frames', frames.length)
  if (!frames.length || frames.some(f => f.top == null || Math.abs(f.top - top[0]?.top) > 1)) problems.push('Arrival shifted the passage during a frame')
  if (top[0]?.top !== (await marks()).find(m => m.mark === top[0]?.mark)?.top) problems.push('Arrival moved the top line')
  await shot('arrival')
  if (await arrow.isVisible()) await press(arrow)
  await log.locator('.chat-line').filter({ hasText: 'garden notebook is ready' }).first().waitFor()
  await wait(900)
  if (await arrow.isVisible() || !await log.evaluate(el => el.hasAttribute('data-chat-tail-pinned'))) problems.push('Deep history did not return to the end')
  await shot('newest')
  await page.goto(origin + '/?pw=1&project=article&name=reader&scheme=' + theme + (screen === 'iphone' ? '' : '&fleetLayout=both-margins'))
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)
  await chat.waitFor()
  await wait(2500)
  await chat.evaluate(el => {
    const editor = window.__tldraw_editor__, camera = editor.getCamera()
    const rect = el.getBoundingClientRect()
    const left = innerWidth > 520 ? 80 : 5
    if (rect.x < left || rect.right > innerWidth) editor.setCamera({ ...camera, x: camera.x - (rect.x - left) / camera.z })
  })
  await wait(700)
  await shot('paper')
  assert.deepEqual(problems, [])
}
