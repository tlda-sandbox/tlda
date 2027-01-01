import { HELPER, OTHER_HELPER } from './people.mjs'

// Include the agent's outbound chat in the feed. A DM filter would hide the
// very message that could be mistaken for a reply to this reader.
export async function checkOtherRecipient({ reader, people }) {
  const { page } = reader
  const previous = await page.evaluate(name => {
    const editor = window.__tldraw_editor__
    const { id, type, props } = editor.getShape(window.__checksPanel.id)
    editor.updateShape({ id, type, props: { filter: [[['from', name]], [['to', name]]] } })
    return { id, type, props: { filter: props.filter } }
  }, HELPER.name)
  try {
    await reader.settle()
    const focus = await page.evaluate(() => window.__painted.panel()?.closest('.fleet-chat-shape--roomy')?.dataset.focus)
    if (focus !== 'discussion-thinking') throw new Error(`Expected Roomy with work folded, got ${focus || 'no Roomy chat'}`)
    const question = people.passage(1), note = people.passage(1), answer = people.passage(1)
    await people.readerSays(question.text)
    await reader.waitToArrive(question.mark)
    people.helperStatus('thinking')
    await people.helperSays(note.text, { to: OTHER_HELPER.name })
    await reader.waitToArrive(note.mark)
    people.helperWrites(answer.text)
    await reader.waitToArrive(answer.mark)
    people.helperStatus('idle')

    // The answer must be readable without expanding the work or changing focus.
    await page.waitForFunction(mark => {
      const log = window.__painted.panel()
      if (!log?.innerText.includes(mark)) return false
      return ![...log.querySelectorAll('.roomy-work')].some(card => card.innerText.includes(mark))
    }, answer.mark, { timeout: 15_000 }).catch(error => {
      if (error.name !== 'TimeoutError') throw error
      throw new Error(`The agent sent ${note.mark} to ${OTHER_HELPER.name}. Its terminal answer ${answer.mark} reached the page but never appeared as a reply to the reader.`)
    })
  } finally {
    await page.evaluate(shape => { window.__tldraw_editor__.updateShape(shape) }, previous)
  }
}
