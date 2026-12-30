// Thin tlda adapter over standalone `packages/paper-export`.
// Enforces tlda path resolution + credential/secret path refusal, shares the
// on-demand content-hash TTL cache, and projects the portable `export.md` +
// `assets/*.png` bundle identically across CLI and MCP harnesses.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { create as openFont } from 'fontkit';
import {
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_MAX_IMAGE_BYTES,
  exportArtifact,
} from '../packages/paper-export/src/index.mjs';
import { assertChatAttachmentPathAllowed, resolveFilePath } from './chat-file-processing.mjs';

function resolveDefaultConfigDir() {
  return process.env.TLDA_CONFIG_DIR || path.join(os.homedir(), '.config', 'tlda');
}

export function defaultPreviewCacheDir({ configDir = null, envName = null } = {}) {
  const env = envName || process.env.TLDA_ENV || 'default';
  const base = configDir || resolveDefaultConfigDir();
  return path.join(base, 'preview-cache', env);
}

/**
 * Project a `paper-export` bundle (`export.md` + `assets/*.png`) into MCP
 * content blocks with zero format divergence:
 * - `hydratesMcpImages: true` (Claude, Codex, Muse, Goose, hosted): emits real
 *   `{ type: 'image', mimeType: 'image/png', data }` blocks interleaved in
 *   exact reading order from referenced `assets/*.png` (never base64 in text).
 * - `hydratesMcpImages: false` (AGY): omits dead MCP image blocks and emits
 *   verified deterministic local `.png` paths inline for `read_file`.
 */
export function formatBundleForMcp(bundleResult, {
  hydratesMcpImages = true,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
} = {}) {
  if (bundleResult.kind === 'tex-stage1') {
    const text = [
      `Stage 1 flattened TeX ready: ${bundleResult.flattenedPath || '(in-memory)'}`,
      ...(bundleResult.macrosPath ? [`Macros provenance: ${bundleResult.macrosPath}`] : []),
      ...(bundleResult.sourceMapPath ? [`Source map: ${bundleResult.sourceMapPath}`] : []),
      `Author macros: ${bundleResult.eligibleMacros.length} expanded, ${bundleResult.preservedMacros.length} preserved.`,
      '',
      bundleResult.macrosTex || '',
    ].join('\n').trimEnd();
    return { content: [{ type: 'text', text }] };
  }

  const markdown = String(bundleResult.markdown || '');
  const assets = Array.isArray(bundleResult.assets) ? bundleResult.assets : [];
  const assetByRel = new Map(assets.map(a => [a.relPath, a]));

  if (!hydratesMcpImages) {
    // Annotate each ![alt](assets/...) link with its deterministic local PNG path for read_file
    const referenced = new Set();
    const annotated = markdown.replace(/!\[([^\]\n]*)\]\((assets\/[^)\s]+)\)/g, (full, _alt, relPath) => {
      const asset = assetByRel.get(relPath);
      if (!asset || !asset.absPath) return full;
      referenced.add(relPath);
      return `${full}\n  File on this machine: ${JSON.stringify(asset.absPath)}`;
    });
    const unreferenced = assets
      .filter(a => !referenced.has(a.relPath) && a.absPath)
      .map(a => `![${a.caption || a.relPath}](${a.relPath})\n  File on this machine: ${JSON.stringify(a.absPath)}`);
    const suffix = unreferenced.length ? `\n\n${unreferenced.join('\n\n')}` : '';
    const bundleNote = bundleResult.exportMdPath
      ? `\nBundle markdown: ${JSON.stringify(bundleResult.exportMdPath)}`
      : '';
    return {
      content: [{ type: 'text', text: `${annotated.trimEnd()}${suffix}${bundleNote}` }],
    };
  }

  // hydratesMcpImages === true: split markdown at each ![alt](assets/...) so text and
  // real image/png blocks arrive in strict reading order without base64 in text.
  const content = [];
  const imgLinkRe = /!\[([^\]\n]*)\]\((assets\/[^)\s]+)\)/g;
  const deliveredRel = new Set();
  let cursor = 0;
  let match;

  while ((match = imgLinkRe.exec(markdown)) !== null) {
    const relPath = match[2];
    const asset = assetByRel.get(relPath);
    if (!asset || !asset.absPath || !fs.existsSync(asset.absPath)) {
      continue;
    }
    const slice = markdown.slice(cursor, match.index + match[0].length).trim();
    if (slice) {
      content.push({ type: 'text', text: slice });
    }
    const bytes = fs.readFileSync(asset.absPath);
    if (bytes.length > maxImageBytes) {
      content.push({
        type: 'text',
        text: `(Skipped inline PNG ${relPath}: ${bytes.length} bytes exceeds ${maxImageBytes} byte limit; local file ${JSON.stringify(asset.absPath)})`,
      });
    } else {
      content.push({
        type: 'image',
        data: bytes.toString('base64'),
        mimeType: 'image/png',
      });
    }
    deliveredRel.add(relPath);
    cursor = match.index + match[0].length;
  }

  const tail = markdown.slice(cursor).trim();
  if (tail) {
    content.push({ type: 'text', text: tail });
  }

  // Deliver any assets not explicitly linked in markdown
  for (const asset of assets) {
    if (deliveredRel.has(asset.relPath) || !asset.absPath || !fs.existsSync(asset.absPath)) continue;
    const bytes = fs.readFileSync(asset.absPath);
    if (bytes.length <= maxImageBytes) {
      content.push({ type: 'text', text: `${asset.caption || asset.relPath} (${asset.relPath})` });
      content.push({ type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' });
    }
  }

  if (!content.length) {
    content.push({ type: 'text', text: markdown || '(empty export bundle)' });
  }

  return { content };
}

/**
 * Resolve, authorize, and export/preview a local `.tex`, `.pdf`, `.svg`, or
 * raster file using the shared `paper-export` engine and TTL cache.
 */
export function previewLocalArtifact(targetPath, {
  cwd = process.cwd(),
  configDir = null,
  envName = null,
  hydratesMcpImages = true,
  outDir = null,
  ttlMs = DEFAULT_CACHE_TTL_MS,
  ...exportOpts
} = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error('preview requires a non-empty file path');
  }
  const effectiveConfigDir = configDir || resolveDefaultConfigDir();
  const resolvedPath = resolveFilePath(targetPath.trim(), cwd, { configDir: effectiveConfigDir, envName });
  // Refuse credential/secret stores BEFORE touching or existence-probing contents
  assertChatAttachmentPathAllowed(resolvedPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`File not found: ${targetPath} (resolved to ${resolvedPath})`);
  }
  if (!fs.statSync(resolvedPath).isFile()) {
    throw new Error(`Preview target is not a regular file: ${resolvedPath}`);
  }

  const cacheDir = exportOpts.cacheDir || defaultPreviewCacheDir({ configDir: effectiveConfigDir, envName });
  // Deterministic persistent bundle directory under cacheDir/bundles when outDir is omitted,
  // so AGY `read_file` paths remain stable and readable across turns!
  const stat = fs.statSync(resolvedPath);
  const stem = path.basename(resolvedPath, path.extname(resolvedPath)).replace(/[^A-Za-z0-9._-]+/g, '-') || 'artifact';
  const effectiveOutDir = outDir
    ? path.resolve(cwd, outDir)
    : path.join(cacheDir, 'bundles', `${stem}-${Math.trunc(stat.mtimeMs)}-${stat.size}`);

  const bundle = exportArtifact(resolvedPath, {
    woff2FontOpener: openFont,
    ...exportOpts,
    outDir: effectiveOutDir,
    cacheDir,
    ttlMs,
  });

  const mcp = formatBundleForMcp(bundle, { hydratesMcpImages });
  return {
    ...bundle,
    resolvedPath,
    mcp,
  };
}
