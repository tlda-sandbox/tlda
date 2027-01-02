// A note out of the real app and back: the download menu, and the file dropped
// in a chat. Needs the built app (`dist/`) and Playwright's Chromium.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { chromium, devices } from 'playwright'
import { readNoteFile } from '../packages/note-file/file.mjs'
import { plot } from '../packages/note-file/test/example.mjs'

const ROOT = join(import.meta.dirname, '..'), SHOTS = process.env.KEEP

async function freePort() {
  const s = net.createServer()
  await new Promise(r => s.listen(0, '127.0.0.1', r))
  const { port } = s.address()
  await new Promise(r => s.close(r))
  return port
}

async function startServer(dir, cleanups) {
  const port = await freePort()
  const config = join(dir, 'config')
  mkdirSync(config, { recursive: true })
  writeFileSync(join(config, 'server.yaml'), '{}\n')
  writeFileSync(join(config, 'daemon.yaml'), [
    'environments:',
    '  default: local',
    '  values:',
    '    local:',
    `      database: http://127.0.0.1:${port}`,
    `      store: http://127.0.0.1:${port}`,
    '      licenseKey: ""',
    '',
  ].join('\n'))
  const serverEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    TLDA_TLS_CERT: join(dir, 'no-tls', 'cert.pem'),
    TLDA_TLS_KEY: join(dir, 'no-tls', 'key.pem'),
    PROJECTS_DIR: join(dir, 'projects'),
    TLDA_FLEET_DB: join(dir, 'fleet.db'),
    TLDA_SOURCE_BINDING_REGISTRY_PATH: join(dir, 'bindings.json'),
    TLDA_DEV_SERVER: '1',
    TLDA_TASK_DOC_STARTUP_FLUSH_DELAY_MS: '-1',
    TLDA_CONFIG_DIR: config,
    TLDA_ENV: 'local',
    TLDA_FLEET_SERVER: `http://127.0.0.1:${port}`,
    TLDA_SELF_BASE_URL: `http://127.0.0.1:${port}`,
  }
  // This is a server process, not a fleet agent: don't inherit the caller's
  // FLEET_ID into the server's build worker.
  delete serverEnv.FLEET_ID
  const child = spawn(process.execPath, ['server/unified-server.mjs', '--i-am-tlda-cli'], {
    cwd: ROOT,
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  cleanups.push(() => new Promise(resolve => {
    if (child.exitCode != null) return resolve()
    child.once('exit', resolve)
    child.kill('SIGTERM')
  }))
  for (const deadline = Date.now() + 90_000; !output.includes('Unified server running');) {
    if (child.exitCode != null || Date.now() > deadline) {
      throw new Error(`server did not start: ${output.slice(-3000)}`)
    }
    await new Promise(r => setTimeout(r, 50))
  }
  return { base: `http://127.0.0.1:${port}`, output: () => output }
}

async function apiJson(base, method, path, body) {
  const resp = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await resp.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON response body; caller inspects text */ }
  return { status: resp.status, text, json }
}

async function waitForBuild(base, name, prevBuiltAt, output) {
  for (const deadline = Date.now() + 180_000; Date.now() < deadline; await new Promise(r => setTimeout(r, 350))) {
    const info = (await apiJson(base, 'GET', `/api/projects/${encodeURIComponent(name)}`)).json
    if (!info) continue
    if (info.buildStatus === 'failed' || info.buildStatus === 'error') {
      throw new Error(`${name} build ${info.buildStatus}: ${output().slice(-3000)}`)
    }
    const stamp = info.lastBuild || info.sourceRevision || ''
    if (info.buildStatus === 'success' && stamp && stamp !== prevBuiltAt) {
      return { stamp, sourceRevision: info.sourceRevision }
    }
  }
  throw new Error(`${name} did not finish building in time: ${output().slice(-3000)}`)
}

const note = `# How many beds to dig

<!-- Ask Ada before sending this. -->

Half shade did best, by [the list](/?project=beds), with $\\hat\\mu = 5$.

![Bars of tomatoes per plant](figures/light.svg)
`

test('a note goes out of the app as one file, and dropped in a chat it is the note again, with what was changed', { timeout: 150_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'note-file-app-')), cleanups = []
  t.after(async () => { for (const clean of cleanups.reverse()) await clean(); rmSync(dir, { recursive: true, force: true }) })
  const { base, output } = await startServer(dir, cleanups)
  assert.equal((await apiJson(base, 'POST', '/api/projects', { name: 'beds', title: 'Beds', documentRoots: [{ path: 'beds.md', format: 'markdown' }] })).status, 201)
  const files = [['beds.md', note], ['figures/light.svg', plot]]
  const sent = await apiJson(base, 'POST', '/api/projects/beds/source-room/files', { sourceManifest: files.map(([path]) => path), expectedRevision: null, editedBy: 'note-file-test',
    files: files.map(([path, text]) => ({ path, encoding: 'base64', content: Buffer.from(text).toString('base64') })) })
  assert.equal(sent.status, 202, sent.text)
  await waitForBuild(base, 'beds', '', output)

  const browser = await chromium.launch()
  cleanups.push(() => browser.close())
  const open = async options => {
    const page = await (await browser.newContext(options)).newPage()
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => console.log('[page]', error.message))
    page.on('console', message => { if (/MarkdownDrop|note/i.test(message.text())) console.log('[page]', message.text()) })
    await page.goto(`${base}/?project=beds&name=tester`, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => [...document.querySelectorAll('iframe')].some(frame => { try { return /Half shade/.test(frame.contentDocument.body.innerText) } catch { return false } }))
    await page.waitForTimeout(1500)
    return page
  }
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `app-${name}.png`) }) }
  const page = await open({ viewport: { width: 1280, height: 900 } })
  await shot(page, 'open')
  const button = page.getByRole('button', { name: 'Download document' }).first()
  await button.evaluate(node => node.click())
  const menu = page.getByRole('menu', { name: 'Download formats' })
  await menu.waitFor()
  await shot(page, 'menu')
  assert.deepEqual(await menu.getByRole('menuitem').allInnerTexts(), ['One file, editable (.md.html)', 'PDF (Print / Save as PDF)', 'Markdown (.md)'])
  const [download] = await Promise.all([page.waitForEvent('download'), menu.getByRole('menuitem').first().click()])
  assert.equal(download.suggestedFilename(), 'beds.md.html')
  const file = readFileSync(await download.path(), 'utf8'), held = readNoteFile(file)
  assert.match(held.markdown, /^---\nnote: [\w-]{16}\n---\n\n# How many beds to dig\n\nHalf shade did best, by the list, with \$\\hat\\mu = 5\$\.\n\n!\[Bars of tomatoes per plant\]\(light\.svg\)\n$/)
  assert.doesNotMatch(file.replace(/base64,[^)"]*/g, ''), /Ada|project=|figures\/|127\.0\.0\.1|token/)

  // Somebody changes a sentence, and it is dropped into a chat.
  const composer = page.locator('.fleet-chat-shape textarea').first()
  await composer.waitFor({ state: 'attached' })
  await composer.evaluate((area, text) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([text], 'beds.md (1).html', { type: 'text/html' }))
    for (const type of ['dragenter', 'dragover', 'drop']) area.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, file.replace('Half shade did best', 'Half shade did best by far, says my friend').replace('![Bars', '<script>parent.ran = window.ran = 1</script><img src="x" onerror="parent.ran = window.ran = 2">\n\n![Bars'))
  await page.waitForFunction(() => /\]\(/.test(document.querySelector('.fleet-chat-shape textarea').value))
  const [, name, address] = /\[([^\]]*)\]\(([^)]+)\)/.exec(await composer.inputValue())
  assert.match(name, /^\d+-beds\.md$/)
  const back = await (await fetch(new URL(address, base))).text()
  assert.match(back, /Half shade did best by far, says my friend, by the list, with \$\\hat\\mu = 5\$\./)

  // Opened as a click on it does, it is a page with its picture.
  const opened = await (await browser.newContext()).newPage()
  const part = await apiJson(base, 'POST', '/api/projects/beds/parts/transient', { sourceUrl: address, title: 'beds', clicked: true })
  await opened.goto(`${base}/docs/beds/${part.json.outputFile}`)
  await opened.getByText('says my friend').waitFor()
  assert.deepEqual(await opened.locator('img').evaluateAll(images => images.map(image => image.naturalWidth)), [0, 320])
  // What somebody else put into it to run has not.
  assert.equal(await opened.evaluate(() => window.ran), undefined)
  await shot(opened, 'back')

  // Under its link is what was changed, and nothing is made of it until somebody wants to see it.
  const options = async () => (await apiJson(base, 'GET', '/api/projects/beds/passage-options')).json.slots
  const line = /\n1 change to beds\.md\. \[See it in Edits\]\((\/\?project=beds&edits=returned:\d+-beds\.md\.html)\)/.exec(await composer.inputValue())
  assert.ok(line, await composer.inputValue())
  assert.deepEqual(await options(), [])

  // Meanwhile the note is worked on here, once in the same sentence.
  const head = (await apiJson(base, 'GET', '/api/projects/beds')).json
  const again = await apiJson(base, 'POST', '/api/projects/beds/source-room/files', { sourceManifest: files.map(([path]) => path), expectedRevision: head.sourceRevision, editedBy: 'note-file-test',
    files: [{ path: 'beds.md', encoding: 'base64', content: Buffer.from(note.replace('Half shade did best', 'Half shade was best of all').replace('# How many beds to dig', '# How many beds to dig\n\nA line of ours.')).toString('base64') }] })
  assert.equal(again.status, 202, again.text)
  await waitForBuild(base, 'beds', head.lastBuild || head.sourceRevision, output)

  const after = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage()
  after.on('pageerror', error => console.log('[page]', error.message))
  await after.goto(`${base}${line[1]}&name=tester`, { waitUntil: 'domcontentloaded' })
  let slots = []
  for (let tries = 0; !slots.length && tries < 100; tries++) { await after.waitForTimeout(200); slots = await options() }
  const changed = slots.find(({ options }) => options.some(({ source }) => /says my friend/.test(source)))
  const said = kind => changed.options.find(({ author_name }) => kind.test(author_name || ''))
  assert.match(said(/^From beds\.md\.html$/).source, /by far, says my friend, by \[the list\]\(\/\?project=beds\)/)
  assert.match(said(/^From beds\.md\.html$/).why, /added by tester/)
  assert.match(said(/^As it was sent$/).source, /^Half shade did best, by \[the list\]/)
  assert.ok(!JSON.stringify(slots).includes('onerror'), 'what somebody put in to run is in a proposal')
  assert.ok(!slots.some(({ options }) => options.some(({ source, kind }) => kind === 'proposal' && !/ours/.test(source) && /A line of ours/.test(note))), 'a line of ours is said to be taken out')
  await after.getByText('says my friend').first().waitFor({ timeout: 20_000 })
  await after.waitForTimeout(1500)
  await shot(after, 'edits')
  assert.equal((await options()).length, slots.length)

  // Only the Markdown, as a chat gives it back: its line says which version was sent.
  const form = new FormData()
  form.append('file', new Blob([held.markdown.replace('Half shade', 'Shade')]), 'answer.md')
  const plain = await (await fetch(`${base}/api/upload`, { method: 'POST', body: form })).json()
  assert.deepEqual([plain.returned.count, plain.returned.sentFound, plain.returned.words], [1, true, 'took out “Half”; “shade” → “Shade”'.replace('took out “Half”; “shade” → “Shade”', '“Half shade” → “Shade”')])

  // Two friends each put in a first picture, and both call it the same: taken in either order, each is the one its change shows.
  const drawing = color => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 30" width="30" height="30"><path fill="${color}" d="M0 0h30v30z"/></svg>`
  const has = async path => (await fetch(`${base}/api/projects/beds/source/${encodeURIComponent(path)}`)).text()
  const content = async path => { const text = await has(path); return text.startsWith('{') ? JSON.parse(text).content : text }
  const pictured = []
  for (const [who, color, from, to] of [['ada', 'red', 'by the list,', 'by the list (![Ada’s](figures/light.svg)),'], ['bo', 'blue', '# How many beds to dig\n', '# How many beds to dig\n\n![Bo’s](figures/light.svg)\n']]) {
    const form = new FormData()
    form.append('file', new Blob([file.replace(from, to).replace('</main>', `<img data-name="figures/light.svg" src="data:image/svg+xml;base64,${Buffer.from(drawing(color)).toString('base64')}"></main>`)]), `${who}.md.html`)
    const came = await (await fetch(`${base}/api/upload`, { method: 'POST', body: form })).json()
    const upload = decodeURIComponent(/edits=returned:([^&]+)/.exec(came.returned.href)[1])
    await apiJson(base, 'POST', '/api/projects/beds/passage-options/returned', { upload, added_by: 'tester' })
    pictured.push({ who, color })
  }
  for (const { who, color } of pictured.reverse()) {
    const offered = (await options()).flatMap(slot => slot.options.map(choice => ({ slot, choice }))).filter(({ choice }) => choice.author_name === `From ${who}.md.html` && /light-/.test(choice.source))
    assert.equal(offered.length, 1, JSON.stringify(offered))
    const [{ slot, choice }] = offered, [, path] = /\]\((figures\/light-[\da-f]{8}\.svg)\)/.exec(choice.source)
    assert.doesNotMatch(await has(path), /<svg/, 'the picture is in the project before its change is taken')
    const before = (await apiJson(base, 'GET', '/api/projects/beds')).json
    const taken = await apiJson(base, 'POST', '/api/projects/beds/passage', { file: 'beds.md', passage: slot.anchor_source, next: choice.source, slot_id: slot.slot_id, option_id: choice.option_id, editedBy: 'tester' })
    assert.equal(taken.json?.written, true, taken.text)
    await waitForBuild(base, 'beds', before.lastBuild || before.sourceRevision, output)
    assert.equal(await content(path), drawing(color))
  }
  assert.match(await has('figures/light.svg'), /Half shade/, 'the picture that was there is another one now')

  // Sent without following the link, it is there for whoever does, whatever the file is called.
  const reader = await (await browser.newContext()).newPage()
  await reader.goto(`${base}/?project=beds&name=reader`, { waitUntil: 'domcontentloaded' })
  await reader.waitForFunction(() => window.__tldraw_editor__)
  const shape = await page.evaluate(() => {
    const editor = window.__tldraw_editor__, chat = editor.getCurrentPageShapes().find(({ type }) => type === 'fleet-chat')
    editor.updateShape({ id: chat.id, type: 'fleet-chat', props: { filter: [[['to', 'reader']]] } })
    return chat.id
  })
  assert.ok(shape)
  await page.waitForTimeout(800)
  await composer.evaluate(area => { area.value = ''; area.dispatchEvent(new Event('input', { bubbles: true })) })
  await composer.evaluate((area, text) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File([text], 'Draft (review).md', { type: 'text/markdown' }))
    for (const type of ['dragenter', 'dragover', 'drop']) area.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }))
  }, held.markdown.replace('# How many beds to dig', '# How many beds to dig this year'))
  await page.waitForFunction(() => /in Edits\]\(/.test(document.querySelector('.fleet-chat-shape textarea').value))
  assert.doesNotMatch(await composer.inputValue(), /couldn't be uploaded/)
  assert.match(await composer.inputValue(), /edits=returned:\d+-Draft%20%28review%29\.md\)/)
  const ofDraft = async () => (await options()).filter(({ options }) => options.some(({ author_name }) => author_name === 'From Draft (review).md'))
  assert.deepEqual(await ofDraft(), [])
  await composer.focus()
  await page.keyboard.press('Enter')
  let drafts = []
  for (let tries = 0; !drafts.length && tries < 75; tries++) { await page.waitForTimeout(200); drafts = await ofDraft() }
  assert.equal(drafts.length, 1, `sending it made nothing of it: ${await page.locator('.fleet-chat-shape').first().innerText()}`)
})
