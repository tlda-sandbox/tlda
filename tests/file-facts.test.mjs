import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { withFileFacts } from '../shared/file-facts.mjs'
import { detectAttachments, missingLocalReferences } from '../shared/message-processing.mjs'

test('a message is read the same with and without blocking, and all files of a round are asked for together', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-file-facts-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'sub'))
  for (const file of ['a.md', 'sub/b.tex', 'plot.png', 'odd.md:3']) fs.writeFileSync(path.join(dir, file), 'x')
  const message = `See a.md and sub/b.tex:12-14, [the plot](plot.png), ![p](sub/none.png), [odd](odd.md:3), [line](a.md:7),
\`sub/gone.mjs\`, \`a.md\`, ./nope.md, node.js, /docs/p/x.html#L4, https://example.org/a.md,
http://localhost/api/file?path=${encodeURIComponent(path.join(dir, 'a.md'))} and ${path.join(dir, 'sub/b.tex')}.
\`\`\`
cat sub/gone.tex
\`\`\``
  for (const options of [{}, { keepMissing: true }, { preserveBarePath: ({ raw }) => raw === 'a.md' }]) {
    assert.deepEqual(await withFileFacts(files => detectAttachments(message, dir, 'https://tlda.example', { ...options, files })),
      detectAttachments(message, dir, 'https://tlda.example', options))
  }
  assert.ok(detectAttachments(message, dir).inlineAttachments.length >= 5)
  let rounds = 0
  const missing = await withFileFacts(files => { rounds++; return missingLocalReferences(message, dir, null, files) })
  assert.deepEqual(missing, missingLocalReferences(message, dir, null))
  assert.ok(missing.some(ref => ref.path.endsWith('sub/gone.mjs')))
  assert.ok(rounds <= 4, `${rounds} rounds`)
})
