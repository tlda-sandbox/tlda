#!/usr/bin/env node
// Standalone `paper-export` CLI.

import path from 'node:path';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_BACKGROUND,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_DPI,
  DEFAULT_MAX_DIMENSION_PX,
  DEFAULT_MAX_PAGES,
  exportArtifact,
} from '../src/index.mjs';

const USAGE = `Usage:
  paper-export <input.tex|input.pdf|input.svg|input.png> [options]

Options:
  --out <dir>            Output directory for bundle (default: ./<stem>-export)
  --stage1-only          TeX only: emit flattened.tex + source-map.json + macros.tex without Stage 2 Markdown
  --archive <file.zip>   Also package the output bundle directory as a portable .zip archive
  --include-source       Copy untouched canonical source files under <out>/source/ for offline editing
  --pages <range>        PDF only: 1-based page selection, e.g. "1-3,5" (default: all up to --max-pages)
  --dpi <number>         Rasterization DPI for PDF/SVG/figures (default: ${DEFAULT_DPI})
  --scale-to <px>        PDF only: scale rendered pages to fit within <px> pixels
  --crop <x,y,w,h>       PDF only: pixel crop rectangle at target DPI
  --background <color>   SVG/raster ground color, or "transparent" (default: ${DEFAULT_BACKGROUND})
  --max-pages <n>        Maximum PDF pages per call (default: ${DEFAULT_MAX_PAGES})
  --max-px <n>           Maximum width/height in pixels per rendered PNG (default: ${DEFAULT_MAX_DIMENSION_PX})
  --cache-dir <dir>      On-demand content-hash raster cache directory
  --ttl-ms <ms>          Cache entry TTL in milliseconds (default: ${DEFAULT_CACHE_TTL_MS})
  --no-macro-expand      TeX Stage 1: inline \\input/\\include files without expanding author macros
  --no-region-raster     TeX Stage 2: skip best-effort PNG rendering for tikz/tabular regions
  --json                 Print machine-readable JSON summary to stdout
  -h, --help             Show this help message
`;

export function parseCliArgs(argv) {
  const opts = {
    input: null,
    outDir: null,
    stage1Only: false,
    archivePath: null,
    includeSource: false,
    pages: undefined,
    dpi: DEFAULT_DPI,
    scaleTo: null,
    crop: null,
    background: DEFAULT_BACKGROUND,
    maxPages: DEFAULT_MAX_PAGES,
    maxDimensionPx: DEFAULT_MAX_DIMENSION_PX,
    cacheDir: undefined,
    ttlMs: DEFAULT_CACHE_TTL_MS,
    expandMacros: true,
    rasterizeRegions: true,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextValue = flag => {
      if (i + 1 >= argv.length) throw new Error(`${flag} requires a value`);
      return argv[++i];
    };
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--out' || arg === '-o') {
      opts.outDir = nextValue(arg);
    } else if (arg === '--stage1-only') {
      opts.stage1Only = true;
    } else if (arg === '--archive') {
      opts.archivePath = nextValue(arg);
    } else if (arg === '--include-source') {
      opts.includeSource = true;
    } else if (arg === '--pages') {
      opts.pages = nextValue(arg);
    } else if (arg === '--dpi') {
      opts.dpi = Number(nextValue(arg));
    } else if (arg === '--scale-to') {
      opts.scaleTo = Number(nextValue(arg));
    } else if (arg === '--crop') {
      const parts = nextValue(arg).split(',').map(Number);
      if (parts.length !== 4 || parts.some(n => !Number.isFinite(n))) {
        throw new Error('--crop expects four comma-separated numbers: x,y,width,height');
      }
      opts.crop = { x: parts[0], y: parts[1], width: parts[2], height: parts[3] };
    } else if (arg === '--background') {
      opts.background = nextValue(arg);
    } else if (arg === '--max-pages') {
      opts.maxPages = Number(nextValue(arg));
    } else if (arg === '--max-px') {
      opts.maxDimensionPx = Number(nextValue(arg));
    } else if (arg === '--cache-dir') {
      opts.cacheDir = nextValue(arg);
    } else if (arg === '--ttl-ms') {
      opts.ttlMs = Number(nextValue(arg));
    } else if (arg === '--no-macro-expand') {
      opts.expandMacros = false;
    } else if (arg === '--no-region-raster') {
      opts.rasterizeRegions = false;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (!opts.input) {
      opts.input = arg;
    } else {
      throw new Error(`Unexpected extra positional argument: ${arg}`);
    }
  }
  return opts;
}

export function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    io.stderr.write(`paper-export: ${err.message}\n\n${USAGE}`);
    return 1;
  }

  if (opts.help) {
    io.stdout.write(USAGE);
    return 0;
  }
  if (!opts.input) {
    io.stderr.write(`paper-export: missing input file.\n\n${USAGE}`);
    return 1;
  }

  const stem = path.basename(opts.input, path.extname(opts.input)) || 'artifact';
  const outDir = opts.outDir || path.resolve(process.cwd(), `${stem}-export`);

  try {
    const result = exportArtifact(opts.input, { ...opts, outDir });
    if (opts.json) {
      const summary = {
        ok: true,
        kind: result.kind,
        sourcePath: result.sourcePath,
        outDir: result.bundleDir || result.outDir,
        exportMdPath: result.exportMdPath || null,
        flattenedPath: result.flattenedPath || null,
        macrosPath: result.macrosPath || null,
        sourceMapPath: result.sourceMapPath || null,
        assets: (result.assets || []).map(a => ({
          kind: a.kind,
          relPath: a.relPath,
          absPath: a.absPath,
          width: a.width,
          height: a.height,
          bytes: a.bytes,
          cacheHit: a.cacheHit,
        })),
        archive: result.archive || null,
      };
      io.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    } else if (result.kind === 'tex-stage1') {
      io.stdout.write(
        [
          `Stage 1 flattened TeX written to ${result.outDir}`,
          `  flattened.tex:   ${result.flattenedPath}`,
          `  macros.tex:      ${result.macrosPath} (${result.eligibleMacros.length} expanded, ${result.preservedMacros.length} preserved)`,
          `  source-map.json: ${result.sourceMapPath}`,
        ].join('\n') + '\n',
      );
    } else {
      io.stdout.write(
        [
          `Exported ${result.kind.toUpperCase()} bundle to ${result.bundleDir}`,
          `  export.md: ${result.exportMdPath}`,
          `  assets:    ${(result.assets || []).length} PNG file(s)`,
          ...(result.flattenedPath ? [`  stage 1:   ${result.flattenedPath} (+ macros.tex, source-map.json)`] : []),
          ...(result.archive ? [`  archive:   ${result.archive.zipPath} (${result.archive.bytes} bytes)`] : []),
        ].join('\n') + '\n',
      );
    }
    return 0;
  } catch (err) {
    io.stderr.write(`paper-export: ${err.message}\n`);
    return 1;
  }
}

let isDirectRun = false;
try {
  isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
} catch {
  // imported without filesystem argv[1]
}
if (isDirectRun) {
  process.exit(runCli());
}
