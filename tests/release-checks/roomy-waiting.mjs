// A question an agent is blocked on, in Roomy: the daemon surfaces it as
// terminal_attention, and the chat shows one plain waiting line at the very
// end (no lifecycle card above it in the transcript), the terminal one tap
// away from that line. Nothing already on screen moves when it appears
// (reader scrolled up) or when the agent moves again and it goes away.
import assert from 'node:assert/strict'
import { userInfo } from 'node:os'
import { Reader, judge } from './reader.mjs'
import { drawChats } from './app-copy.mjs'

export default async ({ browser, screen, copy, people, project, shot, save }) => {
  // Reader.open waits for a visible message; a standalone --try copy starts
  // with an empty chat, unlike the sequenced checks, so seed it first. The
  // daemon addresses a permission question to the server owner, not to the
  // checks' separate reader human, so this conversation is the owner's.
  const ownerName = userInfo().username
  const owner = await people.addPerson({ id: `fleet:${ownerName}`, name: ownerName })
  await drawChats(copy.origin, owner.id, 'roomy')
  const question = people.passage(1)
  await owner.says(question.text)
  for (let i = 0; i < 9; i++) {
    const said = people.passage(2)
    await people.helperSaysTo(ownerName, said.text)
  }

  const reader = await Reader.open({
    browser, origin: copy.browserOrigin, project, screen, seat: 'one', mode: 'quiet', who: ownerName,
    before: screen === 'iphone' ? () => {
      localStorage.setItem('tlda-theme-family', 'fog')
      localStorage.setItem('tlda-color-scheme', 'dark')
    } : null,
  })
  const chat = reader.page.locator('.fleet-chat-shape--roomy:visible').first()
  const log = chat.locator('.fleet-chat-log-anchored')
  const waitingRow = log.locator('.roomy-waiting')
  await reader.waitToArrive(question.mark)
  await reader.settle()

  // The agent stops at a permission question; the daemon says so.
  people.helperWaitsForYes()
  await waitingRow.waitFor({ state: 'visible', timeout: 15000 })
  const shown = await waitingRow.innerText()
  assert.ok(shown.includes('Write(lasso-size.md)'), `waiting row did not show the ask: ${shown}`)
  assert.equal(await log.locator('.lc-permission-card').count(), 0, 'Roomy still rendered the lifecycle card')
  const lastKey = await log.evaluate(el => [...el.querySelectorAll('[data-chat-item-key]')].at(-1)?.dataset.chatItemKey || '')
  assert.ok(String(lastKey).startsWith('waiting:'), `waiting row is not the last item: ${lastKey}`)
  await shot('waiting', reader.page)

  // One tap from the line is the agent's terminal; close the peek again.
  await reader.press('.roomy-waiting')
  const pane = reader.page.locator('.fleet-terminal-hover-pane')
  await pane.waitFor({ state: 'visible', timeout: 15000 })
  await pane.locator('.xterm-rows').filter({ hasText: 'Write(lasso-size.md)' }).waitFor()
  for (const target of [pane, pane.locator('.fleet-terminal-hover-input-bar')]) {
    const bounds = await target.evaluate(el => {
      const { top, left, bottom, right, height } = el.getBoundingClientRect()
      return { top, left, bottom, right, height, width: innerWidth, limit: innerHeight }
    })
    assert.ok(bounds.height > 0 && bounds.top >= -1 && bounds.left >= -1 &&
      bounds.bottom <= bounds.limit + 1 && bounds.right <= bounds.width + 1, JSON.stringify(bounds))
  }
  await shot('terminal-peek', reader.page)
  await reader.press('.fleet-terminal-hover-close')
  await reader.page.locator('.fleet-terminal-hover-pane').waitFor({ state: 'hidden' })
  await reader.settle()

  // Scrolled up, a new question arriving must not move what is on screen.
  const mark = await reader.readNearNewest(140)
  const before = await reader.position(mark)
  await reader.startRecording(mark)
  people.helperWaitsForYes('permission prompt: Bash(pwd)', 'Bash(pwd)')
  await waitingRow.filter({ hasText: 'Bash(pwd)' }).waitFor({ timeout: 15000 })
  assert.equal(await waitingRow.count(), 1)
  await reader.settle()
  const after = await reader.position(mark)
  assert.ok(before !== null && after !== null && Math.abs(before - after) <= 1,
    `the waiting row moved the question from ${before} to ${after}`)

  // Answered in the terminal: the agent moves again and the line goes away.
  people.helperWrites(people.passage(1).text)
  await waitingRow.waitFor({ state: 'detached', timeout: 15000 })
  await reader.settle()
  const frames = await reader.stopRecording()
  const held = judge(frames, { restingGap: reader.restingGap })
  save('waiting.json', { shown, lastKey, before, after, held, frames })
  assert.ok(held.ok, held.problems.join(', '))
  await reader.toNewest()
  await shot('after-answer', reader.page)

  // Getting to the composer can leave the terminal idle. Its clear mark
  // alone must retire the question, even without a new chat or activity.
  people.helperAlive(true)
  people.helperWaitsForYes('waiting at its start screen', 'Choose how to start')
  await waitingRow.filter({ hasText: 'Choose how to start' }).waitFor()
  await shot('startup', reader.page)
  people.helperAtComposer()
  await waitingRow.waitFor({ state: 'detached', timeout: 15000 })
  await reader.load()
  await reader.settle()
  assert.equal(await waitingRow.count(), 0, 'startup question returned after reload')
  assert.deepEqual(reader.pageErrors, [])
  await reader.close()
}
