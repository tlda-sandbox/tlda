#!/usr/bin/env node
// Build the notebook's two scripts: the reader, and the editors it loads on
// first use. Default destination is the Quarto extension's own assets.
import { build } from 'esbuild'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
export const EXTENSION_ASSETS = resolve(here, '../../extensions/tlda-notebook/_extensions/tlda-notebook/assets')

const ENTRIES = {
  extension: [
    ['tlda-notebook.js', 'boot.mjs', 'TldaNotebook'],
    ['tlda-notebook-editor.js', 'editor.mjs', 'TldaNotebookEditor'],
  ],
  classroom: [['classroom-notebook.js', 'homework.mjs', 'TldaNotebook']],
  static: [
    ['1.js', 'static-mixin.mjs', 'TldaNotebook'],
    ['1-editor.js', 'editor.mjs', 'TldaNotebookEditor'],
  ],
}

export async function buildNotebook({ outDir = EXTENSION_ASSETS, target = 'extension', minify = true, sourcemap = false } = {}) {
  const entries = ENTRIES[target]
  if (!entries) throw new Error(`Unknown notebook build target "${target}" (expected ${Object.keys(ENTRIES).join(', ')})`)
  mkdirSync(outDir, { recursive: true })
  return Promise.all(entries.map(async ([file, entry, globalName]) => {
    const outfile = join(outDir, file)
    await build({
      entryPoints: [join(here, 'src/runtime', entry)], outfile, globalName, bundle: true, format: 'iife', platform: 'browser',
      target: ['es2022', 'safari16.4'], minify, sourcemap, logLevel: 'warning', loader: { '.svg': 'dataurl', '.png': 'dataurl' }, charset: 'utf8',
      alias: { '@codemirror/lang-html': join(here, 'src/runtime/plain-html.mjs') },
      footer: { js: `globalThis.${globalName}=${globalName};` },
    })
    const bytes = readFileSync(outfile)
    return { file: outfile, bytes: bytes.length, gzip: gzipSync(bytes).length }
  }))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2)
  let target = 'extension'
  let outDir
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--target' && argv[i + 1]) target = argv[++i]
    else if (!argv[i].startsWith('--') && !outDir) outDir = resolve(argv[i])
  }
  for (const { file, bytes, gzip } of await buildNotebook({ outDir, target })) {
    console.log(`${file}  ${(bytes / 1024).toFixed(0)} KB, ${(gzip / 1024).toFixed(0)} KB gzipped`)
  }
}
