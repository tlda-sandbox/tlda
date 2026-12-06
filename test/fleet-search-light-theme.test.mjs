import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const themesCss = readFileSync(join(ROOT, 'src', 'themes.css'), 'utf8')
const fleetChatCss = readFileSync(join(ROOT, 'src', 'shapes', 'fleet-chat.css'), 'utf8')

// The autocomplete has a fixed dark surface even in a light workspace.
for (const family of ['fog', 'warm', 'power']) {
  test(family + ' autocomplete keeps its dark ink in both schemes', () => {
    const palette = (scheme, token) => {
      const body = themesCss.split('body.' + family + '-' + scheme + '-mode {')[1].split('}')[0]
      return body.match(new RegExp(token + ':\\s*([^;]+);'))?.[1]
    }
    const darkInk = palette('dark', '--text')
    assert.ok(darkInk)
    for (const scheme of ['light', 'dark']) assert.equal(palette(scheme, '--autocomplete-text'), darkInk)
    const rule = fleetChatCss.match(/\.fleet-search-autocomplete\s*\{[^}]*\}/s)[0]
    assert.match(rule, /background:\s*rgba\(22,\s*24,\s*30/)
    assert.match(rule, /color:\s*var\(--autocomplete-text\)/)
  })
}
