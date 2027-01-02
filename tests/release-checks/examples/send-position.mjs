// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/send-position.mjs
import assert from 'node:assert/strict'
import { createDocument, drawChats } from './app-copy.mjs'
import { HELPER, READER } from './people.mjs'
import { addMicrophone, addSpeechService, VOCABULARY } from './speech.mjs'

export default async function check({ page, context, screen, copy, origin, people, save, shot }) {
  await createDocument(copy.origin, 'orchard')
  await drawChats(copy.origin, READER.id, 'roomy')
  await people.readerSays('How are the trees?')
  const start = await people.helperSays('What do you need for the garden?')
  await addMicrophone(context)
  const speech = await addSpeechService(page, {
    splitFinal: true, vocabulary: VOCABULARY.map(word => word === 'yarrows' ? 'send' : word),
  })
  const tap = item => screen === 'laptop' ? item.click() : item.tap()
  const trace = []
  page.on('console', line => {
    if (/send pending on final|pending send resolved|DROPPED transcript/.test(line.text())) trace.push(line.text())
  })
  await page.goto(origin + '/?pw=1&name=reader&scheme=dark')
  const chat = page.locator('.index-top-chat .fleet-chat-shape--roomy').first()
  const field = chat.locator('textarea').last()
  const send = chat.locator('.conv-send-btn')
  const mic = chat.locator('.conv-mic-btn')
  await field.waitFor({ timeout: 45000 })
  await tap(mic)
  for (let i = 0; i < 100 && !speech.connected(); i++) await page.waitForTimeout(100)
  assert.ok(speech.connected())
  await page.waitForTimeout(900)
  const cases = [
    ['Enter', 100, 'apples baskets'],
    ['Enter', 300, 'carrots daisies'],
    ['Enter', 600, 'ferns grapes'],
    ['Enter', -300, 'hedges jars'],
    ['tap', 100, 'kettles ladders'],
    ['word', 0, 'melons onions'],
  ]
  const observed = []
  try {
    for (const [method, gap, text] of cases) {
      const words = text.split(' ')
      const rest = await send.boundingBox()
      if (method === 'word') {
        await speech.say([...words, 'send'])
      } else {
        await speech.say([words[0]], { wordMs: 240, gapMs: 90 })
        const last = speech.say([words[1]], { wordMs: 600, gapMs: 0 })
        if (gap < 0) await page.waitForTimeout(600 + gap)
        else {
          await last
          await page.waitForTimeout(gap)
        }
        if (method === 'Enter') await page.keyboard.press('Enter')
        else await tap(send)
        await last
        await page.waitForTimeout(240)
        assert.equal(await send.getAttribute('aria-busy'), 'true', method + ' ' + gap)
        assert.deepEqual(await send.boundingBox(), rest)
        // Dictated words must never flash in the Roomy composer while waiting.
        assert.equal(await chat.locator('.conv-pending-words').count(), 0)
        assert.equal(await field.inputValue(), '')
        assert.equal(await chat.locator('.conv-wave').count(), 1)
        if (gap < 0) await shot('mid-word')
      }
      for (let i = 0; i < 50; i++) {
        if ((await people.storedFromReader(words[0])).some(row => row.id > start)) break
        await page.waitForTimeout(100)
      }
      const rows = (await people.storedFromReader(words[0])).filter(row => row.id > start)
      observed.push({ method, gap, text, actual: rows.map(row => row.text || row.content || row.snippet) })
      console.log(screen, observed.at(-1))
      assert.equal(rows.length, 1)
      assert.equal(await mic.getAttribute('aria-pressed'), 'true')
      assert.equal(await field.inputValue(), '')
    }
    const end = await people.helperSays('All beds checked')
    const { events } = await (await fetch(copy.origin + '/api/events/range?type=chat&start=' + start + '&end=' + end)).json()
    const sent = events.filter(e => e.id > start && e.id < end)
    assert.deepEqual(sent.map(e => [e.from, e.recipients, e.text.toLowerCase()]),
      cases.map(([, , text]) => [READER.id, [HELPER.id], text]))
    assert.equal(trace.filter(line => line.includes('recording covered')).length, 5)
    const release = speech.holdReplies()
    try {
      await speech.say(['apples', 'baskets'])
      await page.keyboard.press('Enter')
      await chat.getByText('Still waiting for words. Message not sent.').waitFor({ timeout: 4000 })
      assert.equal(await send.getAttribute('aria-busy'), 'false')
      assert.equal(await chat.locator('.conv-pending-words').count(), 0)
      assert.equal(await field.inputValue(), '')
      await shot('unanswered')
    } finally { release() }
    await page.waitForTimeout(1500)
    assert.equal((await people.storedFromReader('apples')).filter(row => row.id > end).length, 0)
    assert.equal(await chat.locator('.conv-pending-words').count(), 0)
  } finally { save('positions.json', { observed, trace }) }
}
