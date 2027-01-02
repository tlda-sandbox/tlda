import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { withPalettes } from '../palettes.mjs'

test('a notebook has the colors of tlda’s themes as they are now', () => {
  const sheet = readFileSync(new URL('../../../extensions/tlda-notebook/_extensions/tlda-notebook/tlda-notebook.css', import.meta.url), 'utf8')
  assert.ok(sheet === withPalettes(sheet), 'src/themes.css has changed: run `node packages/tlda-notebook/palettes.mjs`')
})
