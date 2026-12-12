import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { Marked } from 'marked'

const repoRoot = path.resolve(import.meta.dirname, '..')

function extractConfigureChatMarked() {
  const src = fs.readFileSync(path.join(repoRoot, 'src/fleet/utils.mjs'), 'utf8')
  const match = src.match(/const _configuredMarkedParsers = new WeakSet\(\)[\s\S]*?^function configureChatMarked\(parser\)[\s\S]*?^\}/m)
  assert.ok(match, 'configureChatMarked must exist in src/fleet/utils.mjs')
  return new Function(`${match[0]}; return configureChatMarked`)()
}

test('chat markdown restricts strikethrough to double-tilde ~~...~~ and ignores single-tilde ~...~', () => {
  const configureChatMarked = extractConfigureChatMarked()
  const parser = configureChatMarked(new Marked())

  for (const input of [
    'see ~/work/a and (~/work/b)',
    'foo ~bar~ baz',
    'a~b~c',
    'takes ~5 minutes (~10 seconds)',
    '~50~',
  ]) {
    const html = parser.parse(input, { breaks: true })
    assert.doesNotMatch(html, /<del>/, `single tilde must not strike out: ${input}`)
  }

  const struck = parser.parse('~~actual strike~~ and see ~/a and (~/b)', { breaks: true })
  assert.match(struck, /<del>actual strike<\/del>/)
  assert.match(struck, /see ~\/a and \(~\/b\)/)
})

test('KaTeX fraction bar floor uses !important to override KaTeX inline border-bottom-width', () => {
  const appCss = fs.readFileSync(path.join(repoRoot, 'src/App.css'), 'utf8')
  assert.match(appCss, /\.katex\s+\.frac-line[\s\S]*?border-bottom-width:\s*max\(0\.04em,\s*1px\)\s*!important;/)

  const buildMd = fs.readFileSync(path.join(repoRoot, 'server/lib/build-markdown.mjs'), 'utf8')
  assert.match(buildMd, /\.katex\s+\.frac-line[\s\S]*?border-bottom-width:\s*max\(0\.04em,\s*1px\)\s*!important;/)
})

test('The page header reports plain-English read-only status with the failure reason instead of opaque filing jargon', () => {
  const htmlPage = fs.readFileSync(path.join(repoRoot, 'src/shapes/appReaderHost.tsx'), 'utf8')
  assert.doesNotMatch(htmlPage, /Preview · Filing unconfirmed/)
  assert.match(htmlPage, /markdownPartError/)
  assert.match(htmlPage, /Read-only copy of clicked file/)
})
