import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { autoDereferenceChatHtml } from '../src/fleet/reference-preview.mjs'

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')

test('prose agent names remain selectable in chat and inbox task ledgers while keeping drag/copy controls intact', () => {
  const html = autoDereferenceChatHtml(
    '<p>Log in to tlda with the name first-chat. Use chat to tell app-chief-vi that you are ready.</p>',
    {
      agents: [
        { id: 'fleet:tlda', friendly_name: 'tlda' },
        { id: 'fleet:07de2806', friendly_name: 'app-chief-vi' },
      ],
    },
  )
  assert.match(html, /<span class="agent-nick [^"]+" data-agent-id="fleet:tlda" data-agent-name="tlda">tlda<\/span>/)
  assert.match(html, /<span class="agent-nick [^"]+" data-agent-id="fleet:07de2806" data-agent-name="app-chief-vi">app-chief-vi<\/span>/)

  const chatCss = read('src/shapes/fleet-chat.css')
  const nickStart = chatCss.indexOf('.fleet-chat-shape .agent-nick {')
  assert.ok(nickStart >= 0)
  const nickBlock = chatCss.slice(nickStart, chatCss.indexOf('}', nickStart) + 1)
  assert.doesNotMatch(nickBlock, /user-select:\s*none/)
  assert.match(nickBlock, /user-select:\s*text/)
  assert.match(nickBlock, /cursor:\s*grab/)
  assert.match(nickBlock, /touch-action:\s*none/)

  const inboxCss = read('src/shapes/fleet-inbox.css')
  const ledgerStart = inboxCss.indexOf('.fleet-inbox-task-ledger :is(.agent-nick')
  assert.ok(ledgerStart >= 0)
  const ledgerEnd = inboxCss.indexOf('.fleet-inbox-task-ledger-entry ul', ledgerStart)
  const ledgerSection = inboxCss.slice(ledgerStart, ledgerEnd)
  // .agent-nick and .ref-chip must not carry user-select: none (WebKit drops
  // user-select: none elements from copied selections).
  const nickAndRefBlock = ledgerSection.slice(0, ledgerSection.indexOf('}') + 1)
  assert.doesNotMatch(nickAndRefBlock, /user-select:\s*none/)
  // .code-block-copy remains excluded from text selection.
  const copyBtnStart = ledgerSection.indexOf('.fleet-inbox-task-ledger .code-block-copy')
  assert.ok(copyBtnStart >= 0)
  const copyBtnBlock = ledgerSection.slice(copyBtnStart, ledgerSection.indexOf('}', copyBtnStart) + 1)
  assert.match(copyBtnBlock, /user-select:\s*none\s*!important/)
  // Draggable inline boxes keep touch-action: none and grab cursor.
  const dragStart = ledgerSection.indexOf('.fleet-inbox-task-ledger.fleet-chat-shape :is(.agent-nick')
  assert.ok(dragStart >= 0)
  const dragBlock = ledgerSection.slice(dragStart, ledgerSection.indexOf('}', dragStart) + 1)
  assert.match(dragBlock, /cursor:\s*grab/)
  assert.match(dragBlock, /touch-action:\s*none/)
})
