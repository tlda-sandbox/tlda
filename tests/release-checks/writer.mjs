// One person writing a paper in the browser's source editor, with a real
// keyboard, and what the editor tells them.
import { SCREENS } from './reader.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export class Writer {
  static async open({ browser, origin, project, screen, file = 'main.tex', name = 'reader' }) {
    const writer = new Writer()
    const { context, engine } = SCREENS[screen]
    Object.assign(writer, { origin, project, screen, file, name, touch: engine === 'webkit', pageErrors: [], notes: [] })
    writer.context = await browser.newContext(context)
    writer.page = await writer.context.newPage()
    writer.page.setDefaultTimeout(20_000)
    writer.page.on('pageerror', error => writer.pageErrors.push(String(error?.message || error).slice(0, 300)))
    await writer.page.addInitScript(device => {
      if (location.protocol === 'about:') return
      localStorage.setItem('tlda-device-id', device)
      localStorage.setItem('fleet-hud-expanded', '1')
    }, `checks-${name}`)
    await writer.load()
    return writer
  }

  /** Opens the page and puts the paper's source editor on screen. */
  async load() {
    const { page, origin, project, file, name } = this
    const device = `checks-${name}`
    await page.goto(`${origin}/?project=${project}&pw=1&name=${name}`)
    await page.waitForFunction(() => window.__tldraw_editor__ && window.__tldaCameraRestoredAt, null, { timeout: 60_000 })
    await page.waitForFunction(mine => window.__tldraw_editor__.getCurrentPageShapes()
      .some(shape => shape.type.startsWith('fleet-') && shape.props.deviceId === mine && document.querySelector(`[data-shape-id="${shape.id}"]`)), device, { timeout: 60_000 })
    await page.evaluate(({ file, mine }) => {
      const editor = window.__tldraw_editor__
      const own = editor.getCurrentPageShapes().filter(shape => shape.type.startsWith('fleet-') && shape.props.deviceId === mine)
      const open = own.find(shape => shape.type === 'fleet-source-editor')
      const beside = open || own.find(shape => shape.type === 'fleet-chat') || own[0]
      const id = open?.id || `shape:${mine}`
      const { userId, deviceId } = beside.props
      if (!open) editor.createShape({ id, type: 'fleet-source-editor', x: beside.x, y: beside.y, props: { w: 620, h: 620, file, line: 1, title: 'Source', userId, deviceId } })
      editor.deleteShapes(own.filter(shape => shape.id !== id).map(shape => shape.id))
      window.__checksPanel = { id }
    }, { file, mine: device })
    await page.waitForFunction(() => {
      const editor = window.__tldraw_editor__
      const held = window.__checksPanel
      const shape = editor.getShape(held.id)
      const panel = [...document.querySelectorAll(`[data-shape-id="${held.id}"]`)].find(item => item.getClientRects().length && item.querySelector('.cm-content'))
      if (!panel) return false
      const box = panel.getBoundingClientRect()
      const still = held.last && Math.abs(held.last[0] - box.left) < 1 && Math.abs(held.last[1] - box.top) < 1
      held.last = [box.left, box.top]
      if (!still) { held.stays = 0; return false }
      const [dx, dy] = [110 - box.left, 90 - box.top]
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) return ++held.stays >= 3
      const scale = box.width / shape.props.w
      editor.updateShape({ id: shape.id, type: shape.type, x: shape.x + dx / scale, y: shape.y + dy / scale })
      held.last = null
      return false
    }, null, { polling: 250, timeout: 40_000 }).catch(async error => {
      const seen = await page.evaluate(() => ({ kinds: window.__tldraw_editor__.getCurrentPageShapes().map(shape => shape.type), text: [...document.querySelectorAll('.fleet-source-editor-status, .cm-content')].map(item => item.textContent.slice(0, 200)) }))
      throw new Error(`The source editor could not be put on screen (${this.screen}): ${JSON.stringify(seen)} ${error.message.split('\n')[0]}`)
    })
  }

  /** Scrolls the editor until the line holding `words` shows, and puts the cursor at its end. */
  async goToLine(words) {
    const line = this.page.locator('.cm-line:visible', { hasText: words }).first()
    const box = await this.page.locator('.cm-scroller:visible').first().boundingBox()
    for (let i = 0; i < 80 && !await line.count(); i++) {
      await this.page.evaluate(down => {
        const scroller = [...document.querySelectorAll('.cm-scroller')].find(item => item.getClientRects().length)
        const most = scroller.scrollHeight - scroller.clientHeight
        // Down to the end first, then back up from there.
        if (window.__checksUp === undefined || scroller.scrollTop <= 1) window.__checksUp = false
        if (scroller.scrollTop >= most - 1) window.__checksUp = true
        scroller.scrollTop += (window.__checksUp ? -1 : 1) * down
      }, box.height * 0.7)
      await sleep(120)
    }
    if (!await line.count()) throw new Error(`The line “${words}” never showed in the editor (${this.screen})`)
    await line.scrollIntoViewIfNeeded()
    if (this.touch) await line.tap(); else await line.click()
    await this.page.keyboard.press('End')
    // A line can wrap, and End stops at the end of the wrapped row.
    await this.page.keyboard.press('End')
  }

  /** Sends the text for a build, as Cmd-S or Ctrl-S does. */
  async send() { await this.page.locator('.cm-content:visible').first().focus(); await this.page.keyboard.press('ControlOrMeta+s') }

  async type(text) { await this.page.keyboard.type(text, { delay: 12 }) }

  /** The whole text the editor holds, including lines not on screen. */
  text() {
    return this.page.evaluate(() => {
      const content = [...document.querySelectorAll('.cm-content')].find(item => item.getClientRects().length)
      const view = content?.cmTile?.view || content?.cmView?.view || content?.cmView?.rootView?.view
      return view ? view.state.doc.toString() : null
    })
  }

  /** What the person can read about the state of their writing. */
  async told() {
    const parts = await this.page.locator('.fleet-source-editor-status:visible, .fleet-source-editor-conflict-notice:visible').allTextContents()
    return parts.map(part => part.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ')
  }
  async waitToBeTold(pattern, ms) {
    const deadline = Date.now() + ms
    let last = ''
    while (Date.now() < deadline) {
      last = await this.told()
      if (pattern.test(last)) return last
      await sleep(100)
    }
    return null
  }
  close() { return this.context.close() }
}
