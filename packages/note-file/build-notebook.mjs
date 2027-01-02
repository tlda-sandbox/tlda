#!/usr/bin/env node
// The notebook that a note file loads: one folder that is named for what is in
// it, and never changes once it is out. A file names the folder and the hash of
// the script, and the script the hashes of what it loads, so an old file always
// opens with the notebook it was made for, and nobody can put another in its place.
//
//   node packages/note-file/build-notebook.mjs <folder>
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'
import { buildNoteFileParts } from './parts.mjs'

const here = dirname(fileURLToPath(import.meta.url)), runtime = join(here, '../tlda-notebook/src/runtime')
const integrityOf = bytes => `sha384-${createHash('sha384').update(bytes).digest('base64')}`

/** `{ version, integrity, files }`, the files by their names in the folder. */
export async function buildNoteNotebook({ parts = null } = {}) {
  const bundle = async (entry, options = {}) => (await build({ entryPoints: [entry], bundle: true, write: false, minify: true, format: 'iife', platform: 'browser', target: ['es2022', 'safari16.4'],
    charset: 'ascii', legalComments: 'none', logLevel: 'warning', loader: { '.svg': 'dataurl', '.png': 'dataurl' }, alias: { '@codemirror/lang-html': join(runtime, 'plain-html.mjs') }, ...options })).outputFiles[0].contents
  const files = new Map()
  const katex = dirname(createRequire(import.meta.url).resolve('katex/dist/katex.min.css'))
  const css = readFileSync(join(katex, 'katex.min.css'), 'utf8').replace(/src:[^;}]*?url\(fonts\/([\w-]+)\.woff2\)[^;}]*/g, (_, name) => {
    files.set(`${name}.woff2`, readFileSync(join(katex, `fonts/${name}.woff2`)))
    return `src:url(${name}.woff2) format("woff2")`
  })
  files.set('math.css', Buffer.from(css))
  const { css: inFile, fonts } = parts || await buildNoteFileParts()
  files.set('math-in-file.json', Buffer.from(JSON.stringify({ css: inFile, fonts })))
  files.set('editor.js', await bundle(join(runtime, 'editor.mjs'), { globalName: 'TldaNotebookEditor', footer: { js: 'globalThis.TldaNotebookEditor=TldaNotebookEditor;' } }))
  const look = readFileSync(join(here, 'notebook.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s*\n\s*/g, ' ').trim()
  files.set('note.js', await bundle(join(here, 'notebook.mjs'), { define: { EDITOR: JSON.stringify(integrityOf(files.get('editor.js'))), MATH: JSON.stringify(integrityOf(files.get('math.css'))),
    MATH_IN_FILE: JSON.stringify(integrityOf(files.get('math-in-file.json'))), FONTS: JSON.stringify(Object.keys(fonts)), LOOK: JSON.stringify(look) } }))
  const all = createHash('sha256')
  for (const [name, bytes] of [...files].sort(([a], [b]) => a < b ? -1 : 1)) all.update(`${name}\0${bytes.length}\0`).update(bytes)
  return { version: all.digest('hex').slice(0, 16), integrity: integrityOf(files.get('note.js')), files }
}

/** The line at the end of a file, for a notebook that is served at `address`. */
export const loadFrom = (address, { version, integrity }) => ({ src: `${address.replace(/\/+$/, '')}/${version}/note.js`, integrity })

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const made = await buildNoteNotebook(), folder = join(resolve(process.argv[2] || 'dist/note'), made.version)
  mkdirSync(folder, { recursive: true })
  for (const [name, bytes] of made.files) {
    writeFileSync(join(folder, name), bytes)
    if (/\.(?:js|css)$/.test(name)) console.log(`${name}  ${Math.round(bytes.length / 1024)} KB, ${Math.round(gzipSync(bytes).length / 1024)} KB packed`)
  }
  console.log(`${folder}\n${made.integrity}`)
}
