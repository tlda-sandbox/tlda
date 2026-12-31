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
}

export async function buildNotebook({ outDir = EXTENSION_ASSETS, target = 'extension', minify = true, sourcemap = false } = {}) {
  mkdirSync(outDir, { recursive: true })
  const entries = ENTRIES[target]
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
  for (const { file, bytes, gzip } of await buildNotebook({ outDir: process.argv[2] ? resolve(process.argv[2]) : undefined })) {
    console.log(`${file}  ${(bytes / 1024).toFixed(0)} KB, ${(gzip / 1024).toFixed(0)} KB gzipped`)
  }
}
