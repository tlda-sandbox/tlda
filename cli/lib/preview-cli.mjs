// `tlda preview` CLI handler: thin wrapper over shared/artifact-preview.mjs and
// standalone packages/paper-export (identical bundle format, zero divergence).

import path from 'node:path';
import { parseCliArgs } from '../../packages/paper-export/bin/paper-export.mjs';
import { previewLocalArtifact } from '../../shared/artifact-preview.mjs';

export const PREVIEW_CLI_USAGE = `tlda preview <file.tex|file.pdf|file.svg|file.png> [options]

  Export or preview a local TeX manuscript, PDF, SVG (including dvisvgm woff2
  pages and transparent dark-ink plots), or raster image into the standard
  agent-readable Markdown + PNG assets bundle (export.md + assets/*.png).

Options:
  --out <dir>            Output directory (default: ./<stem>-export)
  --stage1-only          TeX only: emit flattened.tex + macros.tex + source-map.json
  --archive <file.zip>   Package the bundle directory into a portable .zip archive
  --include-source       Copy untouched canonical source files under <out>/source/
  --pages <range>        PDF only: 1-based page selection, e.g. "1-3,5"
  --dpi <number>         Rasterization DPI (default: 150)
  --scale-to <px>        PDF only: scale rendered pages to fit within <px> pixels
  --crop <x,y,w,h>       PDF only: pixel crop rectangle at target DPI
  --background <color>   SVG/raster ground color, or "transparent" (default: #ffffff)
  --max-pages <n>        Maximum PDF pages per call (default: 20)
  --max-px <n>           Maximum width/height in pixels per PNG (default: 4096)
  --cache-dir <dir>      Override content-hash raster cache directory
  --ttl-ms <ms>          Cache TTL in milliseconds (default: 86400000)
  --no-macro-expand      TeX Stage 1: inline inputs without expanding author macros
  --no-region-raster     TeX Stage 2: skip region PNG rendering for tikz/tabular
  --json                 Print machine-readable JSON summary to stdout
  -h, --help             Show this help message
`;

export async function runPreviewCli(argv = process.argv.slice(3), {
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`tlda preview: ${err.message}\n\n${PREVIEW_CLI_USAGE}`);
    return 1;
  }

  if (opts.help) {
    stdout.write(PREVIEW_CLI_USAGE);
    return 0;
  }
  if (!opts.input) {
    stderr.write(`tlda preview: missing input file.\n\n${PREVIEW_CLI_USAGE}`);
    return 1;
  }

  const stem = path.basename(opts.input, path.extname(opts.input)) || 'artifact';
  const outDir = opts.outDir ? path.resolve(cwd, opts.outDir) : path.resolve(cwd, `${stem}-export`);

  try {
    const result = await previewLocalArtifact(opts.input, {
      ...opts,
      cwd,
      outDir,
      hydratesMcpImages: false,
    });

    if (opts.json) {
      stdout.write(JSON.stringify({
        ok: true,
        kind: result.kind,
        sourcePath: result.resolvedPath,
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
      }, null, 2) + '\n');
    } else if (result.kind === 'tex-stage1') {
      stdout.write(
        [
          `Stage 1 flattened TeX written to ${result.outDir}`,
          `  flattened.tex:   ${result.flattenedPath}`,
          `  macros.tex:      ${result.macrosPath} (${result.eligibleMacros.length} expanded, ${result.preservedMacros.length} preserved)`,
          `  source-map.json: ${result.sourceMapPath}`,
        ].join('\n') + '\n',
      );
    } else {
      stdout.write(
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
    stderr.write(`tlda preview: ${err.message}\n`);
    return 1;
  }
}
