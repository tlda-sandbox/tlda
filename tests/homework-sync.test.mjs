// The editor plugin's Sync, against the server students use.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const { syncDraft } = createRequire(import.meta.url)('../extensions/tlda-classroom-positron/src/sync-draft.js')
const { sameWork } = createRequire(import.meta.url)('../extensions/tlda-classroom-positron/src/merge-answers.cjs')
const run = promisify(execFile)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
let dir, backend, server, students = 0

const homework = `---
title: Homework
---

::: {#exr-one .callout-exercise}
Explain.
:::

::: {#ans-exr-one .callout-answer}
*(your answer here)*
:::

::: {#exr-two .callout-exercise}
Compute.
:::

::: {#ans-exr-two .callout-answer}
\`\`\`{r}
x <- NA
\`\`\`
:::
`
const once = (text, part) => assert.equal(text.split(part).length, 2, `${part} is there ${text.split(part).length - 1} times:\n${text}`)

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'homework-sync-'))
  const book = join(dir, 'pub/static/book/homework')
  mkdirSync(join(book, 'handouts'), { recursive: true })
  for (const name of ['files', 'rooms', 'home']) mkdirSync(join(dir, name))
  writeFileSync(join(dir, 'pub/manifest.json'), '{}')
  writeFileSync(join(book, 'hw.html'), '<!doctype html><html><body></body></html>')
  writeFileSync(join(book, 'handouts/hw-handout.zip'), zipSync({ 'hw/hw.qmd': strToU8(homework), 'hw/data/beds.csv': strToU8('size\n4\n') }))
  backend = createClassroomBackend({ database: join(dir, 'classroom.db'), filesRoot: join(dir, 'files'), roomsRoot: join(dir, 'rooms'),
    clientLogFile: join(dir, 'client.log'), publicationManifestPath: join(dir, 'pub/manifest.json') })
  backend.store.upsertCourse({ id: 'gardening', title: 'Gardening', preferredName: 'Instructor' })
  backend.store.upsertAssignment({ id: 'hw', courseId: 'gardening', title: 'Homework', dueAt: '2027-01-21', bookPageFile: 'homework/hw.html' })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  server = `http://127.0.0.1:${backend.server.address().port}`
  // Nobody has set up Git on this computer.
  Object.assign(process.env, { HOME: join(dir, 'home'), XDG_CONFIG_HOME: join(dir, 'home'), GIT_CONFIG_NOSYSTEM: '1' })
})
after(async () => { await backend?.close(); if (dir) rmSync(dir, { recursive: true, force: true }) })

function student() {
  const token = String(++students).padStart(64, '0')
  backend.store.upsertStudent({ id: `gardening:s${students}`, courseId: 'gardening', displayName: `s${students}`, enrollmentToken: token })
  const draft = `${server}/api/classroom/assignments/hw/draft`
  const headers = { 'x-tlda-student-token': token }
  const read = async () => (await fetch(`${draft}/source`, { headers })).json()
  const website = {
    read: async () => (await read()).document,
    async write(from, to) {
      const { document, revision } = await read()
      assert.ok(document.includes(from), `the website has no ${from}`)
      const saved = await fetch(`${draft}/source`, { method: 'PUT', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ document: document.replace(from, to), revision, changeId: crypto.randomUUID() }) })
      assert.equal(saved.status, 200)
    },
    zip: async () => unzipSync(new Uint8Array(await (await fetch(`${draft}/homework.zip`, { headers })).arrayBuffer())),
    picture: name => fetch(`${server}/classroom/assignments/hw/draft/page/homework/${name}`, { headers }),
  }
  const download = () => {
    const folder = mkdtempSync(join(dir, 'folder-'))
    for (const [name, bytes] of Object.entries({ 'hw.qmd': homework, 'data/beds.csv': 'size\n4\n', '.DS_Store': 'x' })) {
      mkdirSync(dirname(join(folder, name)), { recursive: true })
      writeFileSync(join(folder, name), bytes)
    }
    const file = join(folder, 'hw.qmd')
    return {
      folder, file,
      read: () => readFileSync(file, 'utf8'),
      write: (from, to) => { const text = readFileSync(file, 'utf8'); assert.ok(text.includes(from), `the folder has no ${from}`); writeFileSync(file, text.replace(from, to)) },
      sync: (at = server, as = token) => syncDraft({ file, metadata: { server: at, assignmentId: 'hw' }, classroomToken: as }),
    }
  }
  return { website, download }
}

test('a downloaded folder with answers in it joins what is already on the website', async () => {
  const { website, download } = student()
  const editor = download()
  await website.write('#ans-exr-one .callout-answer}\n', '#ans-exr-one .callout-answer}\nwritten on the website\n')
  editor.write('x <- NA', 'x <- 18')
  assert.deepEqual(await editor.sync(), { keptBoth: [], changedHere: true })
  for (const text of [editor.read(), await website.read()]) { once(text, 'written on the website'); once(text, 'x <- 18') }
  assert.ok(existsSync(join(editor.folder, '.DS_Store')), 'files of the student’s own stay')
  assert.deepEqual(await editor.sync(), { keptBoth: [], changedHere: false })
})

test('back and forth, on two computers, nothing is lost or doubled', async () => {
  const { website, download } = student()
  const [home, library] = [download(), download()]
  home.write('*(your answer here)*', 'from home')
  await home.sync()
  await library.sync()
  once(library.read(), 'from home')
  library.write('x <- NA', 'x <- 7')
  await library.sync()
  await website.write('from home', 'from home, then the website')
  await home.sync()
  for (const text of [home.read(), await website.read()]) { once(text, 'from home, then the website'); once(text, 'x <- 7') }
})

test('the same answer with math and code, changed in both places, keeps both and no Git marks', async () => {
  const { website, download } = student()
  const editor = download()
  await editor.sync()
  await website.write('x <- NA', 'x <- mean(c(1, 2))')
  editor.write('x <- NA\n```', 'x <- median(c(3, 4))\n```\n\n$$\n\\hat\\mu = \\frac{1}{n}\n$$')
  assert.deepEqual((await editor.sync()).keptBoth, ['ans-exr-two'])
  assert.ok(sameWork(editor.read(), await website.read()))
  for (const part of ['x <- mean(c(1, 2))', 'x <- median(c(3, 4))', '\\hat\\mu = \\frac{1}{n}']) once(editor.read(), part)
  assert.doesNotMatch(editor.read(), /^(<{7}|={7}|>{7})/m)
  assert.deepEqual(await editor.sync(), { keptBoth: [], changedHere: false })
})

test('a new cell and a photo from the editor work on the website, and in the ZIP anybody can download', async () => {
  const { website, download } = student()
  const editor = download()
  writeFileSync(join(editor.folder, 'my photo.png'), PNG)
  editor.write('*(your answer here)*', '![](my%20photo.png)\n\n```{r}\n1 + 1\n```')
  await editor.sync()
  assert.match(await website.read(), /```\{r\}\n#\| label: cell-\S+\n1 \+ 1/)
  const picture = await website.picture('my%20photo.png')
  assert.deepEqual([picture.status, Buffer.from(await picture.arrayBuffer()).equals(PNG)], [200, true])
  const files = await website.zip()
  assert.deepEqual(Object.keys(files).filter(name => !name.endsWith('/')).sort(), ['hw/data/beds.csv', 'hw/hw.qmd', 'hw/my photo.png'])
  assert.match(strFromU8(files['hw/hw.qmd']), /1 \+ 1/)
})

test('what cannot be synced is said plainly, and the folder is left as it was', async () => {
  const { download } = student()
  const editor = download()
  editor.write('*(your answer here)*', 'mine')
  const written = editor.read()
  const cases = [
    ['offline', () => editor.sync('http://127.0.0.1:9'), /could not be reached.*safe in this folder/],
    ['signed-out', () => editor.sync(server, 'f'.repeat(64)), /did not accept this sign-in/],
  ]
  for (const [code, attempt, said] of cases) await assert.rejects(attempt, error => { assert.equal(error.code, code, error.message); assert.match(error.message, said); assert.doesNotMatch(error.message, /f{64}/); return true })
  assert.equal(editor.read(), written)
  assert.ok(!existsSync(join(editor.folder, '.git')), 'a first Sync that failed leaves no repository behind')
  await editor.sync()

  const own = download()
  await run('git', ['init', '-q', own.folder])
  await assert.rejects(own.sync(), /already a Git repository for something else/)
})
