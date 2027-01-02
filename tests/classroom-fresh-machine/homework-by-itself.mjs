// A real homework in a freshly installed Positron, with no class server to
// reach and nobody signed in: only the .qmd is opened, and its chunks are run
// with their own shortcut while R is working in another folder. Then an answer
// is written and "Zip for submission" makes the file a student would hand in.
//
// The first chunk installs the packages R doesn't have, and says so; how long
// that takes is reported. With NO_INTERNET=1, R cannot reach anything, and what
// counts is that the student is told so plainly. With CONSOLE_SHOWS, only the
// chunks are run, and the last one has to print that.
//
//   node homework-by-itself.mjs <Positron executable or .app> <homework ZIP> <evidence folder> [folder of another homework to have open]
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { unzipSync, strFromU8 } from 'fflate'
import { chromium } from 'playwright'

const [app, zip, evidence, other] = process.argv.slice(2)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const mac = process.platform === 'darwin', command = mac ? 'Meta' : 'Control'
fs.mkdirSync(evidence, { recursive: true })

// Unpacked as a double-click does, in a folder with a space in its name.
const downloads = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'by-itself-')), 'My Downloads')
fs.mkdirSync(downloads)
if (mac) execFileSync('ditto', ['-xk', zip, downloads])
else if (process.platform === 'win32') execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:FROM -DestinationPath $env:INTO'], { env: { ...process.env, FROM: path.resolve(zip), INTO: downloads } })
else for (const [name, bytes] of Object.entries(unzipSync(fs.readFileSync(zip)))) if (!name.endsWith('/')) { fs.mkdirSync(path.dirname(path.join(downloads, name)), { recursive: true }); fs.writeFileSync(path.join(downloads, name), bytes) }
const folder = path.join(downloads, fs.readdirSync(downloads).find(name => !name.startsWith('.')))
const stem = path.basename(folder), qmd = path.join(folder, `${stem}.qmd`), name = `${stem}${other ? '-other-folder-open' : ''}`
const source = fs.readFileSync(qmd, 'utf8')

const settings = process.env.EDITOR_PROFILE ? path.join(process.env.EDITOR_PROFILE, 'User')
  : path.join({ darwin: path.join(os.homedir(), 'Library', 'Application Support'), win32: process.env.APPDATA }[process.platform] || path.join(os.homedir(), '.config'), 'Positron', 'User')
fs.mkdirSync(settings, { recursive: true })
fs.writeFileSync(path.join(settings, 'settings.json'), JSON.stringify({ 'security.workspace.trust.enabled': false, 'workbench.startupEditor': 'none', 'telemetry.telemetryLevel': 'off', 'update.mode': 'none', 'window.dialogStyle': 'custom', 'extensions.autoUpdate': false }))
// R reads this whichever way the editor was started.
const renviron = path.join(execFileSync('Rscript', ['-e', 'cat(path.expand("~"))'], { encoding: 'utf8' }).trim(), '.Renviron')
if (process.env.NO_INTERNET) fs.writeFileSync(renviron, 'http_proxy=http://127.0.0.1:9\nhttps_proxy=http://127.0.0.1:9\nno_proxy=\n')
// A Mac still closing the one before opens no window for this one.
if (app.endsWith('.app')) for (let i = 0; i < 30 && spawnSync('pkill', ['-9', '-f', `${app}/Contents`]).status === 0; i++) await sleep(1000)
const port = 9300 + Math.floor(Math.random() * 500)
const args = ['--password-store=basic', `--remote-debugging-port=${port}`, ...(process.env.EDITOR_ARGS || '').split(' ').filter(Boolean), ...(other ? [path.resolve(other)] : []), qmd]
const child = app.endsWith('.app') ? spawn('open', ['-na', app, '--args', ...args], { stdio: 'inherit' }) : spawn(app, args, { stdio: 'ignore', detached: process.platform !== 'win32' })

let browser, page
for (let i = 0; i < 300 && !browser; i++) { await sleep(500); browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => null) }
if (!browser) { console.log('Positron never opened.'); process.exit(1) }
for (let i = 0; i < 300; i++) {
  page = browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().includes('workbench'))
  if (page && await page.locator('.tabs-container .tab').count().catch(() => 0)) break
  await sleep(500)
}
if (!page) { console.log('Positron opened no window.'); process.exit(1) }
const shot = what => page.screenshot({ path: path.join(evidence, `${name}-${what}.png`) }).catch(() => {})
const said = []
const look = async () => {
  for (const selector of ['.notification-toast .notification-list-item', '.monaco-dialog-box', '.quick-input-title']) for (const text of await page.locator(selector).allInnerTexts().catch(() => [])) {
    const line = text.replace(/\s+/g, ' ').trim()
    if (line && !said.includes(line)) { said.push(line); console.log('  EDITOR SAYS:', line.slice(0, 500)) }
  }
}
const until = async (check, ms) => { for (const end = Date.now() + ms; Date.now() < end;) { await look(); if (await check()) return true; await sleep(300) } return false }
const choose = async what => {
  await page.keyboard.press(`${command}+Shift+P`); await page.waitForSelector('.quick-input-widget input')
  await page.keyboard.type(what, { delay: 20 }); await sleep(1500); await page.keyboard.press('Enter')
}
const toLine = async line => {
  await page.keyboard.press(`${command}+1`); await sleep(300)
  await page.keyboard.press('Control+G'); await page.waitForSelector('.quick-input-widget input')
  await page.keyboard.type(String(line), { delay: 20 }); await sleep(600); await page.keyboard.press('Enter'); await sleep(400)
}
let wrong = 0
const report = (ok, what, detail = '') => { if (!ok) wrong++; console.log(`  ${ok ? 'ok     ' : 'FAILED '} ${what}${detail ? `: ${detail}` : ''}`) }
console.log(`== ${stem}, ${other ? 'with the folder of another homework open' : 'with only its file open'}`)
await sleep(15_000)
await shot('1-opened')

/** Run what is typed at the Console's own prompt, and give back what it printed after it. */
const ask = async code => {
  await choose('Console: Focus on Console View'); await sleep(800)
  await page.keyboard.type(code, { delay: 10 }); await page.keyboard.press('Enter')
}
const lines = source.split(/\r?\n/)
const chunks = lines.flatMap((line, at) => /^```\{r/.test(line) ? [{ at: at + 1, body: lines.slice(at + 1, lines.indexOf('```', at + 1)) }] : [])
const label = chunk => chunk.body.find(line => /^#\| *label:/.test(line))?.replace(/^#\| *label: */, '') || `line ${chunk.at}`
const reads = chunks.find(chunk => chunk.body.some(line => /read\.csv|read_csv/.test(line)))
const plots = chunks.find(chunk => chunk.body.some(line => /ggplot\(/.test(line)))
const wanted = process.env.EVERY_CHUNK ? chunks : [...new Set([chunks[0], reads, plots].filter(Boolean))]
const seen = new Set()
const done = fs.mkdtempSync(path.join(os.tmpdir(), 'ran-'))
for (const [i, chunk] of wanted.entries()) {
  await toLine(chunk.at + 1 + chunk.body.findIndex(line => !/^#\|/.test(line)))
  const pressed = Date.now()
  await page.keyboard.press(`${command}+Shift+Enter`)
  if (!i) {
    // A slow computer may not have found R yet, and then the key starts nothing.
    // So it is pressed again, as a person would, and last of all Start Session.
    // Only R's own greeting or prompt says that it runs: the Console can be empty for a while first.
    const idle = async () => !/R version \d|^\s*[>+]\s/m.test(await page.locator('.part.panel').innerText().catch(() => ''))
    let presses = 1
    for (; !await until(async () => !await idle(), 45_000) && presses < 5; presses++) {
      await toLine(chunk.at + 1 + chunk.body.findIndex(line => !/^#\|/.test(line)))
      await page.keyboard.press(`${command}+Shift+Enter`)
    }
    if (await idle()) {
      await page.locator('.part.panel').getByText('Start Session').click()
      await sleep(8000)
      await shot('2-start-session')
      console.log('  Start Session offers:', (await page.locator('.quick-input-widget').innerText().catch(() => 'nothing')).replace(/\s+/g, ' ').slice(0, 400))
      report(false, `R starts when a chunk is run, pressed ${presses} times`)
      process.exit(1)
    }
    if (presses > 1) console.log(`  R started only after Run was pressed ${presses} times.`)
    await sleep(10_000)
  }
  await sleep(3000)
  const marker = path.join(done, String(i)).replaceAll('\\', '/')
  await ask(`writeLines(getwd(), "${marker}")`)
  // A question here would mean that R stopped to ask something.
  const answered = await until(() => fs.existsSync(marker), i ? 60_000 : 20 * 60_000)
  const took = Math.round((Date.now() - pressed) / 1000)
  await sleep(300)
  // What the Console shows is what the student sees.
  const shown = await page.locator('.part.panel').innerText().catch(() => '')
  const errors = shown.split('\n').filter(line => /^\s*(Error\b|! )|can't find|could not find|cannot open/i.test(line)).filter(line => !seen.has(line))
  errors.forEach(line => seen.add(line))
  if (!i) console.log(`  The first chunk took ${took} s, with R starting. The Console shows:\n${shown.split('\n').filter(line => line.trim()).slice(-14).map(line => `    | ${line}`).join('\n')}`)
  if (process.env.NO_INTERNET) {
    report(/can.t reach the internet/i.test(shown), 'With no internet, the student is told so')
    await shot('2-no-internet')
    break
  }
  report(answered && !errors.length, `The chunk “${label(chunk)}” ran; R is in ${answered ? fs.readFileSync(marker, 'utf8').trim() : 'nowhere: it never answered'}`, errors.join(' '))
  await shot(`2-chunk-${i + 1}`)
}
if (process.env.CONSOLE_SHOWS) {
  const shown = await page.locator('.part.panel').innerText().catch(() => ''), want = process.env.CONSOLE_SHOWS
  report(shown.includes(want), `The Console shows “${want}”`, shown.split('\n').filter(line => /the answer is/.test(line)).slice(-1).join(''))
}
if (process.env.NO_INTERNET || process.env.CONSOLE_SHOWS) { if (process.env.NO_INTERNET) fs.rmSync(renviron, { force: true }); await browser.close().catch(() => {}); if (app.endsWith('.app')) spawnSync('pkill', ['-f', app]); else if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f']); else try { process.kill(-child.pid) } catch { child.kill() }; await sleep(4000); process.exit(wrong ? 1 : 0) }
const installed = path.join(done, 'packages').replaceAll('\\', '/')
await ask(`writeLines(as.character(c(requireNamespace("rstudioapi", quietly = TRUE), "rstudioapi" %in% rownames(installed.packages()), getwd())), "${installed}")`)
await until(() => fs.existsSync(installed), 20_000); await sleep(300)
console.log('  rstudioapi loads, is installed, and R is in:', fs.existsSync(installed) ? fs.readFileSync(installed, 'utf8').trim().split(/\r?\n/).join(', ') : 'R never answered')

// Answer a question, and make the file to hand in.
const words = 'Written by a made-up student.'
const blank = lines.findIndex((line, at) => /^::: \{#ans-/.test(line) && lines.slice(at, at + 4).some(next => /your answer here/.test(next)))
await toLine(lines.findIndex((line, at) => at > blank && /your answer here/.test(line)) + 1)
await page.keyboard.press('End'); await page.keyboard.press('Shift+Home')
await page.keyboard.type(words, { delay: 10 }); await page.keyboard.press(`${command}+S`); await sleep(1500)
report(fs.readFileSync(qmd, 'utf8').includes(words), 'An answer is written and saved')
fs.writeFileSync(qmd, fs.readFileSync(qmd, 'utf8').replace(words, `${words}\n\n\`\`\`{r}\nplot(1:3)\n\`\`\``)); await sleep(1500)
await choose('Homework: Zip for submission')
const made = path.join(folder, `${stem}-submission.zip`)
for (const end = Date.now() + 180_000; Date.now() < end && !fs.existsSync(made);) {
  await look()
  const dialog = page.locator('.monaco-dialog-box')
  if (await dialog.count()) { await shot('3-asked'); await dialog.getByRole('button', { name: 'Zip anyway' }).click({ timeout: 2000 }).catch(() => {}) }
  await sleep(400)
}
await sleep(2000); await look(); await shot('4-zipped')
if (fs.existsSync(made)) {
  const files = unzipSync(fs.readFileSync(made)), names = Object.keys(files), html = names.find(file => file.endsWith(`${stem}.html`))
  const pageText = html ? strFromU8(files[html]) : ''
  const pictures = names.filter(file => /\.(png|svg|jpe?g)$/i.test(file)).length + (pageText.match(/<img[^>]+src="data:image/g) || []).length
  console.log(`  The file: ${path.basename(made)}, ${Math.round(fs.statSync(made).size / 1024)} KB, ${names.length} files`)
  fs.copyFileSync(made, path.join(evidence, `${name}-submission.zip`))
  report(pageText.includes(words), 'It has the page, with the answer in it')
  report(names.some(file => file.endsWith(`${stem}.qmd`)) && strFromU8(files[names.find(file => file.endsWith(`${stem}.qmd`))]).includes(words), 'It has the .qmd, with the answer in it')
  report(pictures > 0, `It has ${pictures} ${pictures === 1 ? 'plot' : 'plots'}`)
} else report(false, 'It makes a file to hand in')
report(!said.some(line => /connect to your class|sign in to your class|class server|cormorant/i.test(line)), 'Nothing asked for a sign-in or mentioned the class server')
await browser.close().catch(() => {})
if (app.endsWith('.app')) { for (let i = 0; i < 40 && spawnSync('pkill', ['-f', app]).status === 0; i++) await sleep(500); await sleep(2000) }
else if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'])
else try { process.kill(-child.pid) } catch { child.kill() }
console.log(wrong ? `NOT READY: ${wrong} to look at.` : 'READY.')
process.exit(wrong ? 1 : 0)
