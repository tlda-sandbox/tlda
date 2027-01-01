// Runs the release checks on the check machine, against one built copy of tlda,
// and says in plain words what passed and what failed. Started by run.sh.
//
//   node check.mjs --app <built checkout> --work <folder> --out <folder>
//     [--checks chat,actions,end,cards,panels,layout,links,reading,lean,history,marks,settings,voice,microphone,agents,scroll,pages,front,notebook,classroom,writing,documents,ribbon,calls] [--screens laptop,ipad,iphone]
//     [--settings changed,standard] [--only <words in a step's name>]
//     [--runs N] [--together N]
import { createRequire } from 'node:module'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { startCopy, writeJson } from './app-copy.mjs'
import { SCREENS } from './reader.mjs'
import * as chatHoldsStill from './chat-holds-still.mjs'
import * as chatDoesWhatYouAsk from './chat-does-what-you-ask.mjs'
import * as chatStaysAtTheEnd from './chat-stays-at-the-end.mjs'
import * as chatCardsFold from './chat-cards-fold.mjs'
import * as panelsStayUp from './panels-stay-up.mjs'
import * as panelsComeAlong from './panels-come-along.mjs'
import * as linksAndPreviews from './links-and-previews.mjs'
import * as readingHoldsStill from './reading-holds-still.mjs'
import * as paperAndLean from './paper-and-lean.mjs'
import * as oldVersions from './old-versions.mjs'
import * as marksStayOnText from './marks-stay-on-text.mjs'
import * as settingsStayPut from './settings-stay-put.mjs'
import * as dictation from './dictation.mjs'
import * as microphone from './microphone.mjs'
import * as agentsPanel from './agents-panel.mjs'
import * as scrollUnderPointer from './scroll-under-pointer.mjs'
import * as pageOpenings from './page-openings.mjs'
import * as frontPage from './front-page.mjs'
import * as notebook from './notebook.mjs'
import * as classroom from './classroom.mjs'
import * as noWritingLost from './no-writing-lost.mjs'
import * as calls from './calls.mjs'
import * as paperDocuments from './paper-documents.mjs'
import * as sideBySide from './side-by-side.mjs'
import * as librarySaves from './library-saves.mjs'

const { values: options } = parseArgs({ options: {
  app: { type: 'string' }, work: { type: 'string' }, out: { type: 'string' }, playwright: { type: 'string' },
  checks: { type: 'string', default: 'chat,actions,end,cards,panels,layout,links,reading,lean,history,marks,settings,voice,microphone,agents,scroll,pages,front,notebook,classroom,writing,documents,ribbon,calls,library' }, screens: { type: 'string', default: 'laptop,ipad,iphone' }, settings: { type: 'string', default: 'changed' },
  only: { type: 'string', default: '' }, runs: { type: 'string', default: '1' }, together: { type: 'string', default: '3' },
} })
const appDir = resolve(options.app)
const out = resolve(options.out)
mkdirSync(out, { recursive: true })
const playwright = createRequire(join(resolve(options.playwright), 'package.json'))('playwright')
const known = [chatHoldsStill, chatDoesWhatYouAsk, chatStaysAtTheEnd, chatCardsFold, panelsStayUp, panelsComeAlong, linksAndPreviews, readingHoldsStill, paperAndLean, oldVersions, marksStayOnText, settingsStayPut, dictation, microphone, agentsPanel, scrollUnderPointer, pageOpenings, frontPage, notebook, classroom, noWritingLost, paperDocuments, sideBySide, calls, librarySaves]
const checks = options.checks.split(',').map(id => {
  const check = known.find(item => item.id === id)
  if (!check) { console.error(`There is no check called ${id}. The checks are: ${known.map(item => item.id).join(', ')}`); process.exit(2) }
  return check
})
// What a check runs under, out of what was asked for and what it has.
const variants = check => {
  const settings = options.settings.split(',').filter(name => check.SETTINGS[name])
  return (settings.length ? settings : Object.keys(check.SETTINGS)).flatMap(setting =>
    options.screens.split(',').filter(screen => check.screens.includes(screen)).map(screen => ({ check, settings: setting, screen })))
}

const labelOf = (check, screen) => check.engine === 'chromium' ? SCREENS[screen].label.replace('WebKit', 'Chromium') : check.engine === 'webkit' ? SCREENS[screen].label.replace('Chromium', 'WebKit') : SCREENS[screen].label

const copies = new Set()
const browsers = new Set()
const stopEverything = async () => {
  await Promise.allSettled([...browsers].map(browser => browser.close()))
  await Promise.allSettled([...copies].map(copy => copy.stop()))
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, async () => { await stopEverything(); process.exit(130) })

const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 80)

async function oneRun({ check, screen, settings, run, part }) {
  const name = `${check.id}-${screen}-${settings}-${run}` + (part ? '-' + part.id : '')
  const dir = join(resolve(options.work), name)
  const kept = join(out, name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true }); mkdirSync(kept, { recursive: true })
  const startedAt = Date.now()
  const result = { check: check.id, screen, settings, run, startedAt: new Date(startedAt).toISOString(), durationMs: 0, steps: [], pageErrors: [], notes: [] }
  let copy, prepared, browser, services
  // History can take more than ten minutes. Time the gap between completed
  // steps, separately for each screen, settings choice and document.
  let timer, stalled
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const last = result.steps.at(-1)?.name
      stalled = `${name} at ${new Date().toISOString()}: ten minutes without a completed step${last ? ` since “${last}”` : ' since starting'}`
      console.error(stalled)
      reject(new Error(stalled))
    }, 600_000)
  })
  const watch = (work, dispose) => Promise.race([deadline, Promise.resolve(work).then(value => {
    // A setup operation can finish after its worker moved to the next part.
    if (stalled) return dispose?.(value)
    return value
  })])
  try {
    services = await watch(check.services?.({ appDir, dir }), value => value?.stop())
    copy = await watch(startCopy({ appDir, dir, services, withDaemon: ['writing', 'agents', 'documents', 'ribbon'].includes(check.id) }), value => value.stop())
    copies.add(copy)
    prepared = await watch(check.prepare({ copy, appDir, dir, settings, part }), value => value?.close())
    const engine = check.engine || SCREENS[screen].engine
    browser = await watch(playwright[engine].launch(check.launch?.[engine]), value => value.close())
    browsers.add(browser)
    await watch(check.run({
      ...prepared, services, browser, origin: copy.origin, browserOrigin: copy.browserOrigin, network: copy.network, screen, settings, only: options.only,
      report: {
        step: outcome => {
          if (stalled) return
          result.steps.push(outcome)
          timer.refresh()
        },
        note: text => { if (!stalled) result.notes.push(text) },
        evidence: async (what, reader, frames) => {
          if (stalled) return
          const base = join(kept, slug(what))
          writeFileSync(`${base}.json`, JSON.stringify(frames))
          await reader.page.screenshot({ path: `${base}.png` }).catch(() => {})
        },
        page: readers => {
          if (stalled) return
          for (const reader of readers) { result.pageErrors.push(...reader.pageErrors); result.notes.push(...reader.notes) }
        },
      },
    }))
  } catch (error) {
    result.error = String(error?.stack || error).slice(0, 3000)
    if (copy) for (const name of ['server', 'daemon', ...(services ? ['livekit'] : [])]) writeFileSync(join(kept, `${name}.log`), copy.tail(name))
    const pages = browser?.contexts().flatMap(context => context.pages()) || []
    for (const [index, page] of pages.entries()) {
      if (stalled) break
      await watch(page.screenshot({ path: join(kept, `page-${index + 1}.png`) })).catch(() => {})
    }
  } finally {
    prepared?.close()
    if (browser) { browsers.delete(browser); await watch(browser.close()).catch(() => {}) }
    clearTimeout(timer)
    if (stalled) result.error = stalled
    if (copy) { await copy.stop(); copies.delete(copy) }
    services?.stop()
    rmSync(dir, { recursive: true, force: true })
  }
  result.durationMs = Date.now() - startedAt
  const passed = !result.error && result.steps.length > 0 && result.steps.every(step => step.ok || step.knownFault)
  console.log(`  finished ${labelOf(check, screen)}, ${check.SETTINGS[settings].label}, run ${run}${part ? " " + part.id : ""}: ${passed ? 'ok' : 'problems'} (${Math.round(result.durationMs / 1000)}s)`)
  writeJson(join(kept, 'result.json'), result)
  return result
}

const suiteStartedAt = Date.now()
const jobs = []
for (let run = 1; run <= Number(options.runs); run++) {
  for (const check of checks) for (const variant of variants(check)) jobs.push({ ...variant, run })
}
// Queue independent documents under the same worker limit as ordinary runs.
// Keep one result per logical case, even when a document could not start.
const waiting = jobs.flatMap(job => {
  if (options.only || !job.check.parts) return [{ job }]
  job.results = []
  return job.check.parts.map((part, index) => ({ job, part, index }))
})
// Start the 16-step paper and notes edits for all screens first. Results
// still use the original indexes, independent of start or completion order.
waiting.sort((a, b) => (b.part?.steps ?? 0) - (a.part?.steps ?? 0))
await Promise.all(Array.from({ length: Math.min(Number(options.together), waiting.length) }, async () => {
  while (waiting.length) {
    const { job, part, index } = waiting.shift()
    const result = await oneRun({ ...job, part })
    if (part) job.results[index] = result
    else job.result = result
  }
}))
const results = jobs.map(job => job.results ? job.check.combineParts(job.results) : job.result)
await stopEverything()
const suiteElapsedSec = Math.round((Date.now() - suiteStartedAt) / 1000)
console.log(`\nFinished ${results.length} run(s) in ${Math.floor(suiteElapsedSec / 60)}m ${suiteElapsedSec % 60}s (together=${options.together})`)
writeJson(join(out, 'results.json'), results)

let blocked = results.length === 0
if (blocked) console.log('  FAILED  no cases ran')
for (const check of checks) {
  console.log(`\n${check.title}`)
  for (const { settings, screen } of variants(check)) {
    const runs = results.filter(result => result.check === check.id && result.screen === screen && result.settings === settings)
    console.log(`\n${labelOf(check, screen)}, ${check.SETTINGS[settings].label}${runs.length > 1 ? `, ${runs.length} runs` : ''}`)
    for (const result of runs.filter(item => !item.steps.length && !item.error)) {
      blocked = true
      console.log(`  FAILED  run ${result.run} had no steps`)
    }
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
if (options.only) console.log(`\nOnly the steps named “…${options.only}…” ran, so this can’t clear a release.`)
console.log(blocked ? '\nDON’T RELEASE: something above failed.' : options.only ? '\nThose steps passed.' : '\nNothing here blocks the release.')
process.exit(blocked ? 1 : 0)
