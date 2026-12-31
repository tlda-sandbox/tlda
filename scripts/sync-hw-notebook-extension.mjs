#!/usr/bin/env node
// Sync the built notebook-core + localStandaloneAdapter runtime bundle and
// matching pdfjs-dist worker/cmaps from `dist/` into the standalone
// `extensions/hw-notebook/_extensions/hw-notebook/assets/` directory so the
// Quarto extension always stays in sync with `src/classroom/notebook/` without
// maintaining duplicate hand-edited JS forks.

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DIST_DIR = join(REPO_ROOT, 'dist')
const EXTENSION_ASSETS_DIR = join(REPO_ROOT, 'extensions', 'hw-notebook', '_extensions', 'hw-notebook', 'assets')

export function syncHwNotebookExtension({ distDir = DIST_DIR, targetDir = EXTENSION_ASSETS_DIR, replace = true } = {}) {
  const bundleSrc = join(distDir, 'classroom-notebook.js')
  const pdfjsSrc = join(distDir, 'assets', 'pdfjs')
  if (!existsSync(bundleSrc)) {
    throw new Error(`Missing built notebook bundle at ${bundleSrc}. Run \`npm run build\` first.`)
  }
  if (!existsSync(join(pdfjsSrc, 'pdf.min.mjs')) || !existsSync(join(pdfjsSrc, 'pdf.worker.min.mjs'))) {
    throw new Error(`Missing built PDF.js assets at ${pdfjsSrc}. Run \`npm run build\` first.`)
  }
  if (replace) rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(targetDir, { recursive: true })
  cpSync(pdfjsSrc, join(targetDir, 'pdfjs'), { recursive: true })
  cpSync(bundleSrc, join(targetDir, 'classroom-notebook.js'))
  return { bundlePath: join(targetDir, 'classroom-notebook.js'), pdfjsDir: join(targetDir, 'pdfjs') }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = syncHwNotebookExtension()
  console.log(`Synced hw-notebook runtime assets -> ${dirname(result.bundlePath)}`)
}
