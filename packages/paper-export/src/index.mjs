// Standalone `paper-export` public API.
// Zero dependency on any tlda daemon, server, or frontend module.

import path from 'node:path';
import {
  assertPngWithinBounds,
  buildGroundedSvg,
  createRasterCache,
  DEFAULT_BACKGROUND,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_DPI,
  DEFAULT_MAX_DIMENSION_PX,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_PAGES,
  exportImageBundle,
  exportPdfBundle,
  extractBoundedPdfPageText,
  inspectPdf,
  inspectSvgGeometry,
  normalizeRasterToPng,
  outlineEmbeddedWoff2Text,
  parsePageRange,
  rasterizePdfPageToPng,
  rasterizeSvgToPng,
  readPngDimensions,
  resolveSystemBinary,
  sha256Buffer,
  sha256Text,
} from './rasterize.mjs';
import { exportTexBundle, formatInlineTexProse } from './tex-bundle.mjs';
import {
  expandSafeMacrosJs,
  extractAuthorMacros,
  flattenTex,
  lookupSourceLine,
  PROTECTED_MACRO_NAMES,
} from './tex-flatten.mjs';
import { crc32Buffer, createZipBuffer, writeZipArchive, zipDirectory } from './zip.mjs';

const SUPPORTED_RASTER_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

/**
 * Unified export/preview dispatcher across `.tex`, `.pdf`, `.svg`, and raster images.
 * Every input format produces the same portable `export.md` + `assets/*.png` bundle
 * (or Stage-1-only `flattened.tex` + `source-map.json` + `macros.tex` when `stage1Only: true`).
 */
export function exportArtifact(inputPath, options = {}) {
  const absPath = path.resolve(inputPath);
  const ext = path.extname(absPath).toLowerCase();

  if (ext === '.tex') {
    if (options.stage1Only) {
      return {
        kind: 'tex-stage1',
        sourcePath: absPath,
        ...flattenTex(absPath, options),
      };
    }
    return exportTexBundle(absPath, options);
  }

  if (options.stage1Only) {
    throw new Error(`--stage1-only applies only to .tex files (received ${path.basename(absPath)})`);
  }

  if (ext === '.pdf') {
    return exportPdfBundle(absPath, options);
  }

  if (ext === '.svg' || SUPPORTED_RASTER_EXTS.has(ext)) {
    return exportImageBundle(absPath, options);
  }

  throw new Error(
    `Unsupported input format ${JSON.stringify(ext || '(no extension)')} for ${path.basename(absPath)} ` +
    '(supported: .tex, .pdf, .svg, .png, .jpg, .jpeg, .webp, .gif)',
  );
}

export {
  assertPngWithinBounds,
  buildGroundedSvg,
  crc32Buffer,
  createRasterCache,
  createZipBuffer,
  DEFAULT_BACKGROUND,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_DPI,
  DEFAULT_MAX_DIMENSION_PX,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_PAGES,
  expandSafeMacrosJs,
  exportImageBundle,
  exportPdfBundle,
  exportTexBundle,
  extractAuthorMacros,
  extractBoundedPdfPageText,
  flattenTex,
  formatInlineTexProse,
  inspectPdf,
  inspectSvgGeometry,
  lookupSourceLine,
  normalizeRasterToPng,
  outlineEmbeddedWoff2Text,
  parsePageRange,
  PROTECTED_MACRO_NAMES,
  rasterizePdfPageToPng,
  rasterizeSvgToPng,
  readPngDimensions,
  resolveSystemBinary,
  sha256Buffer,
  sha256Text,
  writeZipArchive,
  zipDirectory,
};
