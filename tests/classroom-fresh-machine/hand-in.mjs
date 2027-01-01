// Hands in a made-up homework from a real, freshly installed editor, the way a
// student does, against a private Classroom server on this machine. It prints
// everything the editor says and exits 0 only when the server holds the work.
// Given the folder the server reads its published homework from, it first works on
// the homework in both places and presses Sync.
//
//   node hand-in.mjs <editor executable or .app> <homework.qmd> <evidence folder> [publication folder]
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { chromium } from 'playwright'

const [app, sourceQmd, evidence, publication] = process.argv.slice(2)
const API = 'http://127.0.0.1:7001/api/classroom', COURSE = 'gardening'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const post = async (route, body, headers = {}) => (await fetch(API + route, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })).json()

const { token: instructor } = await post('/courses', { id: COURSE, title: 'Gardening', preferredName: 'Fern', instructorDisplayName: 'Fern', instructorUniversityLogin: 'fern' }, { authorization: 'Bearer made-up-operator' })
const name = `${path.basename(app).replace(/\W/g, '')}-${path.basename(sourceQmd, '.qmd')}-${Date.now().toString(36)}`.toLowerCase()
const { enrollmentToken } = await post(`/courses/${COURSE}/register`, { preferredName: 'Bea', universityLogin: name })
const homeworkIn = qmd => fs.readFileSync(qmd, 'utf8').match(/tlda-classroom-assignment: "([^"]+)"/)[1]
const assignment = homeworkIn(sourceQmd)
// The first run opens the class, and gives both homeworks their places in it.
for (const id of instructor ? ['homework-plain', 'homework-with-r'].map(folder => homeworkIn(path.join(import.meta.dirname, folder, `${folder}.qmd`))) : []) {
  await post(`/courses/${COURSE}/assignments`, { id, title: id, dueAt: '2027-01-21T23:59:00-05:00' }, { 'x-tlda-student-token': instructor })
}

// The homework as the class site posts it: its page, and the files students download.
if (publication) {
  const stem = path.basename(sourceQmd, '.qmd'), handouts = path.join(publication, 'static', 'book', 'homework', 'handouts')
  fs.mkdirSync(handouts, { recursive: true })
  fs.writeFileSync(path.join(handouts, '..', `${stem}.html`), '<!doctype html><title>Homework</title><main></main>')
  fs.writeFileSync(path.join(handouts, `${stem}-handout.zip`), zipSync({ [`${stem}/${stem}.qmd`]: strToU8(fs.readFileSync(sourceQmd, 'utf8')) }))
  await post(`/courses/${COURSE}/assignments`, { id: assignment, title: 'Made-up homework', dueAt: '2099-01-21T23:59:00-05:00', bookPageFile: `homework/${stem}.html` }, { 'x-tlda-student-token': instructor })
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hand-in-'))
const folder = path.join(home, path.basename(path.dirname(sourceQmd)))
fs.cpSync(path.dirname(sourceQmd), folder, { recursive: true })
const qmd = path.join(folder, path.basename(sourceQmd))
// The editor's own profile, because the system's link handler opens that one.
const product = /positron/i.test(app) ? 'Positron' : /cursor/i.test(app) ? 'Cursor' : 'Code'
const scheme = { Positron: 'positron', Cursor: 'cursor', Code: 'vscode' }[product]
const settings = path.join({ darwin: path.join(os.homedir(), 'Library', 'Application Support'), win32: process.env.APPDATA }[process.platform] || path.join(os.homedir(), '.config'), product, 'User')
fs.mkdirSync(settings, { recursive: true })
fs.writeFileSync(path.join(settings, 'settings.json'), JSON.stringify({ 'security.workspace.trust.enabled': false, 'workbench.startupEditor': 'none', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'window.dialogStyle': 'custom', 'extensions.autoUpdate': false }))
fs.mkdirSync(evidence, { recursive: true })

const port = 9300 + Math.floor(Math.random() * 500)
const args = ['--password-store=basic', `--remote-debugging-port=${port}`, folder, qmd]
// On a Mac, `open` starts it as Finder does, without this terminal's PATH.
const child = app.endsWith('.app') ? spawn('open', ['-na', app, '--args', ...args], { stdio: 'inherit' }) : spawn(app, args, { stdio: 'ignore' })
child.on('error', error => console.log('could not start the editor:', error.message))

let browser
for (let i = 0; i < 120 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null) }
if (!browser) {
  // The screen itself, since the editor's window cannot be reached to ask.
  const picture = path.join(evidence, `${name}-screen.png`)
  if (process.platform === 'darwin') spawnSync('screencapture', ['-x', picture])
  if (process.platform === 'win32') spawnSync('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[Windows.Forms.SystemInformation]::VirtualScreen; $i=New-Object Drawing.Bitmap $b.Width,$b.Height; [Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location,[Drawing.Point]::Empty,$b.Size); $i.Save('${picture}')`])
  const running = process.platform === 'win32' ? spawnSync('tasklist', [], { encoding: 'utf8' }).stdout : spawnSync('ps', ['-axo', 'comm'], { encoding: 'utf8' }).stdout
  console.log(`The editor's window could not be reached in a minute. ${product} is ${new RegExp(product, 'i').test(running) ? 'running' : 'not running'}.`)
  process.exit(1)
}
let page
for (let i = 0; i < 120; i++) {
  page = browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().includes('workbench'))
  if (page && await page.locator('.tabs-container .tab').count().catch(() => 0)) break
  await sleep(500)
}
if (!page) { console.log('The editor opened no window:', browser.contexts().flatMap(context => context.pages()).map(candidate => candidate.url())); process.exit(1) }
const said = []
const look = async () => {
  for (const selector of ['.notification-toast .notification-list-item', '.monaco-dialog-box', '.quick-input-message']) {
    for (const text of await page.locator(selector).allInnerTexts().catch(() => [])) {
      const line = text.replace(/\s+/g, ' ').trim()
      if (line && !said.includes(line)) { said.push(line); console.log('  EDITOR SAYS:', line.slice(0, 700)) }
    }
  }
}
const until = async (pattern, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { await look(); if (said.some(line => pattern.test(line))) return true; await sleep(250) } return false }
await sleep(20_000)
await page.screenshot({ path: path.join(evidence, `${name}-first-window.png`) })
// VS Code's first window asks to sign in to GitHub over the editor.
for (const button of ['Continue without Signing In', 'Get Started']) await page.getByText(button, { exact: true }).click({ timeout: 3000 }).catch(() => {})
await sleep(1500)
// Connect as the class page does: a link with a one-use code, opened by the system.
const code = (await post(`/courses/${COURSE}/device-transfer`, { editor: true }, { 'x-tlda-student-token': enrollmentToken })).transferCode
const link = `${scheme}://tlda-labs.tlda-classroom/classroom-code?${new URLSearchParams({ server: 'http://127.0.0.1:7001', code })}`
if (process.platform === 'darwin') spawn('open', [link], { stdio: 'inherit' })
else if (process.platform === 'win32') spawn('rundll32', ['url.dll,FileProtocolHandler', link], { stdio: 'inherit' })
else spawn(app, ['--open-url', '--', link], { stdio: 'ignore' })
if (await until(/open this URI|Connected to/i, 30_000)) await page.locator('.monaco-dialog-box').getByRole('button', { name: 'Open', exact: true }).click({ timeout: 3000 }).catch(() => {})
await until(/Connected to/, 20_000)
await page.screenshot({ path: path.join(evidence, `${name}-connected.png`) })
const choose = async command => {
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+P' : 'Control+Shift+P')
  await page.waitForSelector('.quick-input-widget input')
  await page.keyboard.type(command, { delay: 20 }); await sleep(1500)
  await page.screenshot({ path: path.join(evidence, `${name}-${command.replace(/\W+/g, '-').toLowerCase()}.png`) })
  await page.keyboard.press('Enter')
}

let synced = true
if (publication) {
  const draft = `${API}/assignments/${assignment}/draft/source`, headers = { 'content-type': 'application/json', 'x-tlda-student-token': enrollmentToken }
  const website = async () => (await fetch(draft, { headers })).json()
  const posted = await website()
  // One answer is written on the website and the other in the editor's file.
  const sent = await fetch(draft, { method: 'PUT', headers, body: JSON.stringify({ document: posted.document?.replace('Seven.', 'Seven, as the website says.'), revision: posted.revision, changeId: crypto.randomUUID() }) })
  if (!sent.ok) console.log('the website did not save:', sent.status, posted.error || await sent.text())
  fs.writeFileSync(qmd, fs.readFileSync(qmd, 'utf8').replace('Two.', 'Two, as the editor says.'))
  await sleep(3000)
  await choose('Homework: Sync')
  await until(/Synced\.|could not|cannot|not synced|Git/i, 60_000)
  const both = text => /Seven, as the website says\./.test(text) && /Two, as the editor says\./.test(text) && !/<{7}/.test(text)
  const there = (await website()).document || '', here = fs.readFileSync(qmd, 'utf8')
  synced = both(there) && both(here)
  console.log(synced ? 'SYNCED BOTH WAYS' : `NOT SYNCED. The website has both answers: ${both(there)}. The file has both answers: ${both(here)}.`)
  await page.screenshot({ path: path.join(evidence, `${name}-synced.png`) })
}

await choose('Homework: Submit')
if (await until(/Handed in|Not handed in|didn’t build|Connect to your class/, 150_000) && said.some(line => /didn’t build/.test(line))) {
  await page.screenshot({ path: path.join(evidence, `${name}-not-built.png`) })
  await page.locator('.monaco-dialog-box').getByRole('button', { name: 'Submit anyway' }).click()
  await until(/Handed in|Not handed in/, 90_000)
}
await page.screenshot({ path: path.join(evidence, `${name}-end.png`) })
const mine = await fetch(`${API}/assignments/${assignment}/mine`, { headers: { 'x-tlda-student-token': enrollmentToken } })
console.log(mine.ok ? `HANDED IN at ${(await mine.json()).submittedAt}` : 'NOT HANDED IN')
await browser.close().catch(() => {})
// `open` started it on a Mac, so it is not ours to kill by its process, and left
// running it would take the next homework into the window already open.
if (app.endsWith('.app')) {
  for (let i = 0; i < 40 && spawnSync('pkill', ['-f', app]).status === 0; i++) await sleep(500)
  await sleep(2000)
}
else child.kill()
process.exit(mine.ok && synced ? 0 : 1)
