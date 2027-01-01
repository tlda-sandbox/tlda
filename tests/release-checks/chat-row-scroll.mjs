import { pathToFileURL } from 'node:url'
import { join } from 'node:path'

const PASSAGE = 'The north bed gets the morning sun.'
const before = Array.from({ length: 12 }, (_, i) => `Bed ${i + 1} is watered before the gate opens.`)
const after = Array.from({ length: 12 }, (_, i) => `Bed ${i + 13} is checked after the gate closes.`)
const source = ['# Garden notes', '', '## Beds', '', ...before.flatMap(line => [line, '']),
  PASSAGE, '', ...after.flatMap(line => [line, ''])].join('\n')
const line = source.split('\n').indexOf(PASSAGE) + 1

export function createScrollProject(origin, createProject) {
  return createProject(origin, { name: 'scroll-garden', title: 'Garden notes', files: [['main.md', source]] })
}

export function compareForScroll(project, mark) {
  return [
    `**\`main.md\`, line ${line}.** ${mark} Specify the morning light. · [Open in Edits](/?project=${project}&edits=1)`,
    '**Now**', `> ${PASSAGE}`, '**Option 1**', '> The north bed gets the **early** morning sun.',
  ].join('\n\n')
}

// Check the mounted rows themselves, irrespective of event type or nesting.
// Floating previews and composer controls are outside the message list.
export function measureChatRowScroll() {
  const rows = [...document.querySelectorAll('.fleet-chat-log [data-chat-item-key]')]
    .filter(row => row.getClientRects().length && row.clientHeight)
  const problems = []
  for (const row of rows) {
    for (const element of [row, ...row.querySelectorAll('*')]) {
      if (element.clientHeight < 1 || element.scrollHeight <= element.clientHeight + 1) continue
      const style = getComputedStyle(element)
      if (!/^(auto|scroll|overlay)$/.test(style.overflowY) || style.visibility !== 'visible' || style.pointerEvents === 'none') continue
      problems.push({
        row: row.dataset.chatItemKey,
        element: element.tagName.toLowerCase() + [...element.classList].map(name => '.' + name).join(''),
        height: element.clientHeight,
        content: element.scrollHeight,
      })
    }
  }
  return { rows: rows.length, problems }
}

export async function measureCompareRow(page) {
  const compare = page.locator('.fleet-chat-log .compare-card').filter({ hasText: PASSAGE }).first()
  await compare.waitFor()
  // An older build adds context asynchronously. Wait for that request's
  // rendered result so checking too early cannot pass the old scroll box.
  if (await compare.getAttribute('data-compare-passages')) {
    await compare.locator('.compare-card__scroll').first().waitFor({ timeout: 12_000 })
  }
  const result = await page.evaluate(measureChatRowScroll)
  if (!result.rows) throw new Error('The compare card never mounted in the chat list')
  return result
}

// Run the same measurement against an earlier app via release-checks --try.
export default async function compareCounterfactual({ page, origin, copy, people, save }) {
  const { createProject } = await import(pathToFileURL(join(copy.appDir, 'tests/release-checks/app-copy.mjs')).href)
  const project = await createScrollProject(copy.origin, createProject)
  const id = await people.helperSays(compareForScroll(project, 'Compare morning light.'))
  await page.goto(`${origin}/?message=${id}&name=reader&pw=1`)
  const result = await measureCompareRow(page)
  save('chat-rows.json', result)
  if (result.problems.length) throw new Error(`A chat row scrolls vertically: ${JSON.stringify(result.problems)}`)
}
