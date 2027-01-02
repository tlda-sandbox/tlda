// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/roomy-wave.mjs --together 1
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createProject, drawChats } from './app-copy.mjs'
import { READER, HELPER, OTHER_HELPER } from './people.mjs'
import { placePanel } from './reader.mjs'
import { addMicrophone, addSpeechService, quietLine } from './speech.mjs'

export default async function check({ page, context, screen, copy, origin, people, save, shot }) {
  const phone = screen === 'iphone'
  const panel = phone ? { x: 8, y: 80, w: 359, h: 600 } : { x: 24, y: 90, w: 750, h: 1100 }
  const press = el => screen === 'laptop' ? el.click() : el.tap()
  const mine = 'checks-wave'
  await createProject(copy.origin, { name: 'article', title: 'Article',
    files: [['paper.md', readFileSync(copy.appDir + '/paper/paper.md', 'utf8')]] })
  await people.otherWorks({ said: 'How are the bees?', wrote: 'Counting', ran: 'ls hives' })
  await people.helperSays('Which bed should I water?')
  await drawChats(copy.origin, READER.id, 'roomy')
  await page.setViewportSize(phone ? { width: 375, height: 812 } : { width: 2336, height: 1501 })
  await page.addInitScript(device => {
    localStorage.setItem('tlda-device-id', device)
    localStorage.setItem('fleet-hud-expanded', '1')
    const params = new URL(location.href).searchParams
    localStorage.setItem('tlda-theme-family', params.get('family') || '')
    localStorage.setItem('tlda-color-scheme', params.get('scheme') || 'dark')
  }, mine)
  await addMicrophone(context)
  const speech = await addSpeechService(page)
  await page.goto(origin + '/?project=article&pw=1&name=reader&scheme=dark')
  await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)
  assert.ok(await placePanel(page, { panel, mode: 'dm-quiet', mine }))
  const ids = await page.evaluate(({ phone, agents }) => {
    const editor = window.__tldraw_editor__
    const first = editor.getShape(window.__checksPanel.id)
    const ids = [first.id]
    for (const [i, agent] of agents.entries()) {
      const meta = { sendTargets: [agent.id] }
      if (!i) editor.updateShape({ id: first.id, type: first.type, meta })
      else if (!phone) {
        const id = 'shape:wave-' + i
        editor.createShape({ id, type: first.type, x: first.x + i * (first.props.w + 16), y: first.y,
          props: { ...first.props, filter: [[['dm', agent.name]]] }, meta })
        ids.push(id)
      }
    }
    return ids
  }, { phone, agents: [HELPER, OTHER_HELPER, HELPER] })
  const chats = ids.map(id => page.locator(`.fleet-hud [data-shape-id="${id}"] .fleet-chat-shape--roomy`).first())
  const field = chat => chat.locator('.conv-composer-capsule textarea')
  const mic = chat => chat.locator('.conv-mic-btn')
  const chat = chats[0]
  for (const item of chats) await field(item).waitFor()
  const samples = []
  const measure = async (item, name) => {
    const sample = await item.evaluate(root => {
      const box = sel => root.querySelector(sel)?.getBoundingClientRect()
      const el = root.querySelector('.conv-wave')
      const wave = box('.conv-wave'), slot = box('.conv-composer-field-slot'), capsule = box('.conv-composer-capsule')
      return { scale: devicePixelRatio, panel: root.getBoundingClientRect().width, box: capsule.width,
        field: slot.width, width: wave?.width, bars: el?.childElementCount, opacity: el && getComputedStyle(el).opacity,
        left: wave && wave.left - capsule.left, right: wave && capsule.right - wave.right,
        mask: el && getComputedStyle(el).maskImage,
        dot: box('.conv-draft-dot')?.width || 0,
        center: wave && wave.left + wave.width / 2 - capsule.left - capsule.width / 2,
        focused: root.querySelector('textarea') === document.activeElement, draft: root.querySelector('textarea').value,
        listening: root.querySelector('.conv-mic-btn').getAttribute('aria-pressed') }
    })
    console.log(screen, name, JSON.stringify(sample))
    samples.push({ name, ...sample })
    return sample
  }
  try {
    await press(mic(chat))
    for (let i = 0; i < 100 && !speech.connected(); i++) await page.waitForTimeout(100)
    assert.ok(speech.connected())
    await page.waitForTimeout(800)
    const wave = chat.locator('.conv-wave')
    assert.ok(await wave.evaluate(quietLine), 'listening starts on a faint line')
    assert.equal(await chat.locator('.conv-draft-dot').count(), 0)
    const resting = await wave.boundingBox()
    await shot('quiet')
    const words = ['apples', 'baskets', 'carrots', 'daisies', 'ferns', 'grapes', 'hedges', 'jars']
    const speaking = speech.say(words, { wordMs: 400, gapMs: 150 })
    await chat.locator('.conv-wave[data-speaking]').waitFor({ timeout: 4000 })
    await page.waitForTimeout(650)
    await measure(chat, 'before')
    assert.deepEqual(await wave.boundingBox(), resting)
    assert.ok(await wave.evaluate(el => Array.from(el.children).some(bar => bar.getBoundingClientRect().height > 2)))
    await press(field(chat))
    await measure(chat, 'inside')
    await press(chat.locator('.fleet-chat-log-anchored').first())
    // A tap on static text in WebKit may leave the insertion point in
    // place. Exercise a real loss of focus as well as that tap.
    if (await field(chat).evaluate(el => el === document.activeElement)) await page.keyboard.press('Tab')
    await measure(chat, 'outside')
    await press(field(chat))
    await measure(chat, 'back')
    await shot('listening')
    await page.keyboard.type('Typed')
    await speaking
    await measure(chat, 'typed')
    await shot('typed')
    const withDraft = await wave.boundingBox()
    await page.waitForTimeout(2200)
    assert.ok(await wave.evaluate(el => Array.from(el.children).some(bar => bar.getBoundingClientRect().height > 1)),
      'the words still travel across the box after the pause')
    await page.waitForTimeout(6600)
    assert.ok(await wave.evaluate(quietLine), 'silence leaves one line under the draft')
    assert.deepEqual(await wave.boundingBox(), withDraft)
    await shot('pause')
    await speech.say(['kettles'], { wordMs: 600 })
    await page.waitForTimeout(300)
    assert.ok(await wave.evaluate(el => Array.from(el.children).some(bar => bar.getBoundingClientRect().height > 1)))
    assert.deepEqual(await wave.boundingBox(), withDraft)
    await shot('resumed')
    await press(mic(chat))
    await chat.locator('.conv-wave').waitFor({ state: 'detached' })
    await page.waitForTimeout(1400)
    const stopped = await measure(chat, 'stopped')
    assert.deepEqual(stopped.draft.toLowerCase().match(/[a-z]+/g), ['typed', ...words, 'kettles'])
    if (!phone) {
      await field(chat).fill('')
      await press(mic(chat))
      await page.waitForTimeout(1200)
      const deliver = speech.holdReplies()
      await speech.say(['melons', 'onions'])
      await page.waitForTimeout(800)
      assert.equal(speech.lastResult(), 'melons onions')
      await press(field(chats[1]))
      deliver()
      await speech.say(['potatoes', 'radishes'])
      await page.waitForTimeout(650)
      const previous = await measure(chat, 'previous')
      const next = await measure(chats[1], 'next')
      await shot('adjacent')
      assert.equal(previous.listening, 'false')
      assert.equal(previous.opacity, null)
      assert.equal(previous.draft.toLowerCase().trim(), 'melons onions')
      assert.equal(previous.dot, 0)
      assert.equal(await chat.locator('.conv-mic-failure, .fleet-voice-strip').count(), 0)
      assert.equal(next.listening, 'true')
      assert.equal(next.opacity, '1')
      assert.equal(next.draft, '')
      assert.equal(next.dot, 5)
      await page.waitForTimeout(8500)
      await shot('adjacent-quiet')
      await press(mic(chats[1]))
      await page.waitForTimeout(1400)
      assert.equal((await field(chats[1]).inputValue()).toLowerCase().trim(), 'potatoes radishes')
    }
    assert.equal(samples[1].focused, true)
    assert.equal(samples[2].focused, false)
    assert.equal(samples[3].focused, true)
    for (const sample of samples.slice(0, 5)) {
      assert.equal(sample.listening, 'true')
      assert.equal(sample.opacity, '1')
      assert.equal(sample.draft, sample.name === 'typed' ? 'Typed' : '')
      assert.ok(Math.abs(sample.left - 1) < 1 && Math.abs(sample.right - 1) < 1 && Math.abs(sample.center) < 1)
      assert.match(sample.mask, /linear-gradient.*linear-gradient/)
      assert.ok(sample.width / sample.bars <= 7)
    }
    if (screen === 'ipad') {
      for (const [family, scheme] of [['', 'light'], ['fog', 'dark'], ['warm', 'dark'], ['power', 'dark']]) {
        await page.goto(origin + '/?project=article&pw=1&name=reader&scheme=' + scheme + '&family=' + family)
        await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)
        assert.ok(await placePanel(page, { panel, mode: 'dm-quiet', mine }))
        const themed = page.locator('.fleet-hud .fleet-chat-shape--roomy:visible').first()
        await field(themed).waitFor()
        if (family) assert.ok(await page.evaluate(cls => document.body.classList.contains(cls), family + '-' + scheme + '-mode'))
        assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), scheme)
        await press(mic(themed))
        await page.waitForTimeout(1200)
        await speech.say(['apples', 'baskets'])
        await themed.locator('.conv-draft-dot').waitFor()
        await shot((family || 'default') + '-' + scheme)
        await press(mic(themed))
        await page.waitForTimeout(1500)
      }
    }
  } finally { save('wave.json', samples) }
}
