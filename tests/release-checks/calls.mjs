// Two people meet in tlda instead of in a video app: they turn Voice on in the
// contents or on the front page, go through three projects, one of them reloads,
// and afterwards there is one transcript with both names and nothing missing.
import { createProject } from './app-copy.mjs'
import { startCallServices } from './call-services.mjs'
import { registerReader } from './people.mjs'
import { SCREENS } from './reader.mjs'
import { VOCABULARY, addCameras, addMicrophone, addSpeechService } from './speech.mjs'
import { checkFailedMicStop } from './stop-dictation.mjs'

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

  const arrive = async (name, beforeOpen) => {
    const context = await browser.newContext(contextOptions)
    await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false }) })
    await addMicrophone(context)
    await addCameras(context)
    await context.addInitScript(() => {
      const tracks = window.__checksTracks = [], { mediaDevices } = navigator, get = mediaDevices.getUserMedia, clone = MediaStreamTrack.prototype.clone
      mediaDevices.getUserMedia = async wanted => { const stream = await get.call(mediaDevices, wanted); tracks.push(...stream.getTracks()); return stream }
      MediaStreamTrack.prototype.clone = function () { const made = clone.call(this); if (tracks.includes(this)) tracks.push(made); return made }
    })
    const page = await context.newPage()
    const dictation = await addSpeechService(page)
    page.setDefaultTimeout(15_000)
    page.on('pageerror', error => pageErrors.push(String(error?.message || error).slice(0, 300)))
    const person = { name, page, said: [], loads: 0 }
    page.on('load', () => person.loads++)
    const press = locator => touch ? locator.tap() : locator.click()
    /** Waits for something on the page, and says where it was if it never comes. */
    const see = (what, check, value) => page.waitForFunction(check, value, { timeout: 30_000 }).catch(async () => { throw new Error(`${name} never saw ${what}; the page at ${page.url().replace(origin, '')} says “${(await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 250)}”`) })
    const front = () => see('the front page', () => document.querySelector('.PickerScreen') && document.querySelector('.fleet-chat-shape'))
    /** In the call, and the speech service is getting this page's sound. */
    const talking = async () => {
      const before = soundFrom(name)
      await until(() => soundFrom(name) > before + 5, `${name}’s sound never reached the speech service`)
    }
    await beforeOpen?.(page)
    await page.goto(`${origin}/?name=${name}`)
    await front()
    return Object.assign(person, {
      context, talking, press, dictation,
      /** Presses Voice or Video in the contents, by what it says it will do, and closes them again. */
      contents: async what => {
        const wanted = page.getByRole('button', { name: what }).first()
        // On the front page they are in Settings.
        await press(page.locator('.phone-toc-btn').first()); await wanted.waitFor(); await sleep(400)
        await press(wanted); await sleep(200)
        if (await page.locator('.doc-panel-open').count()) await page.evaluate(() => window.dispatchEvent(new CustomEvent('toc-button-toggle')))
        await sleep(400)
      },
      /** Presses one of your own controls on the video, which show while you point at it or after a tap. */
      own: async button => {
        if (touch) { await page.locator('.call-pictures').first().tap({ position: { x: 40, y: 30 } }); await sleep(500) }
        await press(button)
      },
      call: async () => { await person.contents('Join the live voice room'); await talking() },
      /** With Voice and Video both off, they have left. */
      leave: async () => {
        await person.contents(/^(Leave the live voice room|Turn your voice off)$/)
        if (await page.evaluate(() => !!window.__tldaLiveSession?.room())) await person.contents(/^Turn camera off/)
      },
      /** Whether the browser's microphone or camera light would be on. */
      listening: () => page.evaluate(() => window.__checksTracks.filter(track => track.readyState === 'live').map(track => track.kind).join()),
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
      const problems = await body(async (who, beforeOpen) => { const person = await arrive(who, beforeOpen); people.push(person); return person })
      outcome.places.push({ where: 'on both screens', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 600) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) for (const person of people) await report.evidence(`${person.name} ${name}`, person, null)
    report.step(outcome)
    for (const person of people) await person.context.close()
  }

  const joiningFeedback = () => step('Voice shows why the second caller cannot speak or join', async arrives => {
    const robin = await arrives('robin')
    const voice = (person, wording) => person.page.locator('.toc-bottom-controls').getByRole('button', { name: wording }).first()
    const visibleLabel = (person, label) => person.page.locator('.toc-bottom-controls').getByText(label, { exact: true }).waitFor()
    const settings = person => person.press(person.page.locator('.phone-toc-btn').first())
    const join = person => person.press(voice(person, 'Join the live voice room'))
    const peers = person => person.page.evaluate(() => {
      const room = window.__tldaLiveSession?.room()
      return room?.state === 'connected' ? room.remoteParticipants.size : null
    })
    const capture = (name, person, extra = {}) => report.evidence(name, person, extra)

    await settings(robin); await join(robin)
    await until(async () => await peers(robin) === 0, 'the first caller was never alone in the room')
    if (await robin.page.getByText('Voice on · just you', { exact: true }).isVisible()) throw new Error('The solo label appeared without its pause')
    await visibleLabel(robin, 'Voice on · just you')
    await capture('the first caller sees Voice on just you', robin, { otherPeople: 0 })

    const denied = [
      ['token refused', '**/api/livekit/token', 403],
      ['voice file missing', /\/assets\/LiveRoomAudio-[^/]+\.js(?:\?.*)?$/, 404],
    ]
    for (const [failure, route, status] of denied) {
      let refused = 0
      const wren = await arrives('wren', page => page.route(route, request => {
        refused++
        return request.fulfill({ status })
      }))
      await settings(wren); await join(wren)
      await visibleLabel(wren, "Couldn't join")
      if (!refused || await peers(robin) !== 0 || await peers(wren) !== null) throw new Error(`${failure} did not leave the callers apart`)
      await capture(failure, wren, { rejectedRequests: refused, otherPeople: 0 })
      await wren.context.close()
    }

    const blocked = await arrives('wren')
    await blocked.page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Permission denied', 'NotAllowedError') }
    })
    await settings(blocked); await join(blocked)
    await visibleLabel(blocked, 'Mic blocked')
    await until(async () => await peers(robin) === 1, 'the caller with a blocked microphone did not join')
    if (await blocked.listening()) throw new Error('A blocked microphone still had a live track')
    if (await robin.page.getByText('Voice on · just you', { exact: true }).isVisible()) throw new Error('The first caller still saw just you after someone joined')
    await capture('the second caller sees Mic blocked', blocked, { otherPeople: 1, mic: 'blocked' })
    await blocked.press(voice(blocked, /^Mic blocked/))
    await until(async () => await peers(robin) === 0, 'the blocked microphone caller did not leave')
    await blocked.context.close()

    let probes = 0
    const recovered = await arrives('wren', page => page.route('**/api/livekit/config', route => ++probes === 1 ? route.fulfill({ status: 503 }) : route.continue()))
    await settings(recovered)
    await visibleLabel(recovered, 'Voice unavailable')
    if (await voice(recovered, /^Turn camera on/).count()) throw new Error('The failed configuration check showed an inert Video button')
    await capture('a failed configuration check leaves Voice available to retry', recovered, { probes })
    await recovered.press(voice(recovered, /^Voice unavailable/))
    await until(async () => await peers(robin) === 1 && await peers(recovered) === 1, 'the retry did not put both callers in the room')
    await visibleLabel(recovered, 'Voice on')
    if (probes !== 2) throw new Error(`Recovering Voice made ${probes} configuration requests`)
    await capture('the configuration retry joins the second caller', recovered, { probes, otherPeople: 1 })
    return []
  })

  const meetings = async () => (await (await fetch(`${origin}/api/calls`)).json()).meetings
  const read = async id => (await fetch(`${origin}/api/calls/${id}/transcript.md`)).text()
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

  await step('two people call, go through three projects, and one of them reloads', async arrives => {
    const problems = []
    const [robin, wren] = [await arrives('robin'), await arrives('wren')]
    for (const person of [robin, wren]) { await person.open(PROJECTS[0][1]); await person.call() }

    let beforeReload = 0
    for (const [index, [, title]] of PROJECTS.entries()) {
      for (const person of [robin, wren]) if (index) { await person.index(); if (index === 1) await person.say(); await person.open(title) }
      await robin.say(); await wren.say()
      if (index === 1) { await robin.say(4); beforeReload = robin.said.length; await robin.reload(); await robin.say(); await wren.say() }
    }
    if (robin.loads !== 2 || wren.loads !== 1) problems.push(`going around loaded new pages: robin had ${robin.loads - 2} too many and wren ${wren.loads - 1}`)
    const together = await Promise.all([robin, wren].map(person => person.page.evaluate(() => window.__tldaLiveSession.room()?.remoteParticipants.size)))
    if (together.some(others => others !== 1)) problems.push('they weren’t both still in the call at the end')
    await robin.leave(); await wren.leave()
    await until(async () => { const text = await read((await meetings())[0].id); return text.includes('robin left') && text.includes('wren left') }, 'the transcript never said they both left')

    const all = await meetings()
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
      if (places !== [PROJECTS[0][1], 'the index', ...PROJECTS.slice(1).map(([, title]) => title)].join(', ')) problems.push(`it says ${person.name} spoke in ${places}`)
    }
    return problems
  })

  await step('with Voice and Video both off they have left, at once, and the call goes on without them', async arrives => {
    const problems = []
    const [robin, wren, finch] = [await arrives('robin'), await arrives('wren'), await arrives('finch')]
    for (const person of [robin, wren, finch]) { await person.open(PROJECTS[0][1]); await person.call() }
    await finch.contents(/^Turn camera on/); await finch.say(); await sleep(1500)
    const others = person => person.page.evaluate(() => window.__tldaLiveSession.room()?.remoteParticipants.size ?? null)
    await finch.contents('Turn your voice off'); await sleep(1500)
    if (await others(robin) !== 2) problems.push('turning Voice off with the camera on left the call')
    await finch.contents(/^Turn camera off/)
    const left = Date.now(); await until(async () => await others(robin) === 1 && await others(wren) === 1, 'the others still had finch in the call', 5000)
    report.note(`the others saw finch gone ${Date.now() - left} ms after the last one was turned off`)
    await until(async () => !await finch.listening(), 'finch’s browser was still using a microphone or camera', 5000).catch(async error => problems.push(`${error.message}: ${await finch.listening()}`))
    if (await finch.page.locator('audio[data-livekit-track]').count()) problems.push('finch could still hear them')
    await robin.say(); await sleep(1500)
    const { by } = spoken(await read((await meetings())[0].id))
    for (const person of [robin, finch]) if ((by.get(person.name) ?? []).slice(-3).join() !== person.said.join()) problems.push(`the transcript didn’t have what ${person.name} said`)
    await robin.leave(); await wren.leave()
    return problems
  })
  const saidIn = text => (text.toLowerCase().match(/[a-z]+/g) ?? []).filter(word => VOCABULARY.includes(word)).join(' ')

  await step('what you dictate during a call goes in the box, and what you say muted stays out of the call', async arrives => {
    const problems = []
    const [robin, wren] = [await arrives('robin'), await arrives('wren')]
    for (const person of [robin, wren]) { await person.open(PROJECTS[0][1]); await person.call() }
    const dictates = async () => {
      await robin.index()
      const box = robin.page.locator('.fleet-chat-shape textarea').last(), said = robin.said.length
      await robin.press(box); await sleep(300)
      // Phones draw Roomy, whose microphone is another button with another name.
      const mic = ':is(.fleet-composer-mic-toggle, .conv-mic-btn)'
      if (!await robin.page.locator(`${mic}[aria-label^="Stop"]:visible`).count()) await robin.press(robin.page.locator(`${mic}:visible`).first())
      await until(() => robin.dictation.connected(), 'dictation never started', 10_000)
      await sleep(1500); await robin.say(); await sleep(2500)
      // Roomy puts the words in the box when you press its microphone again.
      const done = robin.page.locator('.conv-mic-btn[aria-pressed="true"]:visible')
      if (await done.count()) { await robin.press(done.first()); await sleep(2000) }
      const boxed = saidIn(await box.inputValue()), wanted = robin.said.slice(said).join(' ')
      if (!boxed.endsWith(wanted)) problems.push(`robin dictated “${wanted}” and the box has “${boxed}”`)
      await box.fill(''); await robin.open(PROJECTS[0][1])
    }
    await dictates()
    const heard = robin.said.join(' ')
    // Muting is on their picture, and stays in the call with Voice on.
    await robin.contents(/^Turn camera on/); await robin.own(robin.page.locator('.call-picture-you').getByRole('button', { name: 'Mute' }))
    await dictates()
    const { by } = spoken(await read((await meetings())[0].id)), written = (by.get('robin') ?? []).join(' ')
    // A meeting goes on when somebody is back soon, so the words of the step before can be in it too.
    if (!` ${written}`.endsWith(` ${heard}`)) problems.push(`the call heard “${heard}” and its transcript has “${written}”`)
    await robin.leave(); await wren.leave()
    return problems
  })

  await step('nothing about a call shows but Voice and Video, and the video itself', async arrives => {
    const problems = []
    const [robin, wren] = [await arrives('robin'), await arrives('wren')], { page } = robin
    /** Everything that can be seen outside the contents, Settings and the video: what it is, and what it says. */
    const others = () => page.evaluate(() => [...new Set([...document.querySelectorAll('body *')].filter(item => {
      if (item.closest('.doc-panel, .call-menu, .phone-toc-btn, [data-fleet-chrome-owner], .build-progress-text, .fleet-hud-technical-details, script, style') || item.closest('.tl-shape')?.querySelector('.fleet-video-shape')) return false
      const own = [...item.childNodes].some(node => node.nodeType === 3 && node.data.trim())
      if (!own && !item.matches('button, svg, video, img, [role="status"]')) return false
      const { width, height } = item.getBoundingClientRect(); if (width < 2 || height < 2) return false
      for (let up = item; up; up = up.parentElement) { const style = getComputedStyle(up); if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) < 0.02) return false }
      return true
    }).map(item => `${item.tagName.toLowerCase()} ${item.closest('[id], [class]')?.id || String((item.closest('[class]')?.className?.baseVal ?? item.closest('[class]')?.className) || '')} “${(item.getAttribute('aria-label') || item.textContent).replace(/[\d:]+/g, '#').trim().slice(0, 60)}”`))].sort())
    const quiet = async () => { let last = '', now; for (let i = 0; i < 20; i++) { now = await others(); if (JSON.stringify(now) === last) return now; last = JSON.stringify(now); await sleep(500) } return now }
    const about = /\bcalls?\b|voice room|can hear|livekit/i
    for (const [where, go] of [['the front page', async () => {}], ['a project', () => robin.open('North bed')]]) {
      await go(); await sleep(1500)
      const before = await quiet()
      for (const item of before) if (about.test(item)) problems.push(`with no call, ${where} shows ${item}`)
      const same = async when => { for (const item of await quiet()) if (!before.includes(item)) problems.push(`${when}, ${where} also shows ${item}`) }
      if (where === 'the front page') { await wren.open('North bed'); await wren.call() }
      await same('with somebody else in a call')
      await robin.call(); await same('in a call')
      await robin.contents(/^Turn camera on/); await sleep(2500); await same('with the camera on')
      if (where === 'a project') { await robin.own(page.locator('.call-picture-you').getByRole('button', { name: 'Mute' })); await sleep(300); await same('muted') }
      await robin.leave(); await sleep(1500); await same('after leaving')
    }
    await wren.leave()
    return problems
  })

  await step('your own controls on the video show when you point at it or tap it, and that you are muted always does', async arrives => {
    const problems = [], robin = await arrives('robin'), { page } = robin
    await robin.open('North bed'); await robin.call(); await robin.contents(/^Turn camera on/)
    const pictures = page.locator('.fleet-video-shape:not(.fleet-hud-chrome-context) .call-pictures'), you = pictures.locator('.call-picture-you')
    await pictures.locator('video').waitFor()
    const shown = async () => { await sleep(500); return page.evaluate(() => ['.call-picture-you', '.call-picture-muted'].filter(name => { const item = document.querySelector(name); return item && Number(getComputedStyle(item).opacity) > 0.9 }).join(' ')) }
    const expect = async (when, wanted) => { const got = await shown(); if (got !== wanted) problems.push(`${when}, it shows ${got || 'nothing'}, not ${wanted || 'nothing'}`) }
    const away = async () => { if (touch) await sleep(5200); else await page.mouse.move(700, 850) }
    await away(); await expect('at rest', '')
    if (touch) {
      const box = await you.getByRole('button', { name: 'Mute' }).boundingBox()
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2)
      if (await page.evaluate(() => !!document.querySelector('.call-picture-muted'))) problems.push('a tap where the hidden button is muted you')
      await expect('tapped', '.call-picture-you'); await away(); await expect('five seconds after a tap', '')
    } else { const box = await pictures.boundingBox(); await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await expect('pointed at', '.call-picture-you') }
    await robin.own(you.getByRole('button', { name: 'Mute' })); await expect('just muted', '.call-picture-you')
    await away(); await expect('muted, at rest', '.call-picture-muted')
    await robin.own(you.getByRole('button', { name: 'You' })); await away(); await expect('with its menu open', '.call-picture-you')
    const corners = await page.evaluate(() => ['.fleet-video-shape', '.call-pictures', '.call-menu'].map(name => getComputedStyle(document.querySelector(name)).borderRadius).join())
    if (corners !== '0px,0px,4px') problems.push(`the corners of the panel, its picture and its menu are ${corners}`)
    await page.keyboard.press('Escape'); await robin.leave()
    return problems
  })

  await step('you can choose your camera, hide your own picture, and see yourself as in a mirror', async arrives => {
    const problems = []
    const [robin, wren] = [await arrives('robin'), await arrives('wren')]
    for (const person of [robin, wren]) { await person.open('North bed'); await person.call(); await person.contents(/^Turn camera on/) }
    const video = robin.page.locator('.fleet-video-shape'), you = video.getByRole('button', { name: 'You' })
    /** The pictures on a screen: whose, and whether turned. */
    const pictures = person => person.page.evaluate(() => [...document.querySelectorAll('.fleet-video-shape video')].map(item => `${item.closest('.call-picture').innerText.trim()}${getComputedStyle(item).transform.startsWith('matrix(-1') ? ' mirrored' : ''}`).sort().join(', '))
    const shows = (person, wanted) => until(async () => await pictures(person) === wanted, `${person.name} should see ${wanted}`).catch(async error => { throw new Error(`${error.message}, and sees ${await pictures(person)}`) })
    await shows(robin, 'You mirrored, wren'); await shows(wren, 'You mirrored, robin')
    const sent = () => robin.page.evaluate(() => [...window.__tldaLiveSession.room().localParticipant.videoTrackPublications.values()][0]?.videoTrack?.mediaStreamTrack.label)
    await robin.own(you); await robin.press(robin.page.getByText('Back camera'))
    await until(async () => await sent() === 'Back camera', 'the call never changed cameras')
    await shows(robin, 'You, wren'); await shows(wren, 'You mirrored, robin')
    await robin.own(you); await robin.press(robin.page.getByText('Hide my picture'))
    await shows(robin, 'wren'); await shows(wren, 'You mirrored, robin')
    await robin.reload(); await shows(robin, 'wren')
    await until(async () => await sent() === 'Back camera', 'after a reload the call had another camera')
    await robin.own(video.getByRole('button', { name: 'Show my picture' })); await shows(robin, 'You, wren')
    await wren.leave(); await shows(robin, 'You'); await robin.leave()
    return problems
  })

  await step('the video is a panel: it keeps its place from project to project, and stays closed when you close it', async arrives => {
    const problems = []
    const [robin, wren] = [await arrives('robin'), await arrives('wren')]
    const { page } = robin, panel = page.locator('.fleet-video-shape:not(.fleet-hud-chrome-context)'), phone = screen === 'iphone'
    const seen = person => person.page.evaluate(() => [...document.querySelectorAll('.fleet-video-shape:not(.fleet-hud-chrome-context)')].map(item => [...item.querySelectorAll('.call-picture')].map(one => one.innerText.trim()).sort().join('+') || item.innerText.trim()).join(' and '))
    /** Whose picture is on the screen but black. */
    const black = person => person.page.evaluate(() => [...document.querySelectorAll('.call-picture video')].filter(video => {
      const at = Object.assign(document.createElement('canvas'), { width: 8, height: 8 }).getContext('2d')
      at.drawImage(video, 0, 0, 8, 8)
      return !video.videoWidth || at.getImageData(0, 0, 8, 8).data.every((value, i) => i % 4 === 3 || value < 5)
    }).map(video => video.closest('.call-picture').innerText.trim()).join(' and '))
    const shine = async where => { for (const person of [robin, wren]) await until(async () => !await black(person), '', 12_000).catch(async () => problems.push(`${where}, ${person.name} saw black for ${await black(person)}`)) }
    const sees = (person, wanted) => until(async () => await seen(person) === wanted, `${person.name} should see “${wanted}”`).catch(async error => { throw new Error(`${error.message}, and sees “${await seen(person)}”`) })
    // Its place once it has stopped moving, and whether it moved in front of them.
    const place = async () => {
      // Every panel of a project comes to its place as the page does.
      await panel.waitFor(); await sleep(1000); const places = []
      for (let i = 0; i < 12; i++) { const { x, y, width, height } = await panel.boundingBox(); places.push([x, y, width, height].map(Math.round).join(' ')); await sleep(200) }
      if (new Set(places).size > 1) problems.push(`the video moved by itself: ${[...new Set(places)].join(', then ')}`)
      return places.at(-1)
    }
    // A panel's buttons are there while the mouse moves over it.
    const button = async name => {
      const box = await panel.boundingBox()
      await page.mouse.move(box.x + box.width / 2, box.y + 30); await page.mouse.move(box.x + box.width - 30, box.y + box.height / 2, { steps: 8 }); await sleep(300)
      const at = await page.locator(`.fleet-video-shape .${name}`).last().boundingBox()
      await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2, { steps: 4 }); await sleep(200); await page.mouse.down(); await page.mouse.up()
    }
    // Both in one project: each has their own panel, and nobody else's.
    for (const person of [robin, wren]) { await person.open('North bed'); await person.call(); await person.contents(/^Turn camera on/) }
    await sees(robin, 'You+wren'); await sees(wren, 'You+robin')
    let was = await place()
    await shine('after joining')
    if (!phone) {
      // Moved as any panel is: its layout button, then a drag.
      await button('fleet-layout-btn'); await sleep(400)
      const box = await panel.boundingBox(), from = [box.x + box.width / 2, box.y + 60]
      await page.mouse.move(...from); await page.mouse.down(); for (let i = 1; i <= 8; i++) await page.mouse.move(from[0] + i * 40, from[1] + i * 25); await page.mouse.up()
      await page.keyboard.press('Escape'); await sleep(500)
      const now = await place()
      if (now === was) problems.push('it could not be moved'); was = now
    }
    for (const [title, how] of [['South bed', 'the next project'], ['East bed', 'the one after'], ['North bed', 'the first one again']]) {
      await robin.index(); await robin.open(title); await sees(robin, 'You+wren')
      await shine(`in ${how}`)
      const now = await place(); if (now !== was) problems.push(`the video was at ${was}, and in ${how} it was at ${now}`)
    }
    await robin.reload(); await sees(robin, 'You+wren')
    const now = await place(); if (now !== was) problems.push(`the video was at ${was}, and after a reload at ${now}`)
    if (!phone) {
      await button('fleet-close-btn'); await sees(robin, '')
      await robin.index(); await robin.open('South bed'); await sleep(3000)
      if (await seen(robin)) problems.push('a video that was closed came back in the next project')
      await page.locator('.fleet-shapes-btn').click()
      const item = await page.getByRole('dialog', { name: 'Shapes' }).getByRole('button', { name: 'Video' }).boundingBox()
      await page.mouse.move(item.x + 20, item.y + 8); await page.mouse.down(); await page.mouse.move(item.x + 200, item.y + 60, { steps: 5 }); await page.mouse.move(700, 400, { steps: 5 }); await page.mouse.up()
      await sees(robin, 'You+wren')
      await sleep(1500); const put = await panel.boundingBox()
      if (Math.hypot(put.x + put.width / 2 - 700, put.y + put.height / 2 - 400) > 40) problems.push(`Video was dropped at 700 400, and is centred at ${Math.round(put.x + put.width / 2)} ${Math.round(put.y + put.height / 2)}`)
      await button('fleet-close-btn'); await sees(robin, '')
      await robin.contents(/^Turn camera off/); await robin.contents(/^Turn camera on/); await sees(robin, 'You+wren'); await shine('after closing the video and getting it back')
    }
    if (await seen(wren) !== 'You+robin') problems.push(`wren sees “${await seen(wren)}”`)
    await robin.leave(); await sees(wren, 'You'); await wren.leave()
    return problems
  })
  await step('a second tap stops failed dictation during a call while the call stays connected', async arrives => {
    const [robin, wren] = [await arrives('robin'), await arrives('wren')]
    for (const person of [robin, wren]) { await person.open(PROJECTS[0][1]); await person.call() }
    await robin.index()
    const chat = robin.page.locator('.fleet-chat-shape:visible').first()
    await checkFailedMicStop({
      page: robin.page, field: chat.locator('textarea').last(),
      mic: chat.locator(':is(.fleet-composer-mic-toggle, .conv-mic-btn):visible').first(),
      press: robin.press, speech: robin.dictation, hold: true,
    })
    const participants = await robin.page.evaluate(() => window.__tldaLiveSession.room()?.remoteParticipants.size)
    await robin.talking()
    await robin.leave()
    await wren.leave()
    return participants === 1 ? [] : ['stopping dictation disconnected the call']
  })
  await joiningFeedback()
  report.page([{ pageErrors, notes: [] }])
}
