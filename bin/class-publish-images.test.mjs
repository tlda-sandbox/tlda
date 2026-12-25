import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./class-publish-images.mjs', import.meta.url))

function setup(t, page) {
  const root = mkdtempSync(join(tmpdir(), 'class-publish-images-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
  mkdirSync(join(root, 'checkout/render'), { recursive: true })
  put('site/chapters/a.html', page)
  const git = (...args) => execFileSync('git', ['-C', join(root, 'site'), ...args], { encoding: 'utf8' })
  git('init', '-q')
  const run = () => execFileSync(process.execPath, [script, join(root, 'site'), 'chapters/a.html', join(root, 'checkout/render'), join(root, 'checkout')],
    { encoding: 'utf8', stdio: 'pipe' })
  return { root, put, git, run }
}

test('an image outside the page\'s own folder is copied beside it and staged, from the render first', t => {
  const { root, put, git, run } = setup(t, '<img src="../figures/one.png"><img src="../figures/two.svg"><img src="a_files/placed.png">')
  put('checkout/render/figures/one.png', 'rendered')
  put('checkout/figures/one.png', 'source')
  put('checkout/figures/two.svg', 'source two')
  put('site/chapters/a_files/placed.png', 'already there')
  run()
  assert.equal(readFileSync(join(root, 'site/figures/one.png'), 'utf8'), 'rendered')
  assert.equal(readFileSync(join(root, 'site/figures/two.svg'), 'utf8'), 'source two')
  assert.deepEqual(git('diff', '--cached', '--name-only').trim().split('\n'), ['figures/one.png', 'figures/two.svg'])
})

test('an image found nowhere stops the post and names it', t => {
  const { root, run } = setup(t, '<img src="../figures/gone.png">')
  assert.throws(run, error => /chapters\/a\.html needs figures\/gone\.png, absent from both/.test(error.stderr))
  assert.equal(existsSync(join(root, 'site/figures')), false)
})
