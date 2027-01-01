// node bin/release-checks.mjs HEAD --try tests/release-checks/examples/filter-scroll.mjs --screens iphone,ipad
import { drawChats } from './app-copy.mjs'
import { writeHistory } from './chat-holds-still.mjs'
import { HELPER, OTHER_HELPER, READER } from './people.mjs'
import { judge, Reader } from './reader.mjs'

export default async function check({ browser, origin, project, screen, people, save }) {
  await writeHistory(people)
  const direct = people.passage(1), other = people.passage(1)
  await people.helperSays(direct.text)
  await people.helperSays(other.text, { to: OTHER_HELPER.name })
  const failures = []
  for (const look of ['roomy', 'compact']) {
    await drawChats(origin, READER.id, look)
    const reader = await Reader.open({ browser, origin, project, screen, seat: look, mode: 'quiet' })
    const { page } = reader
    try {
      for (const all of [true, false]) {
        const label = look + (all ? '-to-all' : '-to-direct')
        // The last message is visible only in All. Start dragging on the
        // first frame that actually shows the selected conversation's end.
        const { mark, before, waiting } = await page.evaluate(async ({ name, all, direct, other, look }) => {
          const editor = window.__tldraw_editor__
          const { id, type } = editor.getShape(window.__checksPanel.id)
          const view = window.__painted
          if (!!view.panel().closest('.fleet-chat-shape--roomy') !== (look === 'roomy')) throw Error('Wrong chat look')
          const filter = all ? [[['from', name]], [['to', name]]] : [[['dm', name]]]
          const old = view.visibleMarks().find(item => item.top > 0 && item.top < view.panel().clientHeight / 2)
          if (!old) throw Error('There was no visible message to track before switching')
          const waiting = []
          editor.updateShape({ id, type, props: { filter } })
          const deadline = performance.now() + 15000
          while (performance.now() < deadline) {
            await new Promise(requestAnimationFrame)
            const log = view.panel()
            if (!log?.hasAttribute('data-chat-tail-pinned') || view.visibleMarks().at(-1)?.mark !== (all ? other : direct)) {
              const top = view.position(old.mark)
              waiting.push({ at: performance.now(), shift: top == null ? null : top - old.top })
              continue
            }
            const text = view.visibleMarks().find(item => item.top > 10 && item.top < log.clientHeight / 2)
            if (!text) continue
            await view.finger(-171)
            view.start(text.mark)
            return { mark: text.mark, before: text.top, waiting }
          }
          throw Error('The new filter did not open on its newest message')
        }, { name: HELPER.name, all, direct: direct.mark, other: other.mark, look })
        await page.waitForFunction(() => window.__painted.count() >= 15)
        await reader.settle()
        const frames = await reader.stopRecording()
        const verdict = judge(frames, { restingGap: reader.restingGap })
        if (look === 'roomy' && waiting.some(frame => frame.shift == null || Math.abs(frame.shift) > 1)) {
          verdict.problems.push('The old message moved or disappeared while waiting for the new filter')
        }
        const distance = frames.at(-1)?.top - before
        if (!(Math.abs(distance - 171) <= 1)) verdict.problems.push('After a 171 px drag the words moved ' + distance + ' px')
        if (frames.some(frame => frame.following)) verdict.problems.push('The chat returned to the end after the drag')
        save(label + '.json', { mark, before, waiting, distance, frames })
        console.log(screen, label, distance, verdict.problems)
        for (const problem of verdict.problems) failures.push(label + ' ' + problem)
      }
    } finally {
      await reader.close()
    }
  }
  if (failures.length) throw Error(failures.join('\n'))
}
