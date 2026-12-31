// Two people meet in tlda instead of in a video app: they call from the front
// page, go through three projects, one of them reloads, and afterwards there is
// one transcript with both names and nothing missing.
import { createProject } from './app-copy.mjs'
import { startCallServices } from './call-services.mjs'
import { registerReader } from './people.mjs'
import { SCREENS } from './reader.mjs'
import { VOCABULARY, addCameras, addMicrophone, addSpeechService } from './speech.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const until = async (check, what, ms = 20_000) => {
  const deadline = Date.now() + ms
  for (;;) {
    const got = await check()
    if (got) return got
    if (Date.now() > deadline) throw new Error(`waited ${ms / 1000} s: ${what}`)
    await sleep(100)
  }
}

export const id = 'calls'
export const title = 'Two people can meet in tlda, and every word is written down once under the right name'
export const screens = ['laptop', 'ipad', 'iphone']
export const SETTINGS = { standard: { label: 'standard settings' } }
export const services = startCallServices
// Chromium won't connect a call to this machine itself unless told it may.
export const launch = { chromium: { args: ['--allow-loopback-in-peer-connection', '--disable-features=WebRtcHideLocalIpsWithMdns'] } }

const PROJECTS = [['north-bed', 'North bed'], ['south-bed', 'South bed'], ['east-bed', 'East bed']]

export async function prepare({ copy, appDir }) {
  for (const [name, title] of PROJECTS) await createProject(copy.origin, { name, title, files: [['main.md', `# ${title}\n\nA short page.\n`]] })
  for (const name of ['robin', 'wren', 'finch']) await registerReader({ origin: copy.origin, appDir }, { id: `fleet:${name}`, name })
  return { close() {} }
}

export async function run({ browser, browserOrigin: origin, services: { soundFrom, doubled }, screen, report, only = '' }) {
  const { context: contextOptions, engine } = SCREENS[screen]
  const touch = engine === 'webkit'
  const pageErrors = []
  let next = 0
  const words = count => Array.from({ length: count }, () => VOCABULARY[next++ % VOCABULARY.length])

  const arrive = async name => {
    const context = await browser.newContext(contextOptions)
    await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
    await addMicrophone(context)
    await addCameras(context)
    const page = await context.newPage()
    const dictation = await addSpeechService(page)
    page.setDefaultTimeout(15_000)
    page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
    const person = { name, page, said: [], loads: 0 }
    page.on('load', () => person.loads++)
    const press = locator => touch ? locator.tap() : locator.click()
    const button = page.locator('.call-button')
    /** Waits for something on the page, and says where it was if it never comes. */
    const see = (what, check, value) => page.waitForFunction(check, value, { timeout: 30_000 }).catch(async () => { throw new Error(`${name} never saw ${what}; the page at ${page.url().replace(origin, '')} says “${(await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 250)}”`) })
    const front = () => see('the front page', () => document.querySelector('.PickerScreen') && document.querySelector('.fleet-chat-shape'))
    /** In the call, and the speech service is getting this page's sound. */
    const talking = async () => {
      await button.locator('.call-button-transcript').waitFor()
      const before = soundFrom(name)
      await until(() => soundFrom(name) > before + 5, `${name}’s sound never reached the speech service`)
    }
    await page.goto(`${origin}/?name=${name}`)
    await front()
    await button.waitFor()
    return Object.assign(person, {
      context, button, talking, press, dictation,
      shows: () => button.innerText().then(text => text.replace(/\s+/g, ' ').trim()),
      call: async label => { await press(button.getByRole('button', { name: label, exact: true })); await talking() },
      leave: () => press(button.getByRole('button', { name: 'Leave' })),
      say: async (count = 3) => { const said = words(count); person.said.push(...said); await page.evaluate(([tones]) => window.__checksSay(tones, 200, 80), [said.map(word => 400 + VOCABULARY.indexOf(word) * 110)]) },
      open: async title => {
        await press(page.locator('.PickerScreen').getByText(title, { exact: true }).first())
// Not by its title: a phone may open a project at the chat, with the page off screen.
        const project = PROJECTS.find(item => item[1] === title)[0]
        await see(title, project => window.__tldraw_editor__ && !document.querySelector('.PickerScreen') && new URL(location.href).searchParams.get('project') === project, project)
      },
      index: async () => {
        const link = page.getByRole('link', { name: '← Index' }).first()
        await press(page.getByLabel('Open table of contents').first()); await sleep(500)
        await press(link); await front()
      },
      reload: async () => { await page.reload(); await talking() },
    })
  }

  const step = async (name, body) => {
    if (!name.includes(only)) return
    const outcome = { name, places: [] }
    const people = []
    try {
      const problems = await body(async who => { const person = await arrive(who); people.push(person); reader = person; return person })
      outcome.places.push({ where: 'on both screens', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) for (const person of people) await report.evidence(`${person.name} ${name}`, person, await person.shows().catch(() => null))
    report.step(outcome)
    for (const person of people) await person.context.close()
  }

  // Only the browsers in a call can read it, so these ask as the last person to arrive.
  let reader = null
  const meetings = async () => (await (await reader.context.request.get(`${origin}/api/calls`)).json()).meetings
  const read = async id => (await reader.context.request.get(`${origin}/api/calls/${id}/transcript.md`)).text()
  /** What the document says each person said, and where. */
  const spoken = text => {
    const by = new Map(), where = new Map()
    let who = null
    for (const line of text.split('\n')) {
      const heading = /^\*\*(.+?)\*\* · (?:\[(.+?)\]\(|(the index))/.exec(line)
      if (heading) { who = heading[1]; where.set(who, [...where.get(who) ?? [], heading[2] || heading[3]]) }
      else if (who && line && !line.startsWith('*') && !line.startsWith('#')) by.set(who, [...by.get(who) ?? [], ...line.split(' ')])
    }
    return { by, where: new Map([...where].map(([name, places]) => [name, places.filter((place, i) => place !== places[i - 1])])) }
  }

  await step('two people call from the front page, go through three projects, and one of them reloads', async arrives => {
    const problems = []
    const [robin, wren] = [await arrives('robin'), await arrives('wren')]
    const page = () => wren.page.evaluate(() => [...document.querySelectorAll('.PickerScreen, .index-settings-btn, .picker-search, .project-index-row')].map(item => { const { x, y, width, height } = item.getBoundingClientRect(); return [x, y, width, height].map(Math.round) }).join(' '))
    // The list of projects goes on filling in for a moment after it appears.
    let still = await page()
    await until(async () => { await sleep(1200); const was = still; still = await page(); return was === still }, 'the front page never came to rest')
    await robin.call('Call')
    await until(async () => (await wren.shows()).startsWith('robin is in a call'), 'wren was never told robin was in a call')
    await wren.call('Join')
    if (await page() !== still) problems.push('something else on the page moved when the call showed')
    await until(async () => (await robin.shows()).startsWith('wren'), 'robin was never shown wren had joined')
    for (const person of [robin, wren]) if (!(await person.button.locator('.call-button-transcript').getAttribute('title')).includes('Transcript on')) problems.push(`${person.name} couldn’t see that the transcript was on`)

    let beforeReload = 0
    await robin.say(); await wren.say()
    for (const [index, [, title]] of PROJECTS.entries()) {
      for (const person of [robin, wren]) { if (index) await person.index(); await person.open(title) }
      await robin.say(); await wren.say()
      if (index === 1) { await robin.say(4); beforeReload = robin.said.length; await robin.reload(); await robin.say(); await wren.say() }
    }
    if (robin.loads !== 2 || wren.loads !== 1) problems.push(`going around loaded new pages: robin had ${robin.loads - 2} too many and wren ${wren.loads - 1}`)
    const together = await Promise.all([robin, wren].map(person => person.page.evaluate(() => window.__tldaLiveSession.room()?.remoteParticipants.size)))
    if (together.some(others => others !== 1)) problems.push('they weren’t both still in the call at the end')
    await robin.leave(); await wren.leave()
    await until(async () => { const text = await read((await meetings())[0].id); return text.includes('robin left') && text.includes('wren left') }, 'the transcript never said they both left')

    const all = await meetings()
    const outsider = await browser.newContext()
    if ((await (await outsider.request.get(`${origin}/api/calls`)).json()).meetings.length || (await outsider.request.get(`${origin}/api/calls/${all[0].id}/transcript.md`)).ok()) problems.push('somebody who wasn’t in the call could read it')
    await outsider.close()
    if (all.length !== 1) problems.push(`there were ${all.length} transcripts of one meeting`)
    const text = await read(all[0].id), { by, where } = spoken(text)
    // A busy page can be thrown away with its last sound unsent. That may cost the
    // words just before the reload, and only if the transcript says so there.
    const marked = /\*robin(’s sound)? was cut off/.test(text)
    const lost = (got, said) => marked && got.length < said.length && got.length >= said.length - 7 && [...said.slice(0, got.length - (said.length - beforeReload)), ...said.slice(beforeReload)].join(' ') === got.join(' ')
    if ([...by.keys()].sort().join() !== 'robin,wren') problems.push(`the names in the transcript were ${[...by.keys()].join(', ') || 'missing'}`)
    const marks = text.match(/^\*.*(cut off|missing|heard by).*$/gm) ?? []
    report.note(`gaps marked: ${marks.map(mark => mark.replace(/^\*| · .*$/g, '')).join('; ') || 'none'}`)
    for (const person of [robin, wren]) {
      const got = (by.get(person.name) ?? []).join(' ')
      if (person === robin && lost(got.split(' '), person.said)) report.note(`the reload cost ${person.said.length - got.split(' ').length} word(s), and the transcript says where`)
      else if (got !== person.said.join(' ')) problems.push(`${person.name} said “${person.said.join(' ')}” and the transcript has “${got}”${doubled().length ? ` (the speech service was sent twice: ${doubled().join('; ')})` : ''}`)
      const places = (where.get(person.name) ?? []).join(', ')
      if (places !== ['the index', ...PROJECTS.map(([, title]) => title)].join(', ')) problems.push(`it says ${person.name} spoke in ${places}`)
    }
    return problems
  })

  await step('a third person sees who is there, joins, and leaves without ending it', async arrives => {
    const problems = []
    const [robin, wren, finch] = [await arrives('robin'), await arrives('wren'), await arrives('finch')]
    await robin.call('Call'); await wren.call('Join')
    await until(async () => /robin and wren are in a call|wren and robin are in a call/.test(await finch.shows()), 'finch was never told who was in the call')
    await finch.call('Join'); await finch.say(); await sleep(1500)
    await finch.leave()
    await until(async () => (await finch.shows()).endsWith('Join'), 'finch could not leave')
    await robin.say(); await sleep(1500)
    const { by } = spoken(await read((await meetings())[0].id))
    for (const person of [robin, finch]) if ((by.get(person.name) ?? []).slice(-3).join() !== person.said.join()) problems.push(`the transcript didn’t have what ${person.name} said`)
    await robin.leave(); await wren.leave()
    return problems
  })
  const saidIn = text => (text.toLowerCase().match(/[a-z]+/g) ?? []).filter(word => VOCABULARY.includes(word)).join(' ')

  await step('dictating during a call says who hears it, and muting keeps it from them', async arrives => {
    const problems = []
    const [robin, wren] = [await arrives('robin'), await arrives('wren')]
    await robin.call('Call'); await wren.call('Join')
    const box = robin.page.locator('.fleet-chat-shape textarea').last(), note = robin.page.locator('.call-hears-you')
    if (await note.count()) problems.push('the box said somebody could hear before robin was dictating')
    await robin.press(box); await sleep(300); await robin.press(robin.page.locator('.fleet-composer-mic-toggle:visible').first())
    await until(async () => robin.dictation.connected() && await note.count(), 'the message box never said wren could hear', 10_000)
    if (await note.innerText() !== 'wren can hear this') problems.push(`the box said “${await note.innerText()}”`)
    const before = await box.boundingBox()
    await sleep(1500); await robin.say(); await sleep(1800)
    const heard = [...robin.said]
    await robin.press(note)
    await until(async () => !await note.count(), 'pressing the note didn’t mute the call')
    await until(async () => await wren.button.locator('.call-muted-mark').count(), 'wren was never shown robin was muted')
    const after = await box.boundingBox()
    if (before.x !== after.x || before.width !== after.width) problems.push('the message box moved')
    await sleep(500); await robin.say(); await sleep(2500)
    const boxed = saidIn(await box.inputValue())
    if (boxed !== robin.said.join(' ')) problems.push(`robin dictated “${robin.said.join(' ')}” and the box has “${boxed}”`)
    const { by } = spoken(await read((await meetings())[0].id)), written = (by.get('robin') ?? []).slice(-heard.length).join(' ')
    if (written !== heard.join(' ')) problems.push(`the call heard “${heard.join(' ')}” and its transcript ends “${written}”`)
    await box.fill(''); await robin.leave(); await wren.leave()
    return problems
  })

  await step('you can choose your camera, hide your own picture, and see yourself as in a mirror', async arrives => {
    const problems = []
    const [robin, wren] = [await arrives('robin'), await arrives('wren')]
    await robin.call('Call'); await wren.call('Join')
    for (const person of [robin, wren]) await person.press(person.button.getByRole('button', { name: 'Turn camera on' }))
    const video = robin.page.locator('.call-video'), you = video.getByRole('button', { name: 'You' })
    /** The pictures on a screen: whose, and whether turned. */
    const pictures = person => person.page.evaluate(() => [...document.querySelectorAll('.call-video video')].map(item => `${item.parentElement.innerText.trim()}${getComputedStyle(item).transform.startsWith('matrix(-1') ? ' mirrored' : ''}`).sort().join(', '))
    const shows = (person, wanted) => until(async () => await pictures(person) === wanted, `${person.name} should see ${wanted}`).catch(async error => { throw new Error(`${error.message}, and sees ${await pictures(person)}`) })
    await shows(robin, 'You mirrored, wren'); await shows(wren, 'You mirrored, robin')
    const sent = () => robin.page.evaluate(() => [...window.__tldaLiveSession.room().localParticipant.videoTrackPublications.values()][0]?.videoTrack?.mediaStreamTrack.label)
    await robin.press(you); await robin.press(video.getByText('Back camera'))
    await until(async () => await sent() === 'Back camera', 'the call never changed cameras')
    await shows(robin, 'You, wren'); await shows(wren, 'You mirrored, robin')
    await robin.press(you); await robin.press(video.getByText('Hide my picture'))
    await shows(robin, 'wren'); await shows(wren, 'You mirrored, robin')
    await robin.reload(); await shows(robin, 'wren')
    await until(async () => await sent() === 'Back camera', 'after a reload the call had another camera')
    await robin.press(video.getByRole('button', { name: 'Show my picture' })); await shows(robin, 'You, wren')
    await wren.leave(); await shows(robin, 'You'); await robin.leave()
    return problems
  })
  report.page([{ pageErrors, notes: [] }])
}
