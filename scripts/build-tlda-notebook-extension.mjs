#!/usr/bin/env node
// Build the standalone `tlda-notebook.min.js` IIFE bundle from
// `packages/tlda-notebook/src/runtime/tlda-notebook-standalone.mjs` directly
// into `extensions/tlda-notebook/_extensions/tlda-notebook/assets/` (tracked
// in git so `extensions/tlda-notebook` is cleanly installable without running
// `npm run build` or depending on the monorepo).
//
// Zero WASM, Python, Julia, or mandatory 6.6 MB PDF.js assets are bundled.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build as viteBuild } from 'vite'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ENTRY = join(REPO_ROOT, 'packages', 'tlda-notebook', 'src', 'runtime', 'tlda-notebook-standalone.mjs')
const EXTENSION_ASSETS_DIR = join(REPO_ROOT, 'extensions', 'tlda-notebook', '_extensions', 'tlda-notebook', 'assets')

export async function buildTldaNotebookExtension({
  outDir = EXTENSION_ASSETS_DIR,
  sourcemap = false,
} = {}) {
  mkdirSync(outDir, { recursive: true })
  await viteBuild({
    configFile: false,
    publicDir: false,
    logLevel: 'warn',
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      emptyOutDir: true,
      outDir,
      sourcemap,
      assetsInlineLimit: 100_000,
      lib: {
        entry: ENTRY,
        name: 'TldaNotebook',
        formats: ['iife'],
        fileName: () => 'tlda-notebook.min.js',
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  })

  const bundlePath = join(outDir, 'tlda-notebook.min.js')
  if (!existsSync(bundlePath)) {
    throw new Error(`Expected standalone bundle at ${bundlePath}`)
  }
  const files = readdirSync(outDir)
  const forbidden = files.filter(f => /\.wasm(?:\.gz)?$/i.test(f) || /^pdfjs$/i.test(f))
  if (forbidden.length) {
    throw new Error(`Standalone extension assets must not bundle WASM or PDF.js: found ${forbidden.join(', ')}`)
  }
  const rawBytes = readFileSync(bundlePath)
  const gzBytes = gzipSync(rawBytes)
  return {
    bundlePath,
    bytes: statSync(bundlePath).size,
    gzipBytes: gzBytes.length,
    files,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await buildTldaNotebookExtension()
  console.log(
    `Built standalone tlda-notebook.min.js -> ${result.bundlePath} ` +
    `(${(result.bytes / 1024).toFixed(1)} KiB raw, ${(result.gzipBytes / 1024).toFixed(1)} KiB gzip)`,
  )
}
