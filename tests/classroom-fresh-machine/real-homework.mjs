// A real homework on a fresh machine, from the website to Positron and back. A
// made-up student starts it in Chrome, downloads it, opens it in a freshly
// installed Positron where R has none of its packages, runs its first chunk,
// answers another question, presses Sync and submits. The class server is a
// private one on this machine; the homework is fetched from the class site at
// the time and never kept here.
//
//   node real-homework.mjs <Positron executable or .app> <homework page .html> <handout .zip> <evidence folder> <publication folder>
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { chromium } from 'playwright'

const [app, postedPage, handout, evidence, publication] = process.argv.slice(2)
const SERVER = 'http://127.0.0.1:7001', API = `${SERVER}/api/classroom`, COURSE = 'real-homework'
const mac = process.platform === 'darwin', command = mac ? 'Meta' : 'Control'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const post = async (route, body, headers = {}) => (await fetch(API + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })).json()
fs.mkdirSync(evidence, { recursive: true })
let wrong = 0
const report = (ok, what, detail = '') => { if (!ok) wrong++; console.log(`  ${ok ? 'ok     ' : 'FAILED '} ${what}${detail ? `: ${detail}` : ''}`); return ok }

// The class, with the homework as posted except that it names this machine's server.
const files = unzipSync(fs.readFileSync(handout))
const qmdPath = Object.keys(files).find(name => { const [folder, file, more] = name.split('/'); return !more && file === `${folder}.qmd` })
const stem = path.basename(qmdPath, '.qmd')
const here = text => text.replace(/^tlda-classroom-server[ \t]*:.*$/m, `tlda-classroom-server: "${SERVER}"`)
files[qmdPath] = strToU8(here(strFromU8(files[qmdPath])))
const id = /^tlda-classroom-assignment[ \t]*:[ \t]*["']?([^"'\n\r]+)/m.exec(strFromU8(files[qmdPath]))[1]
const handouts = path.join(publication, 'static', 'book', 'homework', 'handouts')
fs.mkdirSync(handouts, { recursive: true })
fs.writeFileSync(path.join(handouts, `${stem}-handout.zip`), zipSync(files))
fs.writeFileSync(path.join(handouts, '..', `${stem}.html`), here(fs.readFileSync(postedPage, 'utf8')))
const { token: instructor } = await post('/courses', { id: COURSE, title: 'Made-up class', preferredName: 'Fern', instructorDisplayName: 'Fern', instructorUniversityLogin: 'fern' }, { authorization: 'Bearer made-up-operator' })
await post(`/courses/${COURSE}/assignments`, { id, title: 'Homework 1', dueAt: '2099-01-21T23:59:00-05:00', bookPageFile: `homework/${stem}.html` }, { 'x-tlda-student-token': instructor })
const { enrollmentToken } = await post(`/courses/${COURSE}/register`, { preferredName: 'Bea', universityLogin: 'bea' })
const headers = { 'x-tlda-student-token': enrollmentToken }
const website = async () => (await (await fetch(`${API}/assignments/${id}/draft/source`, { headers })).json()).document || ''

// On the website, in this machine's own Chrome.
const chrome = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' })
const site = await (await chrome.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } })).newPage()
await site.goto(`${SERVER}/classroom/assignments/${id}/draft/page/?classroomToken=${enrollmentToken}`)
await site.locator('html[data-tlda-notebook="ready"]').waitFor({ timeout: 60_000 })
const fromWebsite = 'Written on the website by a made-up student.', fromEditor = 'Written in Positron by a made-up student.'
const blank = site.locator('.callout-answer').nth(0).locator('.nb-piece, .nb-empty').last()
await blank.scrollIntoViewIfNeeded(); await blank.click()
await site.locator('.callout-answer .cm-content').waitFor()
await site.keyboard.press('Control+End'); if (mac) await site.keyboard.press('Meta+ArrowDown')
await site.keyboard.type(` ${fromWebsite}`)
for (let i = 0; i < 60 && !(await website()).includes(fromWebsite); i++) await sleep(500)
report((await website()).includes(fromWebsite), 'An answer typed on the website is saved')
await site.screenshot({ path: path.join(evidence, 'real-1-website.png') })
await site.locator('.nb-bar .nb-menu > summary').click()
const [download] = await Promise.all([site.waitForEvent('download'), site.getByRole('button', { name: 'Download .zip' }).click()])

// Unpacked as a double-click does, in a folder with a space in its name.
const downloads = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'real-')), 'My Downloads')
fs.mkdirSync(downloads)
const zip = path.join(downloads, '..', download.suggestedFilename())
await download.saveAs(zip)
if (mac) execFileSync('ditto', ['-xk', zip, downloads])
else if (process.platform === 'win32') execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:FROM -DestinationPath $env:INTO'], { env: { ...process.env, FROM: path.resolve(zip), INTO: downloads } })
else execFileSync('unzip', ['-q', zip, '-d', downloads])
const folder = path.join(downloads, fs.readdirSync(downloads).find(name => !name.startsWith('.')))
const qmd = path.join(folder, `${stem}.qmd`), text = () => fs.readFileSync(qmd, 'utf8')
report(text().includes(fromWebsite), 'The downloaded homework has that answer')

// Positron, as it starts the first time.
const settings = path.join({ darwin: path.join(os.homedir(), 'Library', 'Application Support'), win32: process.env.APPDATA }[process.platform] || path.join(os.homedir(), '.config'), 'Positron', 'User')
fs.mkdirSync(settings, { recursive: true })
fs.writeFileSync(path.join(settings, 'settings.json'), JSON.stringify({ 'security.workspace.trust.enabled': false, 'workbench.startupEditor': 'none', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'window.dialogStyle': 'custom', 'extensions.autoUpdate': false }))
const port = 9300 + Math.floor(Math.random() * 500)
const args = ['--password-store=basic', `--remote-debugging-port=${port}`, folder, qmd]
const child = app.endsWith('.app') ? spawn('open', ['-na', app, '--args', ...args], { stdio: 'inherit' }) : spawn(app, args, { stdio: 'ignore' })
let browser, page
for (let i = 0; i < 120 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null) }
for (let i = 0; i < 120 && browser; i++) {
  page = browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().includes('workbench'))
  if (page && await page.locator('.tabs-container .tab').count().catch(() => 0)) break
  await sleep(500)
}
if (!page) { console.log('Positron opened no window.'); process.exit(1) }
const shot = what => page.screenshot({ path: path.join(evidence, `real-${what}.png`) }).catch(() => {})
const said = []
const look = async () => {
  for (const selector of ['.notification-toast .notification-list-item', '.monaco-dialog-box', '.quick-input-title', '.quick-input-message']) for (const shown of await page.locator(selector).allInnerTexts().catch(() => [])) {
    const line = shown.replace(/\s+/g, ' ').trim()
    if (line && !said.includes(line)) { said.push(line); console.log('  EDITOR SAYS:', line.slice(0, 500)) }
  }
}
const until = async (check, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { await look(); if (await check()) return true; await sleep(300) } return false }
const says = pattern => () => said.some(line => pattern.test(line))
const choose = async what => {
  await page.keyboard.press(`${command}+Shift+P`); await page.waitForSelector('.quick-input-widget input')
  await page.keyboard.type(what, { delay: 20 }); await sleep(1500); await page.keyboard.press('Enter')
}
await sleep(15_000)
await shot('2-opened')

// The first chunk, which brings the packages. The Console answers only once it is done.
const lines = text().split(/\r?\n/), first = lines.findIndex(line => /^```\{r/.test(line))
await page.keyboard.press(`${command}+1`); await sleep(300)
await page.keyboard.press('Control+G'); await page.waitForSelector('.quick-input-widget input')
await page.keyboard.type(String(lines.findIndex((line, at) => at > first && !/^#\|/.test(line)) + 1), { delay: 20 }); await sleep(600); await page.keyboard.press('Enter'); await sleep(400)
const panel = () => page.locator('.part.panel').innerText().catch(() => '')
const began = Date.now()
await page.keyboard.press(`${command}+Shift+Enter`)
await until(async () => !/no session running/.test(await panel()), 90_000); await sleep(10_000)
await shot('3-first-chunk')
const marker = path.join(downloads, '..', 'packages.txt').replaceAll('\\', '/')
await choose('Console: Focus on Console View'); await sleep(800)
await page.keyboard.type(`writeLines(c(getwd(), setdiff(c("tidyverse", "knitr", "rmarkdown", "rstudioapi"), rownames(installed.packages()))), "${marker}")`, { delay: 10 }); await page.keyboard.press('Enter')
const answered = await until(() => fs.existsSync(marker), 15 * 60_000)
await sleep(500); await shot('4-first-chunk-done')
const [where, ...missing] = answered ? fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/) : ['']
const errors = (await panel()).split('\n').filter(line => /^\s*(Error\b|! )|can't find|could not find|cannot open/i.test(line))
console.log(`  The Console ends: ${(await panel()).trim().split('\n').slice(-12).join('\n    ')}`)
report(answered && !missing.length && !errors.length, `The first chunk ran in ${Math.round((Date.now() - began) / 1000)} seconds, and R is in ${where || 'nowhere: it never answered'}`, [...(missing.length ? [`still missing ${missing.join(', ')}`] : []), ...errors].join(' '))

// Connect as the class page does, then answer another question here and Sync.
const code = (await post(`/courses/${COURSE}/device-transfer`, { editor: true }, headers)).transferCode
const link = `positron://tlda-labs.tlda-classroom/classroom-code?${new URLSearchParams({ server: SERVER, code })}`
if (mac) spawn('open', [link], { stdio: 'inherit' })
else if (process.platform === 'win32') spawn('rundll32', ['url.dll,FileProtocolHandler', link], { stdio: 'inherit' })
else spawn(app, ['--open-url', '--', link], { stdio: 'ignore' })
if (await until(says(/open this URI|Connected to/i), 30_000)) await page.locator('.monaco-dialog-box').getByRole('button', { name: 'Open', exact: true }).click({ timeout: 3000 }).catch(() => {})
report(await until(says(/Connected to/), 20_000), 'Positron is signed in')
fs.writeFileSync(qmd, text().replace('*(your answer here)*', `${fromEditor}\n\n\`\`\`{r}\nmean(women)\n\`\`\``)); await sleep(3000)
await choose('Homework: Sync')
await until(says(/Synced\.|could not|cannot|not synced|Git/i), 60_000)
const both = document => document.includes(fromWebsite) && document.includes(fromEditor) && !/<{7}/.test(document)
report(both(text()), 'After Sync, the file has both answers')
report(both(await website()), 'After Sync, the website has both answers')
await shot('5-synced')
let shown = false
for (let i = 0; i < 30 && !shown; i++) { shown = (await site.locator('body').innerText()).includes(fromEditor); await sleep(500) }
report(shown, 'The page still open in Chrome shows what was written in Positron')
await site.screenshot({ path: path.join(evidence, 'real-6-website.png') })

await choose('Homework: Submit')
await until(says(/Handed in|Not handed in|didn’t build|Connect to your class/), 240_000)
const built = report(!said.some(line => /didn’t build/.test(line)), 'The homework built')
if (!built) { await shot('7-not-built'); await page.locator('.monaco-dialog-box').getByRole('button', { name: 'Submit anyway' }).click({ timeout: 5000 }).catch(() => {}); await until(says(/Handed in|Not handed in/), 90_000) }
await shot('8-end')
const mine = await fetch(`${API}/assignments/${id}/mine`, { headers })
const receipt = mine.ok ? await mine.json() : null
report(Boolean(receipt), receipt ? `Handed in at ${receipt.submittedAt}` : 'Handed in')
if (receipt) {
  const read = await (await fetch(`${SERVER}/docs/${receipt.contentRef}/${receipt.pagePath}`, { headers })).text()
  report(read.includes(fromWebsite) && read.includes(fromEditor), 'What was handed in shows both answers')
}
await chrome.close()
await browser.close().catch(() => {})
if (app.endsWith('.app')) spawnSync('pkill', ['-f', app]); else child.kill()
console.log(wrong ? `NOT READY: ${wrong} to look at.` : 'READY.')
process.exit(wrong ? 1 : 0)
