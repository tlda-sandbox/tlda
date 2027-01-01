// The check a homework passes before a class gets it must be able to fail: each
// ZIP here is broken the way one was, or could be, and the check says how.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'
import { differences, packagingProblems, placesOnlyHere, tryHomework } from '../cli/lib/classroom-try.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
let quarto = true
try { execFileSync('quarto', ['--version'], { stdio: 'pipe' }); execFileSync('Rscript', ['-e', 'library(knitr); library(rmarkdown); library(rstudioapi)'], { stdio: 'pipe' }) } catch { quarto = false }

test('names that unpack wrongly are named', () => {
  assert.deepEqual(packagingProblems(['hw/hw.qmd', 'hw/data/x.csv']), [])
  for (const [names, reason] of [[['hw/hw.qmd', 'loose.csv'], /not all inside one folder/], [['hw/a:b.csv'], /Windows cannot/], [['hw\\data\\x.csv'], /backslash/], [['hw/X.csv', 'hw/x.csv'], /same file/],
    [['hw/../x'], /outside/], [['hw/.DS_Store'], /leftover/], [[`hw/${'x'.repeat(200)}`], /so long/]]) assert.ok(packagingProblems(names).some(line => reason.test(line)), String(reason))
  assert.deepEqual(placesOnlyHere('read.csv("/Users/fern/x.csv"); source("~/helpers.R"); a ~ b; https://a.example/home/x; "data/x.csv"'), ['/Users/fern/x.csv', '~/helpers.R'])
})

test('a download button that gives another homework is named, and what it gives', () => {
  const pack = (folder, files) => zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [`${folder}/${name}`, strToU8(text)])))
  const whole = { 'hw.qmd': 'One.\n*(your answer here)*\n', 'data/x.csv': 'n\n1\n' }
  const zip = pack('hw', whole), qmd = text => ({ button: 'Download .qmd', name: 'hw.qmd', bytes: Buffer.from(text) })
  // Another folder name, or a ZIP packed differently, is the same homework.
  assert.deepEqual(differences(zip, [qmd(whole['hw.qmd']), { button: 'Download .zip', name: 'hw.zip', bytes: pack('homework-1', whole) }]), [])
  assert.deepEqual(differences(zip, [qmd('One.\n\n'), { button: 'Download .zip', name: 'hw.zip', bytes: pack('hw', { 'hw.qmd': whole['hw.qmd'], 'extra.R': 'x' }) }]), [
    '“Download .qmd” gives another hw.qmd: line 2 is "", not "*(your answer here)*"',
    '“Download .zip” leaves out data/x.csv',
    '“Download .zip” gives extra.R, which the schedule’s ZIP does not have'])
})

test('a good homework is ready, and each broken one is not, with the reason', { skip: quarto ? false : 'Quarto and R are not here to build with' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'try-test-'))
  const backend = createClassroomBackend({ database: path.join(dir, 'c.db'), filesRoot: dir, roomsRoot: dir, clientLogFile: path.join(dir, 'log') })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); fs.rmSync(dir, { recursive: true, force: true }) })
  const { store } = backend, server = `http://127.0.0.1:${backend.server.address().port}`
  store.upsertCourse({ id: 'garden', title: 'Gardening', preferredName: 'Fern' })
  store.registerInstructor({ courseId: 'garden', displayName: 'Fern', universityLogin: 'fern', token: 'fern' })
  store.upsertAssignment({ id: 'beds', courseId: 'garden', title: 'Beds', dueAt: '2999-01-21T23:59:00-05:00' })
  const document = `---\ntitle: Beds\nformat: html\ntlda-classroom-server: "${server}"\ntlda-classroom-assignment: "beds"\n---\n\n{{< include shared/setup.qmd >}}\n\n\`\`\`{r}\nhere <- if (dir.exists("shared")) "." else dirname(rstudioapi::documentPath())\nx <- read.csv(file.path(here, "data/x.csv"))\nmean(x$n)\n\`\`\`\n\n![](plan.svg)\n\n::: {#ans-beds .callout-answer}\n\n*(your answer here)*\n\n:::\n`
  const good = { 'hw/beds.qmd': document, 'hw/shared/setup.qmd': 'Shared.\n', 'hw/data/x.csv': 'n\n1\n2\n', 'hw/plan.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>' }
  const without = name => Object.fromEntries(Object.entries(good).filter(([key]) => key !== name))
  const attempt = async (what, files) => {
    const zip = path.join(dir, `${what.replace(/\W/g, '')}.zip`), said = []
    fs.writeFileSync(zip, zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)]))))
    const { failures } = await tryHomework({ zip, instructorToken: 'fern', log: line => said.push(line) })
    return { what, failures, said: said.join('\n') }
  }
  const change = (from, to) => ({ ...good, 'hw/beds.qmd': document.replace(from, to) })
  const results = await Promise.all([
    attempt('good', good),
    attempt('data left out', without('hw/data/x.csv')),
    attempt('shared file left out', without('hw/shared/setup.qmd')),
    attempt('picture left out', without('hw/plan.svg')),
    attempt('a path on our own machine', change('file.path(here, "data/x.csv")', '"/Users/fern/x.csv"')),
    attempt('looks where R is, not beside the homework', change('file.path(here, "data/x.csv")', '"data/x.csv"')),
    attempt('set up by a chunk in an included file', { ...change('mean(x$n)', 'average(x$n)'), 'hw/shared/setup.qmd': '```{r}\naverage <- mean\n```\n' }),
    attempt('an included chapter reads data left out', { ...good, 'hw/shared/setup.qmd': '```{r}\ny <- read.csv("data/y.csv")\n```\n' }),
    attempt('no header', change(/tlda-classroom-.*\n/g, '')),
    attempt('a name nobody set up', change('"beds"', '"bed"')),
    attempt('no box to answer in', change(/::: \{#ans-beds[\s\S]*:::\n/, '')),
  ])
  const said = Object.fromEntries(results.map(result => [result.what, result]))
  assert.equal(said.good.failures, 0, said.good.said)
  for (const [what, reason] of [['data left out', /FAILED  Every chunk runs[\s\S]*x\.csv/], ['shared file left out', /FAILED  Every chunk runs/], ['picture left out', /FAILED  The page has every picture[\s\S]*plan\.svg/],
    ['a path on our own machine', /FAILED  Nothing in it points[\s\S]*\/Users\/fern/], ['no header', /FAILED  Exactly one document names/], ['a name nobody set up', /FAILED  The class garden has a place for bed/], ['no box to answer in', /FAILED  It has a box/]]) {
    assert.ok(said[what].failures > 0, what)
    assert.match(said[what].said, reason, what)
  }
  // Preview is happy with these two; only a chunk's own Run button is not.
  const [elsewhere, included] = [results.find(result => result.what.startsWith('looks where')), results.find(result => result.what.startsWith('set up by'))]
  assert.equal(elsewhere.failures, 1, elsewhere.said)
  assert.match(elsewhere.said, /FAILED  Every chunk runs with its own Run button, with only its file open[\s\S]*cannot open/)
  assert.equal(included.failures, 2, included.said)
  assert.match(included.said, /could not find function "average"/)
  assert.match(said['an included chapter reads data left out'].said, /FAILED  Every chunk runs, untouched/)
  assert.equal(store.listStudents('garden').length, 0, 'the made-up students are not in the class')
})
