#!/usr/bin/env node
// Build the complete static Quarto notebook mixin folder (`notebook/`):
//   - 1.js         (plain Quarto mixin entry, zero tldraw weight)
//   - 1-editor.js  (lazy CodeMirror editors loaded on first click)
//   - 1-canvas.js  (lazy static tldraw canvas reusing PaperReader / src/document-pages/, loaded only when data-tldraw-key is set)
//   - 1-canvas.css (canvas stylesheet loaded beside 1-canvas.js)
//
// Usage:
//   node scripts/build-static-notebook.mjs [outDir]
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { build as viteBuild } from 'vite'
import react from '@vitejs/plugin-react'
import { buildNotebook } from '../packages/tlda-notebook/build.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const stubNoteFileParts = {
  name: 'stub-note-file-parts',
  resolveId: id => (id === 'virtual:note-file-parts' ? `\0${id}` : null),
  load: id => (id === '\0virtual:note-file-parts' ? 'export default null' : null),
}

export async function buildStaticNotebook({ outDir = join(root, 'dist', 'notebook'), includeCanvas = true } = {}) {
  const results = await buildNotebook({ outDir, target: 'static' })
  if (includeCanvas) {
    await viteBuild({
      root,
      configFile: false,
      publicDir: false,
      plugins: [stubNoteFileParts, react()],
      resolve: { dedupe: ['react', 'react-dom'] },
      define: {
        'process.env.NODE_ENV': JSON.stringify('production'),
        USE_SERVER: false,
        SYNCTEX_SERVER: JSON.stringify(''),
        __TLDA_APP_BUILD_INFO__: JSON.stringify(null),
      },
      build: {
        outDir,
        emptyOutDir: false,
        sourcemap: false,
        cssCodeSplit: false,
        lib: {
          entry: join(root, 'src/classroom/StaticNotebookCanvas.tsx'),
          name: 'TldaStaticNotebookCanvas',
          formats: ['iife'],
          fileName: () => '1-canvas.js',
        },
        rollupOptions: {
          output: {
            assetFileNames: asset => (asset.name && asset.name.endsWith('.css') ? '1-canvas.css' : 'assets/[name]-[hash][extname]'),
          },
        },
      },
      logLevel: 'warn',
    })
    for (const file of ['1-canvas.js', '1-canvas.css']) {
      const full = join(outDir, file)
      try {
        const bytes = readFileSync(full)
        results.push({ file: full, bytes: bytes.length, gzip: gzipSync(bytes).length })
      } catch { /* css may be inlined if empty */ }
    }
  }
  return results
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = process.argv[2] ? resolve(process.argv[2]) : undefined
  for (const { file, bytes, gzip } of await buildStaticNotebook({ outDir })) {
    console.log(`${file}  ${(bytes / 1024).toFixed(0)} KB, ${(gzip / 1024).toFixed(0)} KB gzipped`)
  }
}
