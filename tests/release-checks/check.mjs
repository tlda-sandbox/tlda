// Runs the release checks on the check machine, against one built copy of tlda,
// and says in plain words what passed and what failed. Started by run.sh.
//
//   node check.mjs --app <built checkout> --work <folder> --out <folder>
//     [--screens laptop,ipad,iphone] [--settings changed,standard] [--runs N]
import { createRequire } from 'node:module'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createDocument, saveSettings, startCopy, writeJson } from './app-copy.mjs'
import { openPeople, READER } from './people.mjs'
import { SCREENS } from './reader.mjs'
import * as chatHoldsStill from './chat-holds-still.mjs'

const { values: options } = parseArgs({ options: {
  app: { type: 'string' }, work: { type: 'string' }, out: { type: 'string' }, playwright: { type: 'string' },
  screens: { type: 'string', default: 'laptop,ipad,iphone' }, settings: { type: 'string', default: 'changed' },
  runs: { type: 'string', default: '1' }, together: { type: 'string', default: '3' },
} })
const appDir = resolve(options.app)
const out = resolve(options.out)
mkdirSync(out, { recursive: true })
const playwright = createRequire(join(resolve(options.playwright), 'package.json'))('playwright')
const check = chatHoldsStill

const copies = new Set()
const browsers = new Set()
const stopEverything = async () => {
  await Promise.allSettled([...browsers].map(browser => browser.close()))
  await Promise.allSettled([...copies].map(copy => copy.stop()))
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, async () => { await stopEverything(); process.exit(130) })

const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 80)

async function oneRun({ screen, settings, run }) {
  const name = `${screen}-${settings}-${run}`
  const dir = join(resolve(options.work), name)
  const kept = join(out, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true }); mkdirSync(kept, { recursive: true })
  const result = { screen, settings, run, steps: [], pageErrors: [], notes: [] }
  let copy, people, browser
  try {
    copy = await startCopy({ appDir, dir })
    copies.add(copy)
    const project = await createDocument(copy.origin)
    people = await openPeople({ origin: copy.origin, appDir, dir })
    await saveSettings(copy.origin, READER.id, check.SETTINGS[settings].prefs)
    await check.writeHistory(people)
    browser = await playwright[SCREENS[screen].engine].launch()
    browsers.add(browser)
    await check.run({
      browser, origin: copy.origin, project, screen, settings, people,
      report: {
        step: outcome => result.steps.push(outcome),
        note: text => result.notes.push(text),
        evidence: async (what, reader, frames) => {
          const base = join(kept, slug(what))
          writeFileSync(`${base}.json`, JSON.stringify(frames))
          await reader.page.screenshot({ path: `${base}.png` }).catch(() => {})
        },
        page: readers => { for (const reader of readers) { result.pageErrors.push(...reader.pageErrors); result.notes.push(...reader.notes) } },
      },
    })
  } catch (error) {
    result.error = String(error?.stack || error).slice(0, 3000)
    if (copy) writeFileSync(join(kept, 'server.log'), copy.tail('server'))
    const pages = browser?.contexts().flatMap(context => context.pages()) || []
    for (const [index, page] of pages.entries()) await page.screenshot({ path: join(kept, `page-${index + 1}.png`) }).catch(() => {})
  } finally {
    people?.close()
    if (browser) { browsers.delete(browser); await browser.close().catch(() => {}) }
    if (copy) { await copy.stop(); copies.delete(copy) }
    rmSync(dir, { recursive: true, force: true })
  }
  const passed = !result.error && result.steps.length > 0 && result.steps.every(step => step.ok || step.knownFault)
  console.log(`  finished ${SCREENS[screen].label}, ${check.SETTINGS[settings].label}, run ${run}: ${passed ? 'ok' : 'problems'}`)
  writeJson(join(kept, 'result.json'), result)
  return result
}

const jobs = []
for (let run = 1; run <= Number(options.runs); run++) {
  for (const settings of options.settings.split(',')) for (const screen of options.screens.split(',')) jobs.push({ screen, settings, run })
}
const results = []
const waiting = [...jobs]
await Promise.all(Array.from({ length: Math.min(Number(options.together), jobs.length) }, async () => {
  while (waiting.length) results.push(await oneRun(waiting.shift()))
}))
await stopEverything()
writeJson(join(out, 'results.json'), results)

console.log(`\n${check.title}`)
let blocked = false
for (const settings of options.settings.split(',')) {
  for (const screen of options.screens.split(',')) {
    const runs = results.filter(result => result.screen === screen && result.settings === settings)
    console.log(`\n${SCREENS[screen].label}, ${check.SETTINGS[settings].label}${runs.length > 1 ? `, ${runs.length} runs` : ''}`)
    for (const result of runs.filter(item => item.error)) {
      blocked = true
      console.log(`  FAILED  run ${result.run} could not finish: ${result.error.split('\n')[0]}`)
    }
    for (const name of new Set(runs.flatMap(result => result.steps.map(step => step.name)))) {
      const steps = runs.flatMap(result => result.steps.filter(step => step.name === name))
      const failed = steps.filter(step => !step.ok)
      const missing = runs.length - steps.length
      const knownFault = steps.some(step => step.knownFault)
      const count = runs.length > 1 ? ` in ${failed.length} of ${steps.length} runs` : ''
      if (missing) { blocked = true; console.log(`  FAILED  ${name}: never ran in ${missing} of ${runs.length} runs`) }
      if (!failed.length) { if (steps.length) console.log(knownFault ? `  passed  ${name} (this was a known fault: make it block releases now)` : `  passed  ${name}`); continue }
      const why = failed.flatMap(step => [...step.places.flatMap(place => place.problems.map(problem => `${place.where}, ${problem}`)), ...(step.error ? [step.error] : [])])
      if (knownFault) console.log(`  KNOWN FAULT, NOT FIXED  ${name}${count}`)
      else { blocked = true; console.log(`  FAILED  ${name}${count}`) }
      for (const line of [...new Set(why)].slice(0, 8)) console.log(`            ${line}`)
    }
  }
}
const errors = [...new Set(results.flatMap(result => result.pageErrors))]
if (errors.length) console.log(`\nErrors the page reported (these don’t decide the result):\n${errors.slice(0, 10).map(error => `  ${error}`).join('\n')}`)
const notes = [...new Set(results.flatMap(result => result.notes))]
if (notes.length) console.log(`\nAlso seen (these don’t decide the result):\n${notes.slice(0, 10).map(note => `  ${note.slice(0, 200)}`).join('\n')}`)
console.log(blocked ? '\nDON’T RELEASE: something above failed.' : '\nNothing here blocks the release.')
process.exit(blocked ? 1 : 0)
