// After `npx vite build`: node --import tsx --test tests/mint-machine-ui.browser.mjs
// Real-app Chromium verification of `machine:` mint UI:
// 1. Unambiguous connected daemons (`air:testing`, `mini:testing`) display and
//    offer short host names (`air`, `mini`), resolve back to exact daemon keys
//    on availability/projects requests, and clear explicit `machine` when the
//    usual daemon is chosen again.
// 2. Ambiguous multi-env daemons (`mini:testing`, `mini:stable`, `air:testing`)
//    preserve full `machine:env` values intact in the choice list and keep the
//    `machine:` key prefix when applied.
// 3. Someone with no usual machine is asked to choose one, and can then change
//    the project without losing it.
// 5. The model decides which machines are offered: cloud, agy and google are places
//    like the others, each with its own models, and there a project is optional.
// 4. From an archived project the form suggests no project, and cannot start an
//    agent until one is chosen.
// 6. With no seat picked, each Claude model shows the account the daemon would
//    use for it, and a used-up Fable allowance stops only a Fable agent.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { TLSocketRoom } from '@tldraw/sync-core'
import { syncSchema } from '../server/lib/sync-rooms.mjs'

async function openMintPanel(t, { machines, defaultDaemonKey, active = ['paper'], places = {}, google = {}, claude = null, others = {}, launchReply }) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH })
  const page = await browser.newPage({ viewport: { width: 1280, height: 880 } })
  const room = new TLSocketRoom({ schema: syncSchema })
  t.after(async () => { await browser.close(); room.close() })
  page.setDefaultTimeout(8000)

  const project = 'paper'
  const origin = 'http://mint-machine.test'
  const dist = resolve(process.env.TLDA_TEST_DIST || 'dist')
  const endpoint = { http: origin, ws: 'ws://mint-machine.test' }
  const config = { name: 'testing', database: endpoint, store: endpoint, basePath: '/', pages: 'store', licenseKey: '' }
  const index = (await readFile(resolve(dist, 'index.html'), 'utf8')).replace(
    /window\.__TLDA_CONFIG__=\{[^\n]*?<\/script>/,
    'window.__TLDA_CONFIG__=' + JSON.stringify(config) + '</script>',
  )
  const entry = { name: project, pages: 1, format: 'svg', buildStatus: 'success', mainFile: 'example.tex', targets: [{ texBase: 'example', pages: 1 }] }
  const availabilityMachines = []
  const projectMachines = []
  const launches = []
  const noMachine = { status: 400, json: { error: 'spawn machine is not configured for fleet:control and 2 daemons are connected' } }

  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'device-control')
    localStorage.setItem('fleet-hud-expanded', '1')
  })

  await page.routeWebSocket('**/*', ws => {
    const path = new URL(ws.url()).pathname
    if (path === '/sync/doc-' + project) {
      room.handleSocketConnect({ sessionId: project, socket: { readyState: 1, send: data => ws.send(data), close: () => ws.close() } })
      ws.onMessage(data => room.handleSocketMessage(project, String(data)))
      ws.onClose(() => room.handleSocketClose(project))
    } else if (path === '/ws/fleet') {
      ws.onMessage(raw => {
        const msg = JSON.parse(raw)
        if (!msg.id) return
        if (msg.type === 'spawn' || msg.type === 'cloud-launch') launches.push(msg)
        const actor = { id: 'fleet:control', name: 'control' }
        const replies = {
          login: actor,
          register: { agent: actor },
          'prefs-get-all': {},
          'agents-page': { agents: [], totals: { awake: 0, total: 0 } },
          'cloud-launch': launchReply,
        }
        ws.send(JSON.stringify({ id: msg.id, result: replies[msg.type] || {} }))
      })
    } else {
      ws.close()
    }
  })

  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    const path = url.pathname.replace('/docs/' + project + '/', '/')
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: index })
    if (path === '/api/health') return route.fulfill({ json: { ok: true, machines, places } })
    if (path === '/api/fleet/spawn-availability') {
      const requestedMachine = url.searchParams.get('machine')
      availabilityMachines.push(requestedMachine)
      const resolvedKey = requestedMachine || defaultDaemonKey
      if (!resolvedKey) return route.fulfill(noMachine)
      const place = places[resolvedKey]
      if (place) return route.fulfill({ json: { ok: true, machine_id: resolvedKey, daemon_key: resolvedKey, capabilities: {
        default: { alias: place.defaultModel }, harnesses: { [place.kind]: { kind: place.kind, available: true, models: place.models, ...(resolvedKey === 'agy' ? google : {}) } } } } })
      return route.fulfill({
        json: {
          ok: true,
          machine_id: resolvedKey.split(':')[0],
          daemon_key: resolvedKey,
          capabilities: {
            harnesses: {
              claude: {
                kind: 'claude',
                available: true,
                defaultAccount: 'max',
                models: [{ alias: 'opus', default: true, options: { effort: { default: 'high', values: { low: {}, high: {} } } } }],
                accounts: [{ name: 'max', ok: true }],
                ...claude,
                ...others[resolvedKey],
              },
            },
          },
        },
      })
    }
    if (path === '/manifest.json') return route.fulfill({ json: { documents: { [project]: entry } } })
    if (path === '/api/projects/' + project) return route.fulfill({ json: entry })
    if (path === '/api/projects') {
      projectMachines.push(url.searchParams.get('machine'))
      if (url.searchParams.get('purpose') === 'mint' && !url.searchParams.get('machine') && !defaultDaemonKey) return route.fulfill(noMachine)
      return route.fulfill({ json: { projects: active.map(name => ({ name })) } })
    }
    if (path === '/api/fleet-table') {
      return route.fulfill({ json: { agents: [], filterOptions: { names: [], models: [], projects: [project] } } })
    }
    if (path === '/page-info.json' || path === '/document-manifest.json') {
      return route.fulfill({
        json: {
          source: { format: 'latex', renderer: 'latex', root: 'example.tex' },
          document: { format: 'pdf' },
          view: { kind: 'svg-pages', capabilities: { presentation: false, sourceMapping: true, searchableText: true } },
          pages: [{ file: 'example-page-1.svg', width: 620, height: 860 }],
        },
      })
    }
    if (path === '/example-page-1.svg') {
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 620 860"/>' })
    }
    const asset = resolve(dist, '.' + path)
    if (asset.startsWith(dist + sep) && path.startsWith('/assets/')) return route.fulfill({ path: asset })
    return route.fulfill({ status: 404 })
  })

  await page.goto(origin + '/?project=' + project + '&pw=1&name=control')
  await page.waitForFunction(() => {
    try { return !!(window.__tldraw_editor__ && window.__tldaCameraRestoredAt && window.__tldraw_editor__.getViewport('wm:fleet-hud')) } catch { return false }
  })
  await page.evaluate(() => {
    const editor = window.__tldraw_editor__
    const existing = editor.getCurrentPageShapes().filter(s => s.type.startsWith('fleet-')).map(s => s.id)
    if (existing.length) editor.deleteShapes(existing)
    const hudCam = editor.getViewport('wm:fleet-hud').camera
    editor.createShape({
      id: 'shape:mint-machine-panel',
      type: 'fleet-agents',
      x: -hudCam.x + 120 / hudCam.z,
      y: -hudCam.y + 180 / hudCam.z,
      props: { userId: 'fleet:control', deviceId: 'device-control', w: 420 / hudCam.z, h: 360 / hudCam.z },
    })
  })
  const panel = page.locator('.fleet-hud-wrap [data-shape-id="shape:mint-machine-panel"] .fleet-agents-shape').first()
  await panel.waitFor({ state: 'visible' })
  await page.waitForTimeout(200)
  const box = await panel.boundingBox()
  if (box && (box.x < 40 || box.x > 700 || box.y < 140 || box.y > 500)) {
    await page.evaluate(({ dx, dy }) => {
      const editor = window.__tldraw_editor__
      const z = editor.getViewport('wm:fleet-hud')?.camera?.z || 1
      const s = editor.getShape('shape:mint-machine-panel')
      if (s) editor.updateShape({ id: s.id, type: s.type, x: s.x + dx / z, y: s.y + dy / z })
    }, { dx: 120 - box.x, dy: 240 - box.y })
    await page.waitForTimeout(150)
  }
  return { page, panel, availabilityMachines, projectMachines, launches }
}

test('unambiguous daemons show air/mini under machine: and route to full daemon keys', async t => {
  const { page, panel, availabilityMachines } = await openMintPanel(t, {
    machines: ['air:testing', 'mini:testing'],
    defaultDaemonKey: 'mini:testing',
  })

  const mintBtn = panel.getByRole('button', { name: 'Mint', exact: true })
  await mintBtn.click()
  const field = panel.locator('.fleet-agents-spawn-search')
  const machineOption = panel.locator('.fleet-agents-mint-option', { hasText: /^machine:/ })
  await machineOption.waitFor({ state: 'visible' })
  await page.waitForFunction(() => {
    const btn = document.querySelector('.fleet-agents-mint-option')
    return btn && /machine:\s*mini/.test(btn.textContent || '')
  })
  assert.equal((await machineOption.innerText()).trim(), 'machine: mini')

  // Clicking machine: offers `air` and `mini` (never `testing` and `testing`).
  await machineOption.click()
  const choices = panel.locator('[aria-label="option choices"] .fleet-agents-mint-choice')
  await choices.first().waitFor({ state: 'visible' })
  assert.deepEqual(await choices.allTextContents(), ['air', 'mini'])

  // Picking `air` writes `machine:air` and resolves to `air:testing` on availability.
  await choices.filter({ hasText: /^air$/ }).click()
  assert.match(await field.inputValue(), /\bmachine:air$/)
  await page.waitForTimeout(150)
  assert.ok(availabilityMachines.includes('air:testing'), `expected availability lookup for air:testing, got ${JSON.stringify(availabilityMachines)}`)

  // Picking the usual machine (`mini`) again clears explicit machine back to default.
  const beforeBackToUsual = availabilityMachines.length
  await machineOption.click()
  await choices.filter({ hasText: /^mini$/ }).click()
  assert.match(await field.inputValue(), /\bmachine:mini$/)
  await page.waitForTimeout(150)
  const afterBackToUsual = availabilityMachines.slice(beforeBackToUsual)
  assert.ok(afterBackToUsual.includes(null), `expected picking usual machine to clear explicit machine, got ${JSON.stringify(afterBackToUsual)}`)
})

test('ambiguous multi-env daemons keep full machine:env values intact in choices and input', async t => {
  const { page, panel, availabilityMachines } = await openMintPanel(t, {
    machines: ['mini:testing', 'mini:stable', 'air:testing'],
    defaultDaemonKey: 'mini:testing',
  })

  const mintBtn = panel.getByRole('button', { name: 'Mint', exact: true })
  await mintBtn.click()
  const field = panel.locator('.fleet-agents-spawn-search')
  await field.fill('paper kitty opus machine:')
  const choices = panel.locator('[aria-label="option choices"] .fleet-agents-mint-choice')
  await choices.first().waitFor({ state: 'visible' })
  assert.deepEqual(await choices.allTextContents(), ['mini:testing', 'mini:stable', 'air'])

  await choices.filter({ hasText: /^mini:stable$/ }).click()
  assert.equal(await field.inputValue(), 'paper kitty opus machine:mini:stable')
  await page.waitForTimeout(150)
  assert.ok(availabilityMachines.includes('mini:stable'), `expected availability lookup for mini:stable, got ${JSON.stringify(availabilityMachines)}`)
})

test('someone new chooses a machine, changes the project and starts an agent with the buttons alone', async t => {
  const { page, panel, launches } = await openMintPanel(t, { machines: ['air:testing', 'mini:testing'], defaultDaemonKey: null })
  await panel.getByRole('button', { name: 'Mint', exact: true }).click()
  const field = panel.locator('.fleet-agents-spawn-search')
  const mint = panel.getByRole('button', { name: 'Mint agent ↵' })
  await panel.getByText('Choose a machine first: air or mini').first().waitFor({ state: 'visible' })
  assert.equal(await panel.getByText('spawn machine is not configured').count(), 0)
  assert.equal(await mint.getAttribute('aria-disabled') === 'true', true)
  if (process.env.TLDA_TEST_SHOT) await page.screenshot({ path: `${process.env.TLDA_TEST_SHOT}-1.png` })

  await panel.locator('.fleet-agents-mint-option', { hasText: /^machine:/ }).click()
  await panel.locator('.fleet-agents-mint-choice', { hasText: /^mini$/ }).click()
  assert.equal(await field.inputValue(), 'machine:mini', 'the suggested name is not written where the project goes')
  await page.waitForFunction(button => button.getAttribute('aria-disabled') !== 'true', await mint.elementHandle())
  if (process.env.TLDA_TEST_SHOT) await page.screenshot({ path: `${process.env.TLDA_TEST_SHOT}-2.png` })

  await panel.locator('.fleet-agents-mint-field', { hasText: /^project$/ }).click()
  await panel.locator('[aria-label="project choices"] .fleet-agents-mint-choice', { hasText: /^paper$/ }).click()
  assert.equal(await field.inputValue(), 'machine:mini paper')
  if (process.env.TLDA_TEST_SHOT) await page.screenshot({ path: `${process.env.TLDA_TEST_SHOT}-3.png` })
  await mint.click()
  await page.waitForTimeout(300)
  assert.equal(launches.length, 1)
  assert.equal(launches[0].machine, 'mini:testing')
  assert.equal(launches[0].project, 'paper')
})

test('an archived project is not swapped for another one', async t => {
  const { page, panel, launches } = await openMintPanel(t, { machines: ['air:testing', 'mini:testing'], defaultDaemonKey: 'mini:testing', active: ['class-book', 'notes'] })
  await panel.getByRole('button', { name: 'Mint', exact: true }).click()
  const field = panel.locator('.fleet-agents-spawn-search')
  const mint = panel.getByRole('button', { name: 'Mint agent ↵' })
  await panel.locator('[aria-label="project choices"] .fleet-agents-mint-choice', { hasText: /^notes$/ }).waitFor({ state: 'visible' })
  // Each of these used to write the first project in the list.
  for (const name of ['name', 'model', 'option']) {
    await panel.locator('.fleet-agents-mint-field', { hasText: new RegExp(`^${name}$`) }).click()
    assert.doesNotMatch(await field.inputValue(), /class-book|notes/, name)
    assert.equal(await mint.getAttribute('aria-disabled') === 'true', true, name)
  }
  await field.fill('')
  await panel.getByText('Choose a project: paper is archived or not on this machine').first().waitFor({ state: 'visible' })
  if (process.env.TLDA_TEST_SHOT) await page.screenshot({ path: `${process.env.TLDA_TEST_SHOT}-archived.png` })
  assert.equal(await panel.locator('.fleet-agents-spawn-ghost').innerText(), '')
  await field.press('Enter')
  assert.equal(launches.length, 0)
  await field.press('Tab')
  assert.equal(await field.inputValue(), '')

  await panel.locator('.fleet-agents-mint-field', { hasText: /^project$/ }).click()
  await panel.locator('[aria-label="project choices"] .fleet-agents-mint-choice', { hasText: /^notes$/ }).click()
  await page.waitForFunction(button => button.getAttribute('aria-disabled') !== 'true', await mint.elementHandle())
  await mint.click()
  await page.waitForTimeout(300)
  assert.deepEqual(launches.map(launch => launch.project), ['notes'])
})

const PLACES = {
  cloud: { kind: 'claude', models: [{ alias: 'opus' }, { alias: 'sonnet' }], defaultModel: 'opus' },
  agy: { kind: 'agy', models: [{ alias: 'neon', options: { effort: { default: 'low', values: { low: {}, high: {} } } } }], defaultModel: 'neon' },
  google: { kind: 'web', models: [{ alias: 'carbon' }, { alias: 'neon' }], defaultModel: 'carbon' },
}
const GOOGLE = { defaultAccount: 'author.one', accounts: [{ name: 'author.one', ok: true }, { name: 'author.two', ok: true }, { name: 'author.three', ok: false, reason: 'Launcher disconnected' }] }

test('every model is in one list, and the one chosen decides the machines, the effort and the seat', async t => {
  const { page, panel, launches, availabilityMachines } = await openMintPanel(t, { machines: ['air:testing', 'mini:testing'], defaultDaemonKey: 'mini:testing', active: ['notes'], places: PLACES, google: GOOGLE,
    others: { 'air:testing': { models: [{ alias: 'opus' }, { alias: 'haiku' }] } } })
  await panel.getByRole('button', { name: 'Mint', exact: true }).click()
  const field = panel.locator('.fleet-agents-spawn-search'), mint = panel.getByRole('button', { name: 'Mint agent ↵' })
  const options = panel.locator('[aria-label="mint options"]'), choices = panel.locator('[aria-label="option choices"] .fleet-agents-mint-choice')
  const shot = async name => { if (process.env.TLDA_TEST_SHOT) await page.screenshot({ path: `${process.env.TLDA_TEST_SHOT}-${name}.png` }) }
  const machines = async text => { await field.fill(`${text} machine:`); await choices.first().waitFor({ state: 'visible' }); return choices.allTextContents() }
  const ready = async () => page.waitForFunction(button => button.getAttribute('aria-disabled') !== 'true', await mint.elementHandle())

  await field.fill('notes proof-reader ')
  const models = panel.locator('[aria-label="model choices"] .fleet-agents-mint-choice')
  await models.filter({ hasText: /^haiku$/ }).waitFor({ state: 'visible' })
  assert.deepEqual((await models.allTextContents()).sort(), ['carbon', 'haiku', 'neon', 'opus', 'sonnet'])
  await shot('models')

  assert.deepEqual(await machines('notes proof-reader opus'), ['air', 'mini', 'cloud'])
  assert.deepEqual(await machines('notes proof-reader neon'), ['agy', 'google'])
  await shot('neon')
  assert.deepEqual(await machines('notes proof-reader haiku'), ['air'])
  assert.equal(availabilityMachines.filter(machine => machine === 'air:testing').length, 1, 'the other machine is asked once')

  // The usual machine has no neon, so it goes to the first place that has it.
  await field.fill('notes proof-reader neon')
  await options.getByText('author.one').waitFor({ state: 'visible' })
  assert.match(await options.innerText(), /machine:\s*agy[^]*effort:\s*low/)
  await field.fill('notes proof-reader neon seat:')
  await panel.locator('.fleet-agents-mint-choice', { hasText: /^author\.two$/ }).waitFor({ state: 'visible' })
  assert.equal(await panel.locator('.fleet-agents-mint-choice', { hasText: 'author.three' }).count(), 0)
  await field.fill('notes proof-reader neon effort:high seat:author.two')
  await ready(); await mint.click(); await page.waitForTimeout(300)
  await panel.getByRole('button', { name: 'Mint', exact: true }).click()
  assert.equal(await field.inputValue(), '', 'the next one starts empty')
  await panel.getByRole('button', { name: 'Mint', exact: true }).click()
  assert.deepEqual([launches[0].machine, launches[0].model, launches[0].effort, launches[0].project], [{ name: 'agy', account: 'author.two' }, 'neon', 'high', 'notes'])

  // A seat that can't be used, a mistyped one and a half-typed one never become the usual one.
  await panel.getByRole('button', { name: 'Mint', exact: true }).click()
  for (const [seat, why] of [['author.three', "Seat author.three can't be used (Launcher disconnected). There's author.one, author.two"],
    ['author.tow', "Seat author.tow can't be used. There's author.one, author.two"], ['', 'Choose a seat: author.one, author.two']]) {
    await field.fill(`notes proof-reader neon machine:agy seat:${seat}`)
    await field.press('Enter')
    await panel.getByText(why).first().waitFor({ state: 'visible' })
  }
  assert.equal(launches.length, 1)
  await field.fill('notes proof-reader neon machine:agy')
  await ready(); await mint.click(); await page.waitForTimeout(300)
  assert.equal(launches[1].machine, 'agy', 'with none typed, the server takes the usual account')
  launches.pop()

  // On google nothing is left to set but the name.
  await panel.getByRole('button', { name: 'Mint', exact: true }).click()
  await field.fill('notes proof-reader neon machine:google')
  await ready()
  assert.doesNotMatch(await options.innerText(), /effort|seat/)
  await shot('google')
  await field.fill('notes proof-reader neon machine:google effort:high')
  // Nothing is said while it is being typed, and then in words, once somebody tries.
  const said = panel.getByText('neon on google takes no effort')
  await page.waitForFunction(button => button.getAttribute('aria-disabled') === 'true', await mint.elementHandle())
  assert.equal(await said.count(), 0); assert.equal(await field.getAttribute('aria-invalid'), null)
  await field.press('Enter')
  await said.first().waitFor({ state: 'visible' })
  assert.equal(await field.getAttribute('aria-invalid'), 'true')
  await shot('said')
  assert.equal(await mint.getAttribute('aria-disabled') === 'true', true)

  await field.fill('notes proof-reader neon machine:mini')
  await page.waitForTimeout(100)
  assert.equal(await panel.getByRole('alert').count(), 0, 'an edit takes it back')
  await mint.click({ force: true }) // it can be pressed, and then says why not
  await panel.getByText("neon isn't on mini. It's on agy, google").first().waitFor({ state: 'visible' })
  assert.equal(await mint.getAttribute('aria-disabled') === 'true', true)
  await field.press('Enter'); await page.waitForTimeout(150)
  assert.equal(launches.length, 1)
})

test('with a machine typed its own models are offered, and outside the machines a project is optional', async t => {
  const { page, panel, launches, projectMachines } = await openMintPanel(t, { machines: ['air:testing', 'mini:testing'], defaultDaemonKey: 'mini:testing', active: ['notes'], places: PLACES })
  await panel.getByRole('button', { name: 'Mint', exact: true }).click()
  const field = panel.locator('.fleet-agents-spawn-search'), mint = panel.getByRole('button', { name: 'Mint agent ↵' })
  await panel.locator('.fleet-agents-mint-option', { hasText: /^machine:/ }).click()
  const machines = panel.locator('[aria-label="option choices"] .fleet-agents-mint-choice')
  await machines.first().waitFor({ state: 'visible' })
  assert.deepEqual(await machines.allTextContents(), ['air', 'mini', 'cloud', 'agy', 'google'])
  await machines.filter({ hasText: /^cloud$/ }).click()
  assert.ok(projectMachines.includes('cloud'))
  await panel.locator('.fleet-agents-mint-field', { hasText: /^model$/ }).click()
  const models = panel.locator('[aria-label="model choices"] .fleet-agents-mint-choice')
  await models.filter({ hasText: /^sonnet$/ }).waitFor({ state: 'visible' })
  assert.deepEqual((await models.allTextContents()).sort(), ['opus', 'sonnet'])
  await field.fill('machine:cloud no-project phone-zoom sonnet')
  await page.waitForFunction(button => button.getAttribute('aria-disabled') !== 'true', await mint.elementHandle())
  await mint.click(); await page.waitForTimeout(300)
  const { type, machine, name, model, project } = launches[0]
  assert.deepEqual({ type, machine, name, model, project }, { type: 'cloud-launch', machine: 'cloud', name: 'phone-zoom', model: 'sonnet', project: undefined })
})

test('each Claude model shows the account it would start on, and Fable\'s own limit stops only Fable', async t => {
  const window = (name, usedPercent) => ({ name, usedPercent, resetsAtMs: Date.now() + 86_400_000 })
  const usage = (account, fable) => ({ harness: 'claude', account, status: 'ok', windows: [window('5h', 10), window('weekly', 40), window('weekly fable', fable)] })
  const model = (alias, account) => ({ alias, id: `claude-${alias}-5`, account, usage: { ...usage(account, 0), windows: [window('5h', 10), window('weekly', 40)] }, options: {} })
  const { page, panel, launches } = await openMintPanel(t, { machines: ['mini:testing'], defaultDaemonKey: 'mini:testing', claude: {
    models: [model('opus', 'team'), model('fable', 'max')],
    accounts: [{ name: 'max', ok: true, usage: usage('max', 20) }, { name: 'team', ok: true, usage: usage('team', 100) }, { name: 'theirs', ok: true, owners: ['A Person'] }],
  } })
  await panel.getByRole('button', { name: 'Mint', exact: true }).click()
  const field = panel.locator('.fleet-agents-spawn-search')
  const mint = panel.getByRole('button', { name: 'Mint agent ↵' })
  const seat = panel.locator('.fleet-agents-mint-option', { hasText: /^seat:/ })
  await field.fill('paper kitty opus')
  await seat.filter({ hasText: /team/ }).waitFor({ state: 'visible' })
  await field.fill('paper kitty fable')
  await seat.filter({ hasText: /max/ }).waitFor({ state: 'visible' })

  await field.fill('paper kitty opus seat:')
  const seats = panel.locator('[aria-label="option choices"] .fleet-agents-mint-choice')
  await seats.first().waitFor({ state: 'visible' })
  assert.match((await seats.allTextContents()).join('\n'), /^max[^\n]*\nteam[^\n]*\ntheirs · A Person’s account$/)

  await field.fill('seat:team paper kitty fable')
  await panel.getByText(/Seat team is exhausted.*weekly fable 0% left/).waitFor({ state: 'visible' })
  if (process.env.TLDA_TEST_SHOT) await page.screenshot({ path: `${process.env.TLDA_TEST_SHOT}-fable.png` })
  await field.fill('seat:team paper kitty opus')
  await page.waitForFunction(button => button.getAttribute('aria-disabled') !== 'true', await mint.elementHandle())
  assert.equal(await panel.getByText(/is exhausted/).count(), 0)
  await mint.click()
  await page.waitForTimeout(300)
  assert.deepEqual(launches.map(launch => [launch.model, launch.claudeCenter]), [['opus', 'team']])
})

test('with every account out, an agent with no seat picked still starts, and the panel says when it will work', async t => {
  const spent = { harness: 'claude', account: 'max', status: 'exhausted', windows: [{ name: 'weekly', usedPercent: 100, resetsAtMs: Date.now() + 86_400_000 }] }
  const { page, panel, launches } = await openMintPanel(t, { machines: ['mini:testing'], defaultDaemonKey: 'mini:testing', claude: {
    models: [{ alias: 'opus', id: 'claude-opus-5', account: 'max', usage: spent, waits: 'Claude account max: back first. The agent starts now and works once it resets.', options: {} }],
    accounts: [{ name: 'max', ok: true, usage: spent }],
  } })
  await panel.getByRole('button', { name: 'Mint', exact: true }).click()
  const field = panel.locator('.fleet-agents-spawn-search')
  const mint = panel.getByRole('button', { name: 'Mint agent ↵' })
  await field.fill('paper kitty opus')
  await panel.getByText(/starts now and works once it resets/).waitFor({ state: 'visible' })
  await field.fill('seat:mxa paper kitty opus')
  await field.press('Enter')
  await panel.getByText("Seat mxa can't be used. There's max").first().waitFor({ state: 'visible' })
  assert.equal(launches.length, 0)
  await field.fill('seat:max paper kitty opus')
  await panel.getByText(/Seat max is exhausted/).waitFor({ state: 'visible' })
  await field.fill('paper kitty opus')
  await page.waitForFunction(button => button.getAttribute('aria-disabled') !== 'true', await mint.elementHandle())
  await mint.click()
  await page.waitForTimeout(300)
  assert.deepEqual(launches.map(launch => [launch.model, launch.claudeCenter]), [['opus', undefined]])
})

test('an agent outside the machines is a row like any other at once, and one that cannot start says why in its row', async t => {
  const made = { ok: true, status: 'completed', agent_id: 'fleet:gemini-1', assigned_name: 'reader-jr', model: 'neon', machine: 'google' }
  const mintReader = async launchReply => {
    const view = await openMintPanel(t, { machines: ['mini:testing'], defaultDaemonKey: 'mini:testing', places: PLACES, launchReply })
    await view.panel.getByRole('button', { name: 'Mint', exact: true }).click()
    await view.panel.locator('.fleet-agents-spawn-search').fill('paper reader neon machine:google')
    const mint = view.panel.getByRole('button', { name: 'Mint agent ↵' })
    await view.page.waitForFunction(button => button.getAttribute('aria-disabled') !== 'true', await mint.elementHandle())
    await mint.click()
    return view
  }
  const { panel } = await mintReader(made)
  await panel.locator('.fleet-agents-row', { hasText: 'reader-jr' }).waitFor({ state: 'visible' })
  assert.doesNotMatch(await panel.innerText(), /first message|cloud|Ready/i)
  const refused = await mintReader({ ok: false, status: 'failed', error: 'refused: no room' })
  await refused.panel.locator('.fleet-agents-row', { hasText: 'reader' }).getByText("Didn't start: refused: no room").waitFor({ state: 'visible' })
})
