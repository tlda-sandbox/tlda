// What a browser may keep of a homework on the class server: the files that are
// the same for everybody, and nothing of a student's.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { createClassroomBackend } from '../server/classroom-app.mjs'

process.env.TLDA_TOKEN_RW ||= 'made-up-operator'
const qmd = '---\ntitle: Beds\n---\n\n::: {#exr-one .callout-exercise}\nCount.\n:::\n\n::: {#ans-exr-one .callout-answer}\n\n:::\n'
const sum = text => createHash('sha256').update(text).digest('hex')
const box = (kind, id) => `<div id="${id}" class="callout callout-${kind}"><div class="callout-header"></div><div class="callout-body"></div></div>`

test('a browser keeps what is the same for everybody, and nothing of a student’s', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'may-keep-')), book = join(dir, 'pub/static/book'), live = join(book, 'site_libs/live')
  for (const folder of [join(book, 'homework/handouts'), live, join(dir, 'files'), join(dir, 'rooms')]) mkdirSync(folder, { recursive: true })
  writeFileSync(join(dir, 'pub/manifest.json'), JSON.stringify({ documents: { book: { classSiteUrl: 'https://class.example/pic/static' } } }))
  writeFileSync(join(book, 'homework/hw.html'), `<!doctype html><html><body>${box('exercise', 'exr-one')}${box('answer', 'ans-exr-one')}<script src="../site_libs/live/live-runtime.js" type="module"></script></body></html>`)
  writeFileSync(join(book, 'homework/handouts/hw-handout.zip'), zipSync({ 'hw/hw.qmd': strToU8(qmd), 'hw/data/beds.csv': strToU8('beds\n6\n') }))
  for (const [name, text] of [['live-runtime.js', ''], ['class.data.gz', 'packages'], ['class.js.metadata', '{}']]) writeFileSync(join(live, name), text)

  writeFileSync(join(book, 'homework/hw-solutions.html'), 'six')

  const backend = createClassroomBackend({ database: join(dir, 'c.db'), filesRoot: join(dir, 'files'), roomsRoot: join(dir, 'rooms'), clientLogFile: join(dir, 'log'), publicationManifestPath: join(dir, 'pub/manifest.json') })
  await new Promise(resolve => backend.server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await backend.close(); rmSync(dir, { recursive: true, force: true }) })
  const { store } = backend, token = 'a'.repeat(64)
  store.upsertCourse({ id: 'garden', title: 'Gardening', preferredName: 'Fern' })
  store.upsertAssignment({ id: 'hw', courseId: 'garden', title: 'Beds', dueAt: '2999-01-01T00:00:00Z', bookPageFile: 'homework/hw.html' })
  store.upsertStudent({ id: 'garden:ada', courseId: 'garden', displayName: 'Ada', enrollmentToken: token })
  const get = path => fetch(`http://127.0.0.1:${backend.server.address().port}${path}`, { headers: { 'x-tlda-student-token': token } })
  const page = '/classroom/assignments/hw/draft/page', api = '/api/classroom/assignments/hw/draft'

  const source = await (await get(`${api}/source`)).json()
  assert.deepEqual(source.sharedImage, { dataFile: 'class.data.gz', metadataFile: 'class.js.metadata', posted: 'https://class.example/pic/static/book/site_libs/live/', sha256: sum('packages'), metadataSha256: sum('{}') })

  const packages = await get(`${page}/site_libs/live/class.data.gz`)
  assert.deepEqual([packages.status, packages.headers.get('cache-control')], [200, 'private, no-cache'])
  // As a browser asks; fetch here would ask for a new copy.
  const again = await new Promise((resolve, reject) => request({ port: backend.server.address().port, path: `${page}/site_libs/live/class.data.gz`, headers: { 'x-tlda-student-token': token, 'if-none-match': packages.headers.get('etag') } }, answer => { answer.resume(); resolve(answer.statusCode) }).on('error', reject).end())
  assert.equal(again, 304)

  store.addDraftLibraryItem({ assignmentId: 'hw', studentId: 'garden:ada', questionId: 'exr-one', id: 'photo-1', kind: 'photo', pathForSeq: () => 'photos/one.png', mimeType: 'image/png', data: `data:image/png;base64,${Buffer.from('a photo').toString('base64')}` })
  for (const path of [`${page}/homework/hw.html`, `${page}/homework/photos/one.png`, `${api}/source`, `${api}/files/data/beds.csv`, `${api}/runs`]) {
    const answer = await get(path)
    assert.equal(answer.status, 200, path)
    assert.match(answer.headers.get('cache-control') || '', /no-store/, `a browser may keep ${path}`)
  }
  assert.equal((await get(`${page}/homework/hw-solutions.html`)).status, 404, 'solutions are not among these files at all')
})
