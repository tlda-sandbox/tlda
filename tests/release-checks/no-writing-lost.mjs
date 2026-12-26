// No writing gets lost when a person writes in the browser while an agent
// edits the same paper in a linked checkout.
//
// The agent's side is a real Git checkout, linked with `tlda project link` and
// watched by a real daemon; the agent only saves the file. The person's side is
// the page's source editor and a keyboard. Every sentence carries its own word,
// so each can be followed to the paper's source and to its built pages.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { saveSettings } from './app-copy.mjs'
import { registerReader } from './people.mjs'
import { Writer } from './writer.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const PROJECT = 'garden-paper'
const FILE = 'main.tex'
const OTHER_FILE = 'shed.tex'
const COLLEAGUE = { id: 'fleet:colleague', name: 'colleague' }

export const id = 'writing'
export const title = 'No writing gets lost when a person and an agent edit the same paper'
export const screens = ['laptop', 'ipad']
export const SETTINGS = { standard: { label: 'standard settings' } }

const WORDS = [
  'the soaker hose now runs along both beds before noon',
  'every label was checked against the seed list twice',
  'the cold frame stays open once the frost has passed',
  'we weighed the harvest and wrote each number down',
  'the third row came up nine days after planting',
  'compost was turned again before the weekend rain',
]
let count = 0
/** A new sentence nobody has written before. */
const sentence = who => {
  const mark = `${who}${String(++count).padStart(4, '0')}`
  return { mark, text: `${mark} ${WORDS[count % WORDS.length]} end${mark}.` }
}

const paper = () => ['\\documentclass{amsart}', '\\title{A garden year}', '\\begin{document}', '\\maketitle',
  ...Array.from({ length: 16 }, (_, i) => `\n\\section{Bed ${i + 1}}\npara${String(i + 1).padStart(2, '0')} This bed was dug over in March and planted in the second week of May.`),
  '', '\\input{shed}', '', '\\end{document}', ''].join('\n')
const otherPart = '\\section{The shed}\nshedpara The shed was cleared out in April and the shelves were put back.\n'

export async function prepare({ copy, dir }) {
  const where = { origin: copy.origin, appDir: copy.appDir }
  await registerReader(where)
  // A colleague who sends their text only when they ask to.
  await registerReader(where, COLLEAGUE)
  await saveSettings(copy.origin, COLLEAGUE.id, { 'source-save-trigger': 'manual' })
  const checkout = join(dir, 'paper')
  mkdirSync(checkout)
  writeFileSync(join(checkout, FILE), paper())
  writeFileSync(join(checkout, OTHER_FILE), otherPart)
  const git = (...args) => execFileSync('git', args, { cwd: checkout, env: copy.env, encoding: 'utf8' })
  git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'First draft')
  await copy.cli(['project', 'link', PROJECT, FILE], checkout)
  const desk = new Desk(copy, checkout, git)
  await desk.waitForPages(text => text.includes('para16') && text.includes('shedpara'), 120_000)
  return { project: PROJECT, desk, close() {} }
}

const plain = text => text.normalize('NFKC').replace(/[^A-Za-z0-9]/g, '')
/** Whether `text` holds the sentence, which a page break may cut in two. */
const holds = (text, { text: words }) => {
  const [whole, wanted] = [plain(text), plain(words)]
  if (whole.includes(wanted)) return true
  for (let i = 8; i < wanted.length - 8; i++) if (whole.includes(wanted.slice(0, i)) && whole.includes(wanted.slice(i))) return true
  return false
}
const times = (text, { mark }) => text.split(`end${mark}`).length - 1

/** The agent's checkout, and the paper as the server has it. */
class Desk {
  constructor(copy, checkout, git) { Object.assign(this, { copy, checkout, git }) }
  read() { return readFileSync(join(this.checkout, FILE), 'utf8') }
  /** Adds words to the end of one paragraph and saves, as an agent's edit does. */
  edit(paragraph, words) {
    const text = this.read()
    const lines = text.split('\n')
    const at = lines.findIndex(line => line.startsWith(paragraph))
    if (at < 0) throw new Error(`The agent's checkout has no ${paragraph}`)
    lines[at] += ` ${words}`
    writeFileSync(join(this.checkout, FILE), lines.join('\n'))
  }
  async source(file = FILE) {
    const response = await fetch(`${this.copy.origin}/api/projects/${PROJECT}/source/${file}`)
    if (!response.ok) throw new Error(`Reading the paper's source answered HTTP ${response.status}`)
    return response.text()
  }
  async head() { return (await (await fetch(`${this.copy.origin}/api/projects/${PROJECT}/source-head`)).json()).revision }
  /** Writes the whole file through the server, as some agents' tools do. */
  async replaceFile(paragraph, words, base, revision) {
    const content = base.split('\n').map(line => line.startsWith(paragraph) ? `${line} ${words}` : line).join('\n')
    const response = await fetch(`${this.copy.origin}/api/projects/${PROJECT}/source-room/files`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ files: [{ path: FILE, content }], sourceManifest: [FILE], editedBy: 'gardener', expectedRevision: revision }),
    })
    if (!response.ok) throw new Error(`the server refused the whole-file write: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`)
  }
  /** The words on the built pages, as served to a reader. */
  async pages() {
    const project = await (await fetch(`${this.copy.origin}/api/projects/${PROJECT}`)).json()
    let text = ''
    for (let page = 1; page <= (project.pages || 1); page++) {
      const response = await fetch(`${this.copy.origin}/docs/${PROJECT}/main-page-${page}.svg`)
      if (!response.ok) return { status: `page ${page} answered HTTP ${response.status}`, text: '' }
      text += (await response.text()).replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]*>/g, '')
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    }
    return { status: project.buildStatus, text }
  }
  async waitForPages(good, ms) {
    const deadline = Date.now() + ms
    let last
    while (Date.now() < deadline) {
      last = await this.pages()
      if (last.status === 'success' && good(plain(last.text))) return last
      await sleep(500)
    }
    throw new Error(`The paper's pages never showed what was expected; build status ${last?.status}, pages begin “${last?.text.replace(/\s+/g, ' ').slice(0, 200)}”`)
  }
}

export async function run({ browser, browserOrigin, network, project, screen, desk, report, only = '' }) {
  const writer = await Writer.open({ browser, origin: browserOrigin, project, screen })
  const everything = []

  // Waits for every sentence to reach the source and the built pages, then says
  // which did not. Sentences from earlier steps must still be there too.
  const allKept = async (written, seconds = 90) => {
    everything.push(...written)
    const deadline = Date.now() + seconds * 1000
    let source, pages
    do {
      source = await desk.source()
      pages = await desk.pages()
      if (pages.status === 'success' && everything.every(item => times(source, item) === 1 && holds(pages.text, item))) break
      await sleep(700)
    } while (Date.now() < deadline)
    const problems = []
    for (const item of everything) {
      const copies = times(source, item)
      const whose = item.mark.startsWith('person') ? 'the person' : 'the agent'
      if (!copies) problems.push(`what ${whose} wrote (${item.mark}) is not in the paper's source`)
      else if (copies > 1) problems.push(`what ${whose} wrote (${item.mark}) is in the source ${copies} times`)
      else if (!holds(source, item)) problems.push(`what ${whose} wrote (${item.mark}) is in the source with words missing`)
      if (copies && !holds(pages.text, item)) problems.push(`what ${whose} wrote (${item.mark}) is not on the built pages (build status ${pages.status})`)
    }
    // What this step lost is reported here once, not again by every later step.
    for (let i = everything.length; i--;) if (times(source, everything[i]) !== 1 || !holds(pages.text, everything[i])) everything.splice(i, 1)
    return problems
  }
  const step = async (name, body, { knownFault = false } = {}) => {
    if (!name.includes(only)) return
    const outcome = { name, knownFault, places: [] }
    try {
      const problems = await body()
      outcome.places.push({ where: 'in the end', problems, ok: !problems.length })
    } catch (error) { outcome.error = error.message.replace(/\s+/g, ' ').slice(0, 500) }
    outcome.ok = !outcome.error && outcome.places.every(place => place.ok)
    if (!outcome.ok) {
      // Lost for good and stuck in the editor are different faults: say which.
      const told = await writer.told().catch(() => null)
      const editor = await writer.text().catch(() => null) || ''
      const stuck = outcome.places.flatMap(place => place.problems).filter(problem => /not in the paper/.test(problem) && editor.includes(/\((\w+)\)/.exec(problem)?.[1]))
      if (stuck.length) outcome.places[0].problems.push(`${stuck.length} of those are still in the person's editor, which says “${told?.slice(-260)}”`)
      const seen = { told, editor: await writer.text().catch(() => null), source: await desk.source().catch(() => null), checkout: desk.read(), log: desk.git('log', '--all', '--oneline', '-12') }
      await report.evidence(name, { page: writer.page }, seen)
    }
    report.step(outcome)
  }

  await step('both write at once, in different places', async () => {
    const written = []
    for (const [mine, theirs] of [[2, 9], [4, 12], [3, 14]]) {
      const [person, agent] = [sentence('person'), sentence('agent')]
      written.push(person, agent)
      await writer.goToLine(`para${String(mine).padStart(2, '0')}`)
      const typing = writer.type(` ${person.text}`)
      await sleep(300)
      desk.edit(`para${String(theirs).padStart(2, '0')}`, agent.text)
      await typing
    }
    return allKept(written)
  })

  await step('the agent saves again and again while the person types', async () => {
    const written = []
    await writer.goToLine('para06')
    for (let i = 0; i < 5; i++) {
      const [person, agent] = [sentence('person'), sentence('agent')]
      written.push(person, agent)
      const typing = writer.type(` ${person.text}`)
      desk.edit(`para${String(10 + i).padStart(2, '0')}`, agent.text)
      await typing
      // Long enough for some of these to be saved and built, and some not.
      await sleep(i % 2 ? 4500 : 700)
    }
    return allKept(written)
  })

  await step('the person writes with no connection, and it comes back', async () => {
    const [before, during, agent, after] = [sentence('person'), sentence('person'), sentence('agent'), sentence('person')]
    await writer.goToLine('para05')
    await writer.type(` ${before.text}`)
    network.cut()
    try {
      await writer.type(` ${during.text}`)
      if (!await writer.waitToBeTold(/not connected|reconnect|connection/i, 40_000)) throw new Error('the editor never said it had lost its connection')
      desk.edit('para11', agent.text)
      await sleep(8000)
      if (times(await desk.source(), during)) throw new Error('words written with no connection reached the server, so the connection was not really cut')
    } finally { network.restore() }
    const problems = await writer.waitToBeTold(/^(?!.*(not connected|reconnect))/i, 60_000) === null ? ['the editor never reconnected'] : []
    await writer.goToLine('para07')
    await writer.type(` ${after.text}`)
    return [...problems, ...await allKept([before, during, agent, after], 120)]
  })

  await step('the person closes the page straight after typing', async () => {
    const written = sentence('person')
    await writer.goToLine('para08')
    await writer.type(` ${written.text}`)
    await sleep(300)
    await writer.page.goto('about:blank')
    await sleep(6000)
    await writer.load()
    const problems = holds(await writer.text() || '', written) ? [] : ['the words were not in the editor when the page was opened again']
    // The editor sends its text for a build when someone writes in it.
    const next = sentence('person')
    await writer.goToLine('para08')
    await writer.type(` ${next.text}`)
    return [...problems, ...await allKept([written, next])]
  })

  await step('someone replaces the whole file on the server while the person types', async () => {
    const [person, other] = [sentence('person'), sentence('agent')]
    const base = await desk.source()
    const revision = await desk.head()
    await writer.goToLine('para13')
    const typing = writer.type(` ${person.text}`)
    await sleep(400)
    const written = desk.replaceFile('para15', other.text, base, revision)
    await Promise.all([typing, written])
    return allKept([person, other])
  })

  await step('an open editor shows the agent’s changes while a colleague has unsent text in another file', async () => {
    const [unsent, first, second] = [sentence('person'), sentence('agent'), sentence('agent')]
    const colleague = await Writer.open({ browser, origin: browserOrigin, project, screen, file: OTHER_FILE, name: COLLEAGUE.name })
    try {
      await colleague.goToLine('shedpara')
      await colleague.type(` ${unsent.text}`)
      await sleep(1500)
      if (times(await desk.source(OTHER_FILE), unsent)) throw new Error('the colleague’s text was sent before they asked, so nothing was unsent')
      await desk.replaceFile('para12', first.text, await desk.source(), await desk.head())
      const problems = await allKept([first])
      desk.edit('para14', second.text)
      problems.push(...await allKept([second]))
      const deadline = Date.now() + 30_000
      let shown
      do { shown = await writer.text() || ''; if (times(shown, first) && times(shown, second)) break; await sleep(500) } while (Date.now() < deadline)
      const told = await writer.told()
      for (const item of [first, second]) if (!times(shown, item)) problems.push(`the open editor never showed the agent's change (${item.mark}); it said “${told.slice(0, 200)}”`)
      if (/held|conflict|same lines|not published/i.test(told)) problems.push(`the open editor reported a problem though nobody had typed in it: “${told.slice(0, 200)}”`)
      // The colleague's words are theirs to send, and have to arrive when they do.
      await colleague.send()
      const sent = Date.now() + 60_000
      while (Date.now() < sent && !(times(await desk.source(OTHER_FILE), unsent) && holds((await desk.pages()).text, unsent))) await sleep(700)
      if (!times(await desk.source(OTHER_FILE), unsent)) problems.push('what the colleague had not sent never reached the source, even after they sent it')
      else if (!holds((await desk.pages()).text, unsent)) problems.push('what the colleague sent is not on the built pages')
      return problems
    } finally { await colleague.close() }
  })

  // Last, because it can leave the file waiting for the person's choice.
  await step('both change the same sentence', async () => {
    const [person, agent] = [sentence('person'), sentence('agent')]
    await writer.goToLine('para01')
    const typing = writer.type(` ${person.text}`)
    await sleep(500)
    desk.edit('para01', agent.text)
    await typing
    const problems = []
    const deadline = Date.now() + 60_000
    let source, held, told
    do {
      source = await desk.source()
      held = await writer.text() || ''
      told = await writer.told()
      if (times(source, person) && times(source, agent)) break
      if (/held|conflict|same lines/i.test(told) && (times(source, agent) || times(source, person))) break
      await sleep(500)
    } while (Date.now() < deadline)
    const merged = times(source, person) && times(source, agent)
    if (!merged) {
      // They really conflict: both versions have to be somewhere the person
      // can get at them, and the person has to have been told.
      if (!/held|conflict|same lines/i.test(told)) problems.push(`the person was never told about the conflict; the editor said “${told}”`)
      if (!times(source, person) && !times(held, person)) problems.push('the person’s version is neither in the source nor in their editor')
      if (!times(source, agent) && !times(desk.read(), agent)) problems.push('the agent’s version is neither in the source nor in its checkout')
      await writer.load()
      held = await writer.text() || ''
      if (!times(await desk.source(), person) && !times(held, person)) problems.push('the person’s version was gone from the editor after opening the page again')
      if (!problems.length) {
        await writer.page.getByRole('button', { name: /^keep your edit$/ }).click()
        const kept = await allKept([person])
        problems.push(...kept.map(problem => `after choosing “keep your edit”, ${problem}`))
        if (!times(desk.read(), agent) && !desk.git('log', '--all', '-p', '--', FILE).includes(agent.mark)) problems.push('after choosing “keep your edit”, the agent’s version is in neither its checkout nor its history')
      }
      if (!problems.length) report.note('Same sentence: the app held it as a conflict, told the person, and kept both versions.')
    } else report.note('Same sentence: the app merged both versions.')
    return problems
  })

  report.page([writer])
  await writer.close()
}
