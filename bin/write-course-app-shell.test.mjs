import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = new URL('..', import.meta.url).pathname
const SCRIPT = new URL('./write-course-app-shell.mjs', import.meta.url).pathname
const CLASS_SITE_EXAMPLE = join(REPO, 'config/deployments/class-site')

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'write-course-app-shell-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeDist(dir) {
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'index.html'), '<html><head><script type="module" src="/assets/index-test.js"></script></head><body></body></html>')
  writeFileSync(join(dir, 'assets', 'index-test.js'), 'console.log("test")')
  return dir
}

test('write-course-app-shell writes shell, redirect, and manifests using the passed destination config', t => {
  const root = scratch(t)
  const appDir = join(root, 'app-half')
  const distDir = makeDist(join(root, 'dist'))
  mkdirSync(join(appDir, 'book'), { recursive: true })
  writeFileSync(join(appDir, 'book', 'index.html'), '<html><body>chapter</body></html>')
  writeFileSync(join(appDir, 'page-info.json'), JSON.stringify([
    { file: 'book/index.html', width: 800, height: 1000, title: 'Chapter 1' },
  ]))

  const res = spawnSync(process.execPath, [SCRIPT, appDir, distDir, CLASS_SITE_EXAMPLE, 'sample-course'], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /pointed at https:\/\/pic\.example-tailnet\.ts\.net/)

  const shell = readFileSync(join(appDir, 'app.html'), 'utf8')
  assert.match(shell, /window\.__TLDA_CONFIG__=/)
  assert.match(shell, /"http":"https:\/\/pic\.example-tailnet\.ts\.net"/)
  assert.match(shell, /"pages":"files"/)

  const indexHtml = readFileSync(join(appDir, 'index.html'), 'utf8')
  assert.match(indexHtml, /app\.html\?location=book%2Findex\.html/)

  const manifest = JSON.parse(readFileSync(join(appDir, 'manifest.json'), 'utf8'))
  assert.deepEqual(Object.keys(manifest.documents), ['sample-course'])
  assert.equal(manifest.documents['sample-course'].pages, 1)

  assert.ok(existsSync(join(appDir, 'document-manifest.json')))
  const docManifest = JSON.parse(readFileSync(join(appDir, 'document-manifest.json'), 'utf8'))
  assert.equal(docManifest.pages[0].file, 'book/index.html')
})

test('write-course-app-shell refuses a directory without page-info.json', t => {
  const root = scratch(t)
  const appDir = join(root, 'empty-app')
  const distDir = makeDist(join(root, 'dist'))
  mkdirSync(appDir, { recursive: true })

  const res = spawnSync(process.execPath, [SCRIPT, appDir, distDir, CLASS_SITE_EXAMPLE, 'sample-course'], { encoding: 'utf8' })
  assert.notEqual(res.status, 0)
  assert.match(res.stderr, /has no page-info\.json/)
})
