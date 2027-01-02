// Run with bin/release-checks.mjs <commit> --try tests/release-checks/examples/app-address.mjs.
// The names share a real app and store but have separate first-party browser storage.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:https'
import { request } from 'node:http'
import { connect } from 'node:net'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { createDocument, startCopy } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { placePanel, SCREENS } from './reader.mjs'

export default async function check({ browser, screen, copy, save }) {
  const dir = join(copy.dir, 'two-hosts')
  mkdirSync(join(dir, 'config'), { recursive: true })
  mkdirSync(join(dir, 'home', '.config', 'tlda'), { recursive: true })
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem')
  execFileSync('openssl', ['req','-new','-x509','-nodes','-newkey','rsa:2048','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'pipe' })
  let app, people, context
  const proxy = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    const upstream = request(app.origin + req.url, { method: req.method, headers: { ...req.headers, 'x-forwarded-proto':'https' } }, response => {
      res.writeHead(response.statusCode, response.headers)
      response.pipe(res)
    })
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  })
  proxy.on('upgrade', (req, socket, head) => {
    const upstream = connect(app.port, '127.0.0.1')
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
    socket.on('close', () => upstream.destroy())
    upstream.on('close', () => socket.destroy())
    upstream.write('GET ' + req.url + ' HTTP/1.1\r\n' + Object.entries(req.headers).map(([k,v]) => k + ': ' + v).join('\r\n') + '\r\nX-Forwarded-Proto: https\r\n\r\n')
    upstream.write(head)
    socket.pipe(upstream).pipe(socket)
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy,'listening')
  const port = proxy.address().port
  const primary = 'https://127.0.0.1:' + port
  const origin = 'https://localhost:' + port
  const cutoff = Date.now() + 64000
  writeFileSync(join(dir, 'config', 'app-address.json'), JSON.stringify({ origin, returnAt: new Date(cutoff).toISOString(), licenseKey: 'local-alternate' }))
  let page
  const steps = []
  try {
    app = await startCopy({ appDir: copy.appDir, dir, services: { browserTlsPort: port } })
    people = await openPeople({ origin: app.origin, appDir: app.appDir, dir })
    const project = await createDocument(app.origin)
    const another = await createDocument(app.origin, 'second-paper')
    await people.helperSays('Look at [the old address](' + primary + '/?project=' + project + ') and [the new address](' + origin + '/?project=' + project + ').')
    context = await browser.newContext({ ...SCREENS[screen].context, ignoreHTTPSErrors: true })
    page = await context.newPage()
    const device = 'address-test'
    page.on('pageerror', error => console.log('error',error.message.slice(0,170)))
    const failed = new Set()
    page.on('console', msg => { if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) console.log(msg.text().slice(0,120)) })
    page.on('response', res => {
      if (res.status() >= 400) {
        const failure = res.status() + ' ' + new URL(res.url()).pathname
        if (!failed.has(failure)) console.log('http error',failure)
        failed.add(failure)
      }
      if (res.request().resourceType() !== 'document' && !res.url().includes('/api/app-address/')) return
      const step = [new URL(res.url()).hostname,new URL(res.url()).pathname,res.status()]
      console.log(screen, step)
      steps.push(step)
    })
    await page.addInitScript(({primary,device}) => {
      if (location.origin !== primary || localStorage.getItem('tlda-device-id')) return
      localStorage.setItem('tlda-device-id', device)
      localStorage.setItem('fleet-hud-expanded','1')
    }, {primary,device})
    const route = '/?project=' + project + '&pw=1'
    const ready = async host => {
      await page.waitForFunction(host => location.origin === host && window.__tldraw_editor__ && window.__tldaCameraRestoredAt, host, { timeout:40000 })
      const info = await page.evaluate(() => ({ base: window.__TLDA_CONFIG__.store.http, device: localStorage.getItem('tlda-device-id'), identity: localStorage.getItem('tlda-identity'), ws:window.__TLDA_CONFIG__.database.ws, alt:window.__TLDA_CONFIG__.licenseKey === 'local-alternate' }))
      console.log('ready', info)
      assert.equal(info.base, host)
      assert.equal(info.ws, host.replace(/^https/,'wss'))
      assert.equal(info.device,device)
      assert.equal(info.alt,host === origin)
      assert.equal(info.identity,'reader')
    }
    await page.goto(primary + route + '&name=reader')
    await ready(primary)
    const panel = async () => {
      assert.ok(await placePanel(page, { panel: SCREENS[screen].panel, mode:'normal', mine:device }))
      const field = page.locator('.fleet-chat-shape textarea:visible').first()
      await field.waitFor({ timeout:10000 })
      return field
    }
    const first = await panel()
    const link = label => page.locator('.fleet-chat-log a:visible', { hasText: label }).first().evaluate(el => el.href)
    assert.equal(await link('the new address'), primary + '/?project=' + project)
    await first.fill('First unsent note')
    await first.press('End')
    await page.keyboard.insertText('!')
    await page.goto(origin + route, {waitUntil:'commit'})
    await ready(origin)
    const second = await panel()
    assert.equal(await second.inputValue(), 'First unsent note!')
    assert.equal(await link('the old address'), origin + '/?project=' + project)
    const upload = await page.evaluate(async () => {
      const sent = await fetch('/api/upload', { method: 'POST', headers: { 'x-filename': 'garden.txt' }, body: 'hello garden' })
      if (!sent.ok) throw Error('upload failed ' + sent.status)
      const { url } = await sent.json()
      return (await fetch(url)).text()
    })
    assert.equal(upload, 'hello garden')
    const stored = await context.storageState()
    const old = stored.origins.find(r=>r.origin===primary)
    assert.ok(old.localStorage.find(e=>e.name==='tlda-chat-drafts')?.value.includes('First unsent note!'))
    await second.fill('Updated unsent note?')
    const index = await context.newPage()
    await index.goto(origin + '/?pw=1')
    const paper = index.locator('.project-index-row a[href="?project=' + another + '"]').first()
    await paper.waitFor({state:'visible'})
    assert.ok(Date.now() < cutoff, 'both pages opened before the cutoff')
    // A private Safari tab starts on the index with a temporary identity.
    const guest = await browser.newContext({ ...SCREENS[screen].context, ignoreHTTPSErrors: true })
    try {
      const tab = await guest.newPage()
      await tab.goto(primary + '/')
      const name = await tab.waitForFunction(() => sessionStorage.getItem('tlda-temporary-identity'))
      const temporary = await name.jsonValue()
      const field = tab.locator('.index-top-chat textarea.tlda-composer-field:visible').first()
      await field.fill('Across')
      await field.press('End')
      await tab.keyboard.insertText('!')
      await tab.goto(origin + '/', {waitUntil:'commit'})
      await tab.waitForFunction(() => localStorage.getItem('tlda:address-import') && document.querySelector('.index-top-chat'))
      await field.waitFor({state:'visible'})
      assert.equal(await field.inputValue(), 'Across!')
      assert.equal(await tab.evaluate(() => sessionStorage.getItem('tlda-temporary-identity')), temporary)
      assert.equal(await tab.evaluate(() => localStorage.getItem('tlda-identity')), null)
      console.log(screen, 'private tab kept the temporary identity and final keystroke')
    } finally {
      await guest.close()
    }
    await page.bringToFront()
    await page.waitForTimeout(cutoff - Date.now() + 6500)
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    assert.equal(new URL(page.url()).origin, origin)
    assert.equal(await second.inputValue(), 'Updated unsent note?')
    assert.ok(await page.locator('.tl-canvas:visible').count())
    await page.reload({waitUntil:'commit'})
    await page.waitForURL(url => url.origin === primary && url.pathname === '/', {timeout:90000})
    await ready(primary)
    const back = await panel()
    assert.equal(await back.inputValue(),'Updated unsent note?')
    assert.deepEqual(steps.filter(s=>s[1].endsWith('/import')).map(s=>s[2]),[200,200])
    await back.fill('')
    await page.waitForFunction(() => !localStorage.getItem('tlda-chat-drafts')?.includes('Updated unsent note?'))
    await index.bringToFront()
    assert.equal(new URL(index.url()).origin, origin)
    await paper.click()
    await index.waitForURL(url => url.origin === primary && url.searchParams.get('project') === another)
    await index.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt)
    assert.ok(await index.locator('.tl-canvas:visible').count())
    assert.equal(await index.evaluate(() => localStorage.getItem('tlda-chat-drafts')?.includes('Updated unsent note?')), false)
    assert.deepEqual([...failed].filter(error => error.startsWith('5')), [])
    save('address.json', { screen, steps, survived: true })
  } catch(error) {
    if (page) console.log('at',page.url(),await page.locator('body').innerText({timeout:2000}).then(s=>s.slice(0,150)).catch(()=>'-'))
    throw error
  } finally {
    await context?.close()
    people?.close()
    proxy.close()
    await app?.stop()
  }
}
