// Run with --try, --project tests/release-checks/examples/paper, --root
// main.tex, and --screens laptop. Uses the real private document pipeline.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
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

  // Open the controls while the first SVG is still on the wire.
  let releasePage
  const held = new Promise(resolve => { releasePage = resolve })
  const pageSvg = '**/main-page-*.svg*'
  await page.route(pageSvg, async route => { await held; await route.continue() })
  await page.goto(`${origin}/?project=${project}&name=reader`, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => !!window.__tldaCameraRestoredAt)
  const contents = page.locator('.phone-toc-btn:visible').first()
  if (await contents.count()) await contents.click()
  const doc = page.locator('.doc-panel-tab:visible', { hasText: 'Document' }).first()
  await doc.waitFor()
  if (!await doc.evaluate(item => item.classList.contains('active'))) await doc.click()
  await page.getByRole('button', { name: 'Download document', exact: true }).click()
  assert.equal(await page.locator('.svg-page-content svg').count(), 0)
  const ready = page.waitForEvent('download')
  await page.getByRole('menuitem', { name: 'PDF (.pdf)', exact: true }).click()
  releasePage()
  const file = await ready
  await page.unroute(pageSvg)
  assert.deepEqual(readFileSync(await file.path()), current, 'the reader did not download its displayed revision')

  const projectDir = join(copy.env.PROJECTS_DIR, project)
  const cachedVersions = () => readdirSync(join(projectDir, 'history'))
    .filter(name => /^print-[a-f0-9]{40}$/.test(name)).map(name => name.slice(6)).sort()
  const latest = [first, second]
  let text = updated
  for (const word of ['third', 'fourth']) {
    const next = updated.replace('The southern orchard', `The ${word} southern orchard`)
    await changer(copy, project, { 'main.tex': text })({ 'main.tex': next })
    const revision = await waitForVersion(latest.at(-1))
    latest.push(revision)
    await download(`/docs/${project}/history/shadow-${revision}/main.pdf`)
    text = next
  }
  assert.deepEqual(cachedVersions(), latest.slice(1).sort(), 'exactly three recently used PDFs should remain')
  const regenerated = await download(v1)
  assert.equal(pdfText(regenerated), pdfText(oldAgain), 'the evicted version should recompile from its own input')
  assert.equal(cachedVersions().length, 3)
  assert.ok(cachedVersions().includes(first))
  assert.equal((await fetch(`${copy.origin}/docs/${project}/main.pdf?saved=latest`)).status, 409)

  // A pre-versioning export is a saved artifact with an unknown build, even
  // when the old project still has normal target metadata.
  const oldPdf = join(projectDir, 'output', 'main.pdf')
  mkdirSync(join(projectDir, 'output'), { recursive: true })
  writeFileSync(oldPdf, current)
  const date = new Date('2026-10-15T12:00:00Z')
  utimesSync(oldPdf, date, date)
  const shadowGit = join(projectDir, 'shadow-repo', '.git')
  renameSync(shadowGit, `${shadowGit}-held`)
  let saved
  try {
    const legacy = await fetch(`${copy.origin}/docs/${project}/main.pdf`, { redirect: 'manual' })
    assert.equal(legacy.status, 307)
    saved = legacy.headers.get('location')
    const savedResponse = await get(new URL(saved, copy.origin))
    assert.match(savedResponse.headers.get('content-disposition'), /main-saved-2026-10-15\.pdf/)
    assert.deepEqual(Buffer.from(await savedResponse.arrayBuffer()), current)
    const legacyReport = await (await get(`${api}/printed`)).json()
    assert.equal(legacyReport.pdf, saved)
    assert.equal(legacyReport.savedAt, date.toISOString())
    assert.equal(legacyReport.revision, null)
    assert.equal(legacyReport.printed, null)
    assert.equal((await fetch(new URL(saved.replace(/=\d+$/, '=0'), copy.origin))).status, 404)
  } finally {
    renameSync(`${shadowGit}-held`, shadowGit)
  }
  save('revision-pdfs.json', { first, second, firstSection, secondSection, cli: report, cachedVersions: cachedVersions(), saved })
}
