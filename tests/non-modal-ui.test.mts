// No blocking `<dialog showModal()>` anywhere in `src/`.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url))

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listSourceFiles(full))
    else if (/\.(?:ts|tsx|js|jsx|mjs)$/.test(entry.name)) out.push(full)
  }
  return out
}

test('no file in src/ invokes blocking dialog.showModal()', () => {
  const hits: string[] = []
  for (const file of listSourceFiles(SRC_DIR)) {
    const content = readFileSync(file, 'utf8')
    if (/\.showModal\s*\(/.test(content)) hits.push(file)
  }
  assert.deepEqual(hits, [], `blocking showModal() found in: ${hits.join(', ')}`)
})
