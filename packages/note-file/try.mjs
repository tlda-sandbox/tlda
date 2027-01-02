#!/usr/bin/env node
// Makes a made-up note file, and serves the notebook that it loads, from this
// machine only, for as long as this runs.
//
//   node packages/note-file/try.mjs <folder for the file>
import { mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { extname, join, resolve } from 'node:path'
import { buildNoteNotebook, loadFrom } from './build-notebook.mjs'
import { writeNoteFile } from './file.mjs'
import { withMath } from './fonts.mjs'
import { outgoing } from './outgoing.mjs'
import { buildNoteFileParts } from './parts.mjs'
import { note, own, photo, plot } from './test/example.mjs'

const folder = resolve(process.argv[2] || '.'), path = join(folder, 'beds.md.html')
const parts = await buildNoteFileParts(), made = await buildNoteNotebook({ parts })
const server = http.createServer((asked, answer) => {
  const body = made.files.get(asked.url.split('/').pop())
  answer.writeHead(body ? 200 : 404, { 'Access-Control-Allow-Origin': '*', 'Content-Type': { '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }[extname(asked.url)] || 'text/plain' }).end(body)
})
await new Promise(done => server.listen(0, '127.0.0.1', done))
const address = (bytes, type) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`
mkdirSync(folder, { recursive: true })
writeFileSync(path, writeNoteFile({ markdown: outgoing(note, { id: 'k3f9-2mq8', own }).markdown, parts: withMath(parts), load: loadFrom(`http://127.0.0.1:${server.address().port}`, made),
  pictures: new Map([['beds-by-light.svg', address(plot, 'image/svg+xml')], ['corner.png', address(photo, 'image/png')]]) }))
console.log(`Open ${path}\nIts notebook is served from here until this is stopped.`)
