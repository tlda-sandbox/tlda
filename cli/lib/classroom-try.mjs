#!/usr/bin/env node
// Try a homework the way a student meets it, before any student does: the very
// ZIP they download, unpacked by this computer's own tools into a folder with a
// space in its name, built as Preview builds it, answered, given a photo, moved,
// and handed in with the plugin's own code to the class it is for.
//
// Every step is reported, and anything short of arriving in its own place, with
// the page the student made, is a failure. Needs nothing of tlda's but fflate,
// so it also runs on a bare Mac or Windows machine:
//
//   node cli/lib/classroom-try.mjs <file or address of the ZIP> --instructor-token-file <path> [--hand-in-to <class server>] [--page <address of its page>]
//
// Given the homework's page too, it presses the download buttons there, which
// takes Playwright, and expects the same homework from every one of them.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import { unzipSync, zipSync } from 'fflate'

const require = createRequire(import.meta.url)
const plugin = name => require(`../../extensions/tlda-classroom-positron/src/${name}.js`)
const { homeworkFiles } = plugin('homework-files')
const { build, explainFailure } = plugin('build-homework')
const { findQuarto, rEnvironment } = plugin('find-tools')
const { homeworkHeader } = plugin('classroom-upload')
const { handIn } = plugin('hand-in')
const { answerBoxes } = plugin('submission')

const TEXT = /\.(qmd|rmd|md|ya?ml|r|lua|s?css|html?|js|tex|csv)$/i

/** What in the ZIP itself would unpack wrongly on a Mac or a Windows PC. */
export function packagingProblems(names) {
  const found = []
  const files = names.filter(name => !name.endsWith('/'))
  const lower = new Map()
  for (const name of files) {
    if (/\\/.test(name)) found.push(`${name}: has a backslash, which unpacks as part of the file's name on a Mac.`)
    if (/[<>:"|?*]/.test(name) || name.split('/').some(part => /[ .]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part))) found.push(`${name}: Windows cannot have a file with this name.`)
    if (name.length > 150) found.push(`${name}: the path is so long that Windows may not unpack it inside Downloads.`)
    if (name.startsWith('/') || name.split('/').includes('..')) found.push(`${name}: would unpack outside its own folder.`)
    if (/(^|\/)(__MACOSX|\.DS_Store|\.git|\.Rhistory|\.Renviron|\.quarto)(\/|$)/.test(name)) found.push(`${name}: is a leftover from the machine the ZIP was made on.`)
    const same = lower.get(name.toLowerCase())
    if (same) found.push(`${name} and ${same}: are the same file on a Mac or a Windows PC.`)
    lower.set(name.toLowerCase(), name)
  }
  if (new Set(files.map(name => name.split('/')[0])).size !== 1 || files.some(name => !name.includes('/'))) found.push('The files are not all inside one folder, so on some computers they land loose in Downloads.')
  return found
}

/** Places a file names that exist only on somebody's own machine. */
export function placesOnlyHere(text) {
  return [...new Set([...text.matchAll(/(?:(?<![\w.\-/])\/(?:Users|home|private|tmp|Volumes)\/|[A-Za-z]:\\Users\\|(?<=["'(])~\/)[^\s"')<>;,]*/g)].map(match => match[0]))]
}

/** Files of the page's own that it shows and does not have. */
function missingFromPage(html, has) {
  const missing = []
  for (const [, , reference] of html.matchAll(/<(?:img|script|link|embed|source|audio|video)\b[^>]*?\s(?:src|href)=(["'])([^"']+)\1/gi)) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference)) continue
    let name = reference.split(/[?#]/)[0]
    try { name = decodeURIComponent(name) } catch { /* as written */ }
    if (name && !has(name)) missing.push(name)
  }
  return [...new Set(missing)]
}

/** A small picture made here, so that nobody's photo is needed. */
function photo() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    let crc = ~0
    for (const byte of body) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0) }
    const length = Buffer.alloc(4), check = Buffer.alloc(4)
    length.writeUInt32BE(data.length); check.writeUInt32BE(~crc >>> 0)
    return Buffer.concat([length, body, check])
  }
  const side = 64, header = Buffer.alloc(13)
  header.writeUInt32BE(side, 0); header.writeUInt32BE(side, 4); header.set([8, 2], 8)
  const pixels = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.from([0]), randomBytes(side * 3)])))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))])
}

const contents = bytes => Object.fromEntries(Object.entries(unzipSync(bytes)).filter(([name]) => !name.endsWith('/')).map(([name, file]) => [name.split('/').slice(1).join('/') || name, Buffer.from(file)]))

/** What the page's download buttons give that is not what the schedule's ZIP gives, by the button's name. */
export function differences(zip, downloads) {
  const posted = contents(zip), found = []
  for (const { button, name, bytes } of downloads) {
    const given = /\.zip$/i.test(name) ? contents(bytes) : { [name]: bytes }
    const whole = /\.zip$/i.test(name) ? Object.keys(posted) : []
    for (const file of new Set([...whole, ...Object.keys(given)])) {
      if (!given[file]) found.push(`“${button}” leaves out ${file}`)
      else if (!posted[file]) found.push(`“${button}” gives ${file}, which the schedule’s ZIP does not have`)
      else if (!posted[file].equals(given[file])) {
        const [ours, theirs] = [posted[file], given[file]].map(text => text.toString('utf8').split('\n')), at = ours.findIndex((line, i) => line !== theirs[i])
        found.push(`“${button}” gives another ${file}: line ${at + 1} is ${JSON.stringify((theirs[at] ?? '').slice(0, 80))}, not ${JSON.stringify((ours[at] ?? '').slice(0, 80))}`)
      }
    }
  }
  return found
}

/** Press every download button on a homework's page, in a browser of its own. */
async function pressDownloads(address) {
  const { chromium } = await import('playwright')
  const proxy = process.env.HTTPS_PROXY && { server: process.env.HTTPS_PROXY }
  const browser = await chromium.launch(proxy ? { proxy } : {})
  try {
    const page = await (await browser.newContext({ acceptDownloads: true, ignoreHTTPSErrors: !!proxy })).newPage()
    await page.goto(address, { waitUntil: 'load' })
    const buttons = page.getByRole('button', { name: /download/i })
    await buttons.first().waitFor({ timeout: 20_000 })
    const downloads = []
    for (const button of await buttons.all()) {
      const [download] = await Promise.all([page.waitForEvent('download', { timeout: 20_000 }), button.click()])
      downloads.push({ button: (await button.innerText()).trim(), name: download.suggestedFilename(), bytes: fs.readFileSync(await download.path()) })
    }
    return downloads
  } finally { await browser.close() }
}

/** Unpack with what a double-click uses here. */
function unpack(zip, into) {
  fs.mkdirSync(into, { recursive: true })
  if (process.platform === 'darwin') execFileSync('ditto', ['-xk', zip, into])
  else if (process.platform === 'win32') execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:TRY_ZIP -DestinationPath $env:TRY_INTO'], { env: { ...process.env, TRY_ZIP: zip, TRY_INTO: into } })
  else for (const [name, bytes] of Object.entries(unzipSync(fs.readFileSync(zip)))) {
    if (name.endsWith('/')) continue
    const target = path.join(into, name)
    if (!target.startsWith(into + path.sep)) throw new Error(`${name} would unpack outside its own folder.`)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, bytes)
  }
}

const walk = folder => fs.readdirSync(folder, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(path.join(folder, entry.name)) : [path.join(folder, entry.name)])

export async function tryHomework({ zip: from, instructorToken, handInTo = null, page: itsPage = null, log = console.log }) {
  let failures = 0
  const pass = what => log(`  ok      ${what}`)
  const fail = (what, details = []) => { failures++; log(`  FAILED  ${what}`); for (const detail of details) log(`          ${String(detail).split('\n').join('\n          ')}`) }
  const report = (what, found) => found.length ? fail(what, found) : pass(what)

  // A home of its own: nothing set up for whoever runs this is there to help.
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'try-'))
  try {
    const downloads = path.join(home, 'My Downloads')
    fs.mkdirSync(downloads)
    const zip = path.join(downloads, 'homework.zip')
    if (/^https?:\/\//.test(from)) {
      const response = await fetch(from)
      if (!response.ok) { fail(`The ZIP is at ${from}`, [`The site answered ${response.status}.`]); return { failures } }
      fs.writeFileSync(zip, Buffer.from(await response.arrayBuffer()))
    } else fs.copyFileSync(from, zip)
    const bytes = fs.readFileSync(zip)
    log(`${from}\n  ${bytes.length} bytes, SHA-256 ${createHash('sha256').update(bytes).digest('hex')}`)

    let names
    try { names = Object.keys(unzipSync(bytes)) } catch (error) { fail('It is a ZIP that opens', [error.message]); return { failures } }
    report('Every file has a name a Mac and a Windows PC can unpack, in one folder', packagingProblems(names))
    if (itsPage) {
      try {
        const pressed = await pressDownloads(itsPage)
        report(`The page’s download buttons give the same homework (${pressed.map(one => one.button).join(', ')})`, differences(bytes, pressed))
      } catch (error) { fail('The page’s download buttons give the homework', [error.message]) }
    }
    const first = path.join(downloads, 'Homework (1)')
    unpack(zip, first)
    pass(`It unpacks with ${{ darwin: 'the Mac’s own unpacker', win32: 'Windows’ own unpacker' }[process.platform] || 'a plain unzip'}`)

    const files = walk(first)
    const headed = files.filter(file => /\.qmd$/i.test(file) && homeworkHeader(fs.readFileSync(file, 'utf8')).assignmentId)
    if (headed.length !== 1) { fail('Exactly one document names its homework', headed.length ? headed.map(file => path.relative(first, file)) : ['None does.']); return { failures } }
    const file = headed[0]
    const header = homeworkHeader(fs.readFileSync(file, 'utf8'))
    if (header.server) pass(`It names its homework, ${header.assignmentId}, and its class server, ${header.server}`)
    else fail('It names its class server')
    report('Nothing in it points to a folder on somebody’s own machine', files.filter(name => TEXT.test(name))
      .flatMap(name => placesOnlyHere(fs.readFileSync(name, 'utf8')).map(place => `${path.relative(first, name)}: ${place}`)))

    const env = { ...rEnvironment(), HOME: home, USERPROFILE: home, R_PROFILE_USER: '', R_ENVIRON_USER: '', R_LIBS_USER: process.env.R_LIBS_USER || '' }
    const quarto = findQuarto({})
    const inPlace = (document, where) => {
      const name = path.basename(document), page = name.replace(/\.qmd$/i, '.html')
      try {
        if (!quarto) throw new Error('spawn quarto ENOENT')
        execFileSync(quarto, ['render', name, '--to', 'html'], { cwd: path.dirname(document), env: { ...process.env, ...env }, stdio: 'pipe', maxBuffer: 64 * 1024 * 1024 })
      } catch (error) { fail(`Every chunk runs, untouched, ${where}`, [explainFailure(new Error([error.stderr, error.stdout].filter(Boolean).join('\n') || error.message))]); return }
      pass(`Every chunk runs, untouched, ${where}`)
      const built = walk(path.dirname(document)).find(full => path.basename(full) === page)
      if (!built) { fail('Preview makes a page'); return }
      report('The page has every picture and file it shows', missingFromPage(fs.readFileSync(built, 'utf8'), wanted => fs.existsSync(path.resolve(path.dirname(built), wanted))))
    }
    inPlace(file, 'in a Downloads folder with spaces in its path')

    // A second, clean copy somewhere else, as when a student files it away.
    const second = path.join(home, 'Documents', 'Spring term', 'Stats & more')
    unpack(zip, second)
    const moved = path.join(second, path.relative(first, file))
    inPlace(moved, 'moved to another folder')

    // Pressing a chunk's Run button is not Preview: R is wherever the editor
    // started it, and nothing from an included file has run.
    const rscript = env.QUARTO_R || process.env.QUARTO_R ? path.join(env.QUARTO_R || process.env.QUARTO_R, 'Rscript') : 'Rscript'
    const inConsole = (cwd, where) => {
      const ran = spawnSync(rscript, [fileURLToPath(new URL('./classroom-try-console.R', import.meta.url)), moved], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      const lines = `${ran.stdout || ''}`.split(/\r?\n/), stopped = lines.filter(line => line.startsWith('STOPPED ')).map(line => line.slice(8))
      if (!lines.some(line => line.startsWith('RAN '))) stopped.push((ran.stderr || ran.error?.message || 'R stopped.').trim().slice(-600))
      const what = `Every chunk runs with its own Run button, ${where}`
      if (stopped.length) fail(what, [...stopped.slice(0, 3), ...(stopped.length > 3 ? [`and ${stopped.length - 3} more after that`] : [])])
      else pass(what)
    }
    inConsole(path.dirname(moved), 'with the homework’s folder open')
    inConsole(home, 'with only its file open, and R in another folder')

    const source = fs.readFileSync(moved, 'utf8')
    const boxes = answerBoxes(source)
    if (!boxes.length) { fail('It has a box to answer in'); return { failures } }
    pass(`It has ${boxes.length} ${boxes.length === 1 ? 'box' : 'boxes'} to answer in`)
    const words = `Tried by a made-up student ${randomBytes(4).toString('hex')}`
    const lines = source.split('\n')
    lines.splice(boxes[0].open + 1, 0, '', words, '', '![](my photo.png)'.replace(' ', '%20'), '')
    fs.writeFileSync(moved, lines.join('\n'))
    fs.writeFileSync(path.join(path.dirname(moved), 'my photo.png'), photo())
    let built
    try { built = await build({ file: moved, files: homeworkFiles(moved).files, quarto, env }) }
    catch (error) { fail('The plugin builds it with an answer and a photo in it', [explainFailure(error)]); return { failures } }
    pass('The plugin builds it with an answer and a photo in it')

    const server = handInTo ? new URL(handInTo).origin : header.server
    if (!server) return { failures }
    if (handInTo && server !== header.server) log(`  note    Handing in to ${server}, not to the server the homework names.`)
    const ask = async (method, route, token, body) => {
      const response = await fetch(new URL(route, server), { method, headers: { 'x-tlda-student-token': token, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) })
      return { ok: response.ok, status: response.status, body: await response.text() }
    }
    const api = '/api/classroom'
    let homework
    try {
      const me = JSON.parse((await ask('GET', `${api}/me`, instructorToken)).body)
      if (me.role !== 'instructor') { fail(`${server} takes the instructor credential`, [me.error || 'It is not an instructor’s.']); return { failures } }
      homework = JSON.parse((await ask('GET', `${api}/courses/${encodeURIComponent(me.courseId)}/assignments`, instructorToken)).body).assignments?.find(item => item.id === header.assignmentId)
      if (!homework) { fail(`The class ${me.courseId} has a place for ${header.assignmentId}`, ['Nobody has set it up: tlda classroom homework']); return { failures } }
      pass(`The class ${me.courseId} has a place for it: ${homework.title}, due ${new Date(homework.dueAt).toLocaleString()}`)
    } catch (error) { fail(`${server} answers`, [error.message]); return { failures } }

    const joined = await ask('POST', `${api}/courses/${encodeURIComponent(homework.courseId)}/register`, instructorToken, { preferredName: 'Made-up student', universityLogin: `try-${randomBytes(6).toString('hex')}`, madeUp: true })
    if (!joined.ok) { fail('A made-up student can join', [joined.body]); return { failures } }
    const { enrollmentToken, student } = JSON.parse(joined.body)
    let handed
    try { handed = await handIn({ server, assignmentId: header.assignmentId, classroomToken: enrollmentToken, archiveBytes: Buffer.from(zipSync(built.files)), pagePath: built.pagePath }) }
    catch (error) { handed = { state: error.message } }
    if (handed.state !== 'handed-in') { fail('It is handed in', [handed.problem || handed.state]); return { failures } }
    pass(`It is handed in, at ${new Date(handed.submittedAt).toLocaleString()}`)

    const seen = await ask('GET', `${api}/assignments/${encodeURIComponent(header.assignmentId)}/submissions/${encodeURIComponent(student.id)}`, instructorToken)
    if (!seen.ok) { fail('It arrives in its own place, not among those that need sorting', [seen.body]); return { failures } }
    pass('It arrives in its own place')
    const submission = JSON.parse(seen.body)
    const page = `/docs/${encodeURIComponent(submission.contentRef)}/${submission.pagePath.split('/').map(encodeURIComponent).join('/')}`
    const shown = await ask('GET', page, instructorToken)
    const box = shown.body.split(new RegExp(`id=["']${boxes[0].id}["']`))[1] || ''
    if (shown.ok && box.includes(words)) pass('The grader sees the answer, in its box')
    else fail('The grader sees the answer, in its box')
    const absent = []
    for (const wanted of missingFromPage(shown.body, () => false).filter(name => !name.startsWith('/'))) {
      const got = await ask('GET', new URL(wanted.split('/').map(encodeURIComponent).join('/'), new URL(page, server)).pathname, instructorToken)
      if (!got.ok) absent.push(wanted)
    }
    if (!/my(%20| )photo\.png/.test(shown.body)) absent.push('my photo.png')
    report('The grader sees the photo and every other picture and file on the page', absent)
    return { failures }
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }) }
}

export async function runTry(args) {
  const flag = name => { const at = args.indexOf(`--${name}`); return at < 0 ? null : args[at + 1] }
  const zip = args[0]
  const tokenFile = flag('instructor-token-file')
  if (!zip || zip.startsWith('--') || !tokenFile) {
    console.error('Usage: tlda classroom try <file or address of the ZIP> --instructor-token-file <path> [--hand-in-to <class server>] [--page <address of its page>]')
    return 2
  }
  const { failures } = await tryHomework({ zip, handInTo: flag('hand-in-to'), page: flag('page'), instructorToken: fs.readFileSync(tokenFile, 'utf8').trim() })
  console.log(failures ? `NOT READY: ${failures} ${failures === 1 ? 'thing' : 'things'} to fix.` : 'READY.')
  return failures ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) process.exitCode = await runTry(process.argv.slice(2))
