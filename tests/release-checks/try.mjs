// Runs one person's own browser script against a private copy of tlda on the
// check machine. Started by `node bin/release-checks.mjs <commit> --try <script>`.
//
// The script's default export gets, once per screen:
//   page, context, browser   Playwright's, at that screen's size
//   screen                   'laptop' (Chromium), 'ipad' or 'iphone' (WebKit)
//   url                      the page of your project, signed in as `reader`
//   origin, project          to build other addresses, such as /api/...
//   copy, checkout           the copy, and the linked folder an agent would edit
//   people                   made-up agents: people.helperSays(text) and so on
//   shot(name)               saves a screenshot to bring back
//   save(name, value)        saves JSON, or text, to bring back
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { createDocument, startCopy } from './app-copy.mjs'
import { openPeople } from './people.mjs'
import { SCREENS } from './reader.mjs'

const { values: options } = parseArgs({ options: {
  app: { type: 'string' }, work: { type: 'string' }, out: { type: 'string' }, playwright: { type: 'string' },
  script: { type: 'string' }, project: { type: 'string', default: '' }, root: { type: 'string', default: '' },
  screens: { type: 'string', default: 'laptop,ipad,iphone' }, together: { type: 'string', default: '3' },
} })
const playwright = createRequire(join(resolve(options.playwright), 'package.json'))('playwright')
const { default: script } = await import(pathToFileURL(resolve(options.script)).href)
const out = resolve(options.out)
const copies = new Set()
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, async () => { await Promise.allSettled([...copies].map(copy => copy.stop())); process.exit(130) })

async function linkFolder(copy, dir) {
  const checkout = join(dir, 'project')
  cpSync(resolve(options.project), checkout, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: checkout, env: copy.env, encoding: 'utf8' })
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'First draft')
  await copy.cli(['project', 'link', 'tryout', ...options.root.split(',')], checkout)
  const deadline = Date.now() + 300_000
  let status
  while (Date.now() < deadline) {
    status = (await (await fetch(`${copy.origin}/api/projects/tryout`)).json()).buildStatus
    if (status === 'success') return { project: 'tryout', checkout }
    if (status === 'failed' || status === 'error') break
    await new Promise(done => setTimeout(done, 1000))
  }
  throw new Error(`Your project did not build; its status is ${status}. The end of the server's log:\n${copy.tail('server')}`)
}

let failed = false
const one = async screen => {
  const dir = join(resolve(options.work), screen)
  const kept = join(out, screen)
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true }); mkdirSync(kept, { recursive: true })
  let copy, people, browser, page
  try {
    copy = await startCopy({ appDir: resolve(options.app), dir, withDaemon: Boolean(options.project) })
    copies.add(copy)
    people = await openPeople({ origin: copy.origin, appDir: copy.appDir, dir })
    const { project, checkout } = options.project ? await linkFolder(copy, dir) : { project: await createDocument(copy.origin) }
    browser = await playwright[SCREENS[screen].engine].launch()
    const context = await browser.newContext(SCREENS[screen].context)
    page = await context.newPage()
    page.on('pageerror', error => console.log(`[${screen}] page error: ${String(error.message).slice(0, 300)}`))
    await script({
      page, context, browser, screen, copy, people, project, checkout, origin: copy.browserOrigin,
      url: `${copy.browserOrigin}/?project=${project}&pw=1&name=reader`,
      shot: (name, target = page) => target.screenshot({ path: join(kept, `${name}.png`), scale: 'css' }),
      save: (name, value) => writeFileSync(join(kept, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2)),
    })
    console.log(`[${screen}] your script finished`)
  } catch (error) {
    failed = true
    console.log(`[${screen}] FAILED: ${String(error?.stack || error).slice(0, 3000)}`)
    await page?.screenshot({ path: join(kept, 'when-it-failed.png'), scale: 'css' }).catch(() => {})
    if (copy) for (const name of ['server', 'daemon']) writeFileSync(join(kept, `${name}.log`), copy.tail(name))
  } finally {
    people?.close()
    await browser?.close().catch(() => {})
    if (copy) { await copy.stop(); copies.delete(copy) }
    rmSync(dir, { recursive: true, force: true })
  }
}
const waiting = options.screens.split(',')
await Promise.all(Array.from({ length: Number(options.together) }, async () => { while (waiting.length) await one(waiting.shift()) }))
process.exit(failed ? 1 : 0)
