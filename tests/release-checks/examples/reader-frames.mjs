// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/reader-frames.mjs
// Exercise the recorder on a real, scrolled chat. Change only the test
// passage in this browser, without sending an edit or changing the log.
import assert from 'node:assert/strict'
import { createDocument, drawChats } from './app-copy.mjs'
import { READER } from './people.mjs'
import { judge, Reader } from './reader.mjs'

export default async function check({ browser, project, screen, copy, origin, people, save }) {
  await createDocument(copy.origin, 'orchard')
  await drawChats(copy.origin, READER.id, 'roomy')
  await people.readerSays('Which beds are planted?')
  for (let i = 0; i < 24; ++i) await people.helperSays(people.passage(2).text)
  const reader = await Reader.open({ browser, project, screen, origin, seat: 'control', mode: 'quiet', place: 'the front page' })
  try {
    const mark = await reader.readNearNewest(350)
    const rest = await reader.position(mark)
    assert.ok(rest != null)
    for (const trial of ['stable', 'shift', 'missing', 'replaced']) {
      const frames = await reader.page.evaluate(async ({ mark, trial }) => {
        const recorder = window.__painted
        const target = recorder.find(mark)
        const row = target.closest('[data-chat-item-key]')
        const text = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
        let word
        do { word = text.nextNode() } while (!word.data.includes(mark))
        const original = word.data
        const hide = () => { word.data = original.replace(mark, 'p' + mark.slice(1)) }
        const show = () => { word.data = original }
        const translate = row.style.translate
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
        try {
          hide()
          recorder.start(mark)
          await frame()
          await frame()
          // Reveal the mark after the recorder starts its next frame but
          // before paint. A one-frame error here must not get skipped.
          show()
          if (trial === 'shift') row.style.translate = '0 6px'
          await frame()
          row.style.translate = translate
          await frame()
          if (trial === 'missing') hide()
          if (trial === 'replaced') {
            // Replace the passage after layout, while reports for that
            // frame may still be queued. It stays visible in every paint.
            for (let n = 0; n < 12; n++) {
              await new Promise(resolve => {
                const afterLayout = new IntersectionObserver(() => {
                  afterLayout.disconnect()
                  const replacement = target.cloneNode(true)
                  target.replaceWith(replacement)
                  requestAnimationFrame(() => { replacement.replaceWith(target); resolve() })
                })
                afterLayout.observe(row)
              })
            }
          }
          await frame()
          show()
          for (let i = 0; i < 16; ++i) await frame()
          return recorder.stop()
        } finally {
          row.style.translate = translate
          show()
        }
      }, { mark, trial })
      save(trial + '.json', frames)
      const first = frames.findIndex(frame => frame.panel && frame.top !== null)
      assert.ok(first > 0, 'The opening starts with the mark absent')
      const result = judge(frames.slice(first), reader)
      console.log(screen, trial, JSON.stringify(result))
      assert.ok(Math.abs(frames[first].top - rest - (trial === 'shift' ? 6 : 0)) < 1)
      if (trial === 'stable' || trial === 'replaced') assert.deepEqual(result.problems, [])
      else if (trial === 'shift') assert.deepEqual(result.problems, ['the text being read moved 6 px up'])
      else {
        assert.equal(result.missing, 1)
        assert.match(result.problems.join(' '), /text being read disappeared/)
      }
    }
    assert.deepEqual(reader.pageErrors, [])
  } finally { await reader.close() }
}
