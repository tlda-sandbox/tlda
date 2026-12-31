// Run with --try, --project tests/release-checks/examples/paper, --root
// main.tex, and --screens laptop. Uses the real private document pipeline.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { changer } from './reading-holds-still.mjs'

export default async function ({ copy, project, checkout, origin, page, save }) {
  const api = `${copy.origin}/api/projects/${project}`
  const get = async url => {
    const response = await fetch(url)
    assert.ok(response.ok, `${url} answered ${response.status}: ${response.ok ? '' : await response.text()}`)
    return response
  }
  const versions = async () => (await (await get(`${api}/history/shadow?limit=2`)).json()).versions
  const waitForVersion = async before => {
    const deadline = Date.now() + 30000
    do {
      const current = (await versions())[0]
      if (current && current.hash !== before) return current.hash
      await new Promise(resolve => setTimeout(resolve, 150))
    } while (Date.now() < deadline)
    throw new Error('No new shadow build was recorded')
  }
  const pdfText = bytes => execFileSync('pdftotext', ['-', '-'], { input: bytes, encoding: 'utf8' }).replace(/\s+/g, ' ')
  const download = async address => Buffer.from(await (await get(new URL(address, copy.origin))).arrayBuffer())
  const printed = async revision => (await (await get(`${api}/printed?revision=${revision}`)).json())
  const source = readFileSync(join(checkout, 'main.tex'), 'utf8')
  const first = await waitForVersion(null)
  const v1 = `/docs/${project}/history/shadow-${first}/main.pdf`
  const earlyDownload = download(v1).then(bytes => ({ bytes }), error => ({ error }))
  const updated = '% Revised opening\n% Kept with its revision\n% Source lines change too\n' + source
    .replace('\\section{Beds}', '\\section{Water Survey}')
    .replace('The north bed dries first.', 'The southern orchard floods first.')
  await changer(copy, project, { 'main.tex': source })({ 'main.tex': updated })
  const second = await waitForVersion(first)
  const v2 = `/docs/${project}/history/shadow-${second}/main.pdf`
  const early = await earlyDownload
  if (early.error) throw early.error
  const [oldAgain, current, fromLive, report1, report2] = await Promise.all([
    download(v1), download(v2), download(`/docs/${project}/main.pdf`), printed(first), printed(second),
  ])
  assert.deepEqual(oldAgain, early.bytes, 'the first address returned different bytes after the second build')
  assert.deepEqual(fromLive, current, 'the live address did not return the second built revision')
  assert.match(pdfText(oldAgain), /The north bed dries first/)
  assert.doesNotMatch(pdfText(oldAgain), /The southern orchard floods first/)
  assert.match(pdfText(current), /The southern orchard floods first/)
  assert.doesNotMatch(pdfText(current), /The north bed dries first/)
  assert.equal(report1.revision, first)
  assert.equal(report2.revision, second)
  assert.equal(report1.pdf, v1)
  assert.equal(report2.pdf, v2)
  const firstSection = report1.printed.sections.find(section => section.title === 'Beds')
  const secondSection = report2.printed.sections.find(section => section.title === 'Water Survey')
  assert.ok(firstSection && secondSection, 'the two PDFs’ own headings were missing from the printed reports')
  assert.equal(secondSection.line, firstSection.line + 3, 'the source lines did not follow their own revisions')
  const report = await copy.cli(['project', 'printed', project, '--revision', first], checkout)
  assert.ok(report.includes(v1) && report.includes('Beds') && !report.includes('Water Survey'))
  save('revision-pdfs.json', { first, second, firstSection, secondSection, cli: report })
  await page.goto(`${origin}/?project=${project}&name=reader`)
  await page.waitForFunction(() => !!window.__tldaCameraRestoredAt)
  await page.locator('.svg-page-content svg').first().waitFor({ state: 'visible' })
  const contents = page.locator('.phone-toc-btn:visible').first()
  if (await contents.count()) await contents.click()
  const doc = page.locator('.doc-panel-tab:visible', { hasText: 'Document' }).first()
  await doc.waitFor()
  if (!await doc.evaluate(item => item.classList.contains('active'))) await doc.click()
  await page.getByRole('button', { name: 'Download document', exact: true }).click()
  const [file] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('menuitem', { name: 'PDF (.pdf)', exact: true }).click(),
  ])
  assert.deepEqual(readFileSync(await file.path()), current, 'the reader did not download its displayed revision')
}
