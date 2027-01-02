// Run with --screens laptop,ipad. Look at the panel beside the conversation
// with Focus on discussion, including all six hues at their quietest.
import assert from 'node:assert/strict'
import { saveSettings } from './app-copy.mjs'
import { READER } from './people.mjs'
import { placePanel } from './reader.mjs'

export default async function check({ page, copy, people, url, shot, save }) {
  await saveSettings(copy.origin, READER.id, { 'readability-profiles': { default: { focus: 'discussion' } } })
  const agents = []
  for (const name of ['sage', 'thyme', 'rosemary', 'parsley', 'mint', 'basil', 'lemon-balm', 'dill', 'coriander']) {
    const agent = await people.addAgent(name)
    await agent.says()
    agents.push(agent)
  }
  const setStatus = () => {
    people.helperAlive(true)
    agents.forEach((agent, i) => agent.alive(i >= 6))
  }
  setStatus()
  await people.readerSays('Which bed needs watering first?')
  await people.helperSays('The north bed. It dried out faster than the other beds last week.')
  await people.readerSays('Did moving the soaker hose help?')
  await people.helperSays('Yes. The soil was still damp when I checked it again after lunch.')
  await page.addInitScript(() => {
    localStorage.setItem('tlda-device-id', 'checks-roster')
    localStorage.setItem('fleet-hud-expanded', '1')
    const params = new URL(location.href).searchParams
    localStorage.setItem('tlda-color-scheme', params.get('scheme'))
    localStorage.setItem('tlda-theme-family', params.get('family'))
  })
  const { width, height } = page.viewportSize()
  const panel = page.locator('.fleet-hud .fleet-shape.fleet-agents-shape:visible').first()
  const results = []
  for (const family of ['', 'fog', 'warm', 'power']) for (const scheme of ['dark', 'light']) {
    const name = (family || 'one') + '-' + scheme
    setStatus()
    await page.goto(url + '&scheme=' + scheme + '&family=' + family)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60000 })
    await page.evaluate(() => {
      const editor = window.__tldraw_editor__
      const { x, y, z } = editor.getCamera()
      editor.setCamera({ x: x - innerWidth / z, y, z })
    })
    await placePanel(page, { panel: { x: 65, y: 105, w: Math.floor(width * 0.41), h: 540 }, mode: 'dm-quiet', mine: 'checks-roster' })
    await page.locator('.fleet-shapes-btn').click()
    const item = await page.locator('.fleet-shapes-palette button', { hasText: /^Agents$/ }).boundingBox()
    await page.mouse.move(item.x + 10, item.y + 8)
    await page.mouse.down()
    await page.mouse.move(item.x + 60, item.y + 40, { steps: 4 })
    await page.mouse.move(width * 0.74, height / 2, { steps: 8 })
    await page.waitForTimeout(200)
    await page.mouse.up()
    await page.waitForTimeout(2200)
    const show = panel.locator('.fleet-agents-scope-btn')
    if (await show.count()) await show.first().click()
    await page.mouse.move(3, height - 4)
    await panel.locator('.fleet-agents-row[data-agent-name="sage"]').waitFor({ timeout: 15000 })
    await page.waitForTimeout(900)
    await shot(name)
    const reading = await panel.evaluate(panel => {
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
      const luminance = () => {
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data.slice(0, 3).map(Number)
        const linear = v => v / 255 <= 0.04045 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
      }
      const paint = color => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1) }
      const rows = [...panel.querySelectorAll('.fleet-agents-row[data-agent-name]')].map(row => {
        const text = row.querySelector('.fleet-agents-col-name > span:first-child')
        const colors = []
        let alpha = 1
        for (let el = text; el; el = el.parentElement) {
          const style = getComputedStyle(el)
          alpha *= Number(style.opacity)
          colors.unshift(style.backgroundColor)
        }
        ctx.globalAlpha = 1
        paint(getComputedStyle(document.body).getPropertyValue('--tlda-canvas-background'))
        colors.forEach(paint)
        const bg = luminance()
        ctx.globalAlpha = alpha
        const ink = getComputedStyle(text).color
        paint(ink)
        const fg = luminance()
        return { name: row.dataset.agentName, status: row.dataset.runtimeStatus,
          alpha, ink, bg, contrast: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05) }
      })
      return { scheme: document.documentElement.dataset.theme, family: document.body.className,
        focus: getComputedStyle(panel).getPropertyValue('--fleet-directory-alpha'), rows }
    })
    results.push({ name, ...reading })
    save('contrast.json', results)
    assert.equal(reading.scheme, scheme)
    if (family) assert.ok(reading.family.includes(name + '-mode'))
    console.log(name, reading.focus, reading.rows.filter(r => r.status === 'hibernating').map(r => r.contrast.toFixed(2)).join(' '))
  }
  for (const { rows, focus } of results) {
    assert.equal(Number(focus), 0.25)
    const sleeping = rows.filter(row => row.status === 'hibernating')
    const awake = rows.filter(row => row.status === 'awake')
    assert.ok(awake.length && sleeping.length >= 6)
    assert.ok(rows.filter(row => row.status !== 'hibernating').every(row => row.alpha === awake[0].alpha))
    assert.ok(Math.max(...sleeping.map(row => row.alpha)) < awake[0].alpha)
    assert.ok(Math.max(...sleeping.map(row => row.contrast)) < Math.min(...awake.map(row => row.contrast)))
    assert.ok(sleeping.every(row => row.contrast >= 3))
  }
}
