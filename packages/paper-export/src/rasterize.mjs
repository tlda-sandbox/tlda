// PDF, SVG, and raster preview/export primitives with white-ground defaults,
// bounded page/pixel/text sizes, and an on-demand content-hash TTL cache.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { zipDirectory } from './zip.mjs';

export const DEFAULT_BACKGROUND = '#ffffff';
export const DEFAULT_DPI = 150;
export const DEFAULT_MAX_PAGES = 20;
export const DEFAULT_MAX_DIMENSION_PX = 4096;
export const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_TEXT_MAX_CHARS_PER_PAGE = 16_000;
export const DEFAULT_TEXT_MAX_TOTAL_CHARS = 120_000;
export const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const EXTRA_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/Library/TeX/texbin', '/usr/bin', '/bin'];
const resolvedBinCache = new Map();

export function resolveSystemBinary(name) {
  if (resolvedBinCache.has(name)) return resolvedBinCache.get(name);
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of [...pathDirs, ...EXTRA_BIN_DIRS]) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      resolvedBinCache.set(name, candidate);
      return candidate;
    } catch {
      // keep searching
    }
  }
  resolvedBinCache.set(name, null);
  return null;
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function readPngDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG output: missing PNG signature or IHDR header');
  }
  const chunkType = buf.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') {
    throw new Error(`Invalid PNG output: expected IHDR chunk first, found ${JSON.stringify(chunkType)}`);
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!(width > 0 && height > 0)) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  return { width, height };
}

export function assertPngWithinBounds(buf, {
  maxDimensionPx = DEFAULT_MAX_DIMENSION_PX,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  label = 'image',
} = {}) {
  if (buf.length > maxImageBytes) {
    throw new Error(
      `${label} PNG is ${buf.length} bytes, exceeding maxImageBytes (${maxImageBytes}). ` +
      'Lower --dpi / --scale-to or crop a smaller region.',
    );
  }
  const { width, height } = readPngDimensions(buf);
  if (width > maxDimensionPx || height > maxDimensionPx) {
    throw new Error(
      `${label} PNG dimensions ${width}x${height}px exceed maxDimensionPx (${maxDimensionPx}px). ` +
      'Lower --dpi / --scale-to or crop a smaller region.',
    );
  }
  return { width, height, bytes: buf.length };
}

/**
 * On-demand content-hash cache with TTL expiry.
 * Keys incorporate content SHA-256 + normalized rendering options.
 */
export function createRasterCache({
  cacheDir = path.join(os.tmpdir(), 'paper-export-cache'),
  ttlMs = DEFAULT_CACHE_TTL_MS,
} = {}) {
  const root = path.resolve(cacheDir);

  function entryPaths(key) {
    return {
      pngPath: path.join(root, `${key}.png`),
      metaPath: path.join(root, `${key}.json`),
    };
  }

  function removeKey(key) {
    const { pngPath, metaPath } = entryPaths(key);
    fs.rmSync(pngPath, { force: true });
    fs.rmSync(metaPath, { force: true });
  }

  function get(key, nowMs = Date.now()) {
    const { pngPath, metaPath } = entryPaths(key);
    if (!fs.existsSync(pngPath) || !fs.existsSync(metaPath)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (typeof meta.expiresAtMs !== 'number' || nowMs >= meta.expiresAtMs) {
        removeKey(key);
        return null;
      }
      const pngBuffer = fs.readFileSync(pngPath);
      const { width, height } = readPngDimensions(pngBuffer);
      return {
        pngPath,
        pngBuffer,
        width,
        height,
        bytes: pngBuffer.length,
        sha256: meta.pngSha256 || sha256Buffer(pngBuffer),
        cacheHit: true,
        meta,
      };
    } catch {
      removeKey(key);
      return null;
    }
  }

  function put(key, pngBuffer, extraMeta = {}, nowMs = Date.now()) {
    fs.mkdirSync(root, { recursive: true });
    const { width, height } = readPngDimensions(pngBuffer);
    const pngSha256 = sha256Buffer(pngBuffer);
    const { pngPath, metaPath } = entryPaths(key);
    const nonce = `${process.pid}-${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
    const tmpPng = `${pngPath}.${nonce}.tmp`;
    const tmpMeta = `${metaPath}.${nonce}.tmp`;
    const meta = {
      version: 1,
      key,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
      ttlMs,
      width,
      height,
      bytes: pngBuffer.length,
      pngSha256,
      ...extraMeta,
    };
    fs.writeFileSync(tmpPng, pngBuffer);
    fs.renameSync(tmpPng, pngPath);
    fs.writeFileSync(tmpMeta, JSON.stringify(meta));
    fs.renameSync(tmpMeta, metaPath);
    return {
      pngPath,
      pngBuffer,
      width,
      height,
      bytes: pngBuffer.length,
      sha256: pngSha256,
      cacheHit: false,
      meta,
    };
  }

  function prune(nowMs = Date.now()) {
    if (!fs.existsSync(root)) return 0;
    let pruned = 0;
    for (const file of fs.readdirSync(root)) {
      if (!file.endsWith('.json')) continue;
      const key = file.slice(0, -5);
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
        if (typeof meta.expiresAtMs !== 'number' || nowMs >= meta.expiresAtMs) {
          removeKey(key);
          pruned++;
        }
      } catch {
        removeKey(key);
        pruned++;
      }
    }
    return pruned;
  }

  return { cacheDir: root, ttlMs, get, put, prune };
}

function parseSvgLengthToPt(raw) {
  if (!raw) return null;
  const m = String(raw).trim().match(/^([0-9]*\.?[0-9]+)\s*(pt|px|in|cm|mm|pc)?$/i);
  if (!m) return null;
  const value = Number(m[1]);
  if (!(value > 0 && Number.isFinite(value))) return null;
  const unit = (m[2] || 'px').toLowerCase();
  switch (unit) {
    case 'pt': return value;
    case 'px': return value * (72 / 96);
    case 'in': return value * 72;
    case 'pc': return value * 12;
    case 'cm': return value * (72 / 2.54);
    case 'mm': return value * (72 / 25.4);
    default: return value;
  }
}

export function inspectSvgGeometry(svgText) {
  const openTagMatch = String(svgText).match(/<svg\b[^>]*>/i);
  if (!openTagMatch) {
    throw new Error('Invalid SVG: missing <svg> root element');
  }
  const openTag = openTagMatch[0];
  const vbMatch = openTag.match(/\bviewBox\s*=\s*(['"])([^'"]+)\1/i);
  let viewBox = null;
  if (vbMatch) {
    const nums = vbMatch[2].trim().split(/[\s,]+/).map(Number);
    if (nums.length === 4 && nums.every(Number.isFinite) && nums[2] > 0 && nums[3] > 0) {
      viewBox = { x: nums[0], y: nums[1], width: nums[2], height: nums[3] };
    }
  }
  const wMatch = openTag.match(/\bwidth\s*=\s*(['"])([^'"]+)\1/i);
  const hMatch = openTag.match(/\bheight\s*=\s*(['"])([^'"]+)\1/i);
  const widthPt = parseSvgLengthToPt(wMatch?.[2]) ?? (viewBox ? viewBox.width * (72 / 96) : 600);
  const heightPt = parseSvgLengthToPt(hMatch?.[2]) ?? (viewBox ? viewBox.height * (72 / 96) : 450);
  const effectiveViewBox = viewBox || {
    x: 0,
    y: 0,
    width: parseSvgLengthToPt(wMatch?.[2]) ? (widthPt * 96) / 72 : 800,
    height: parseSvgLengthToPt(hMatch?.[2]) ? (heightPt * 96) / 72 : 600,
  };
  const hasWoff2 = /font\/woff2|format\(['"]?woff2['"]?\)|data:application\/font-woff2/i.test(svgText);
  return { openTag, openTagIndex: openTagMatch.index, viewBox: effectiveViewBox, hadViewBox: !!viewBox, widthPt, heightPt, hasWoff2 };
}

let cachedOptionalFontkit = undefined;

function tryLoadOptionalFontkit() {
  if (cachedOptionalFontkit !== undefined) return cachedOptionalFontkit;
  for (const base of [import.meta.url, path.join(process.cwd(), 'package.json')]) {
    try {
      const req = createRequire(base);
      const fk = req('fontkit');
      if (fk && typeof fk.create === 'function') {
        cachedOptionalFontkit = fk.create;
        return cachedOptionalFontkit;
      }
    } catch {
      // fontkit not installed in this resolution root; try next
    }
  }
  cachedOptionalFontkit = null;
  return null;
}

function decodeXmlTextEntities(raw) {
  return String(raw)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseXmlAttrs(attrString) {
  const attrs = new Map();
  const re = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(['"])([\s\S]*?)\2/g;
  let m;
  while ((m = re.exec(attrString)) !== null) {
    attrs.set(m[1], decodeXmlTextEntities(m[3]));
  }
  return attrs;
}

function escapeXmlAttr(val) {
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Convert `<text>` / `<tspan>` elements styled with embedded `@font-face`
 * `woff2` data URIs (such as `dvisvgm --font-format=woff2` math pages) into
 * exact vector `<path>` glyph outlines so non-browser rasterizers (`sips`,
 * `rsvg-convert`, `resvg`, `magick`) render TeX/AMS math glyphs faithfully
 * instead of missing-glyph tofu boxes or fallback font substitutions.
 */
export function outlineEmbeddedWoff2Text(svgText, woff2FontOpener) {
  const opener = woff2FontOpener === undefined ? tryLoadOptionalFontkit() : woff2FontOpener;
  if (typeof opener !== 'function') {
    return { svg: svgText, outlinedGlyphs: 0, outlinedFonts: 0 };
  }
  const fonts = new Map();
  const fontRe = /@font-face\s*\{\s*font-family:\s*([\w-]+)\s*;\s*src:\s*url\(data:(?:application\/(?:x-)?font-woff2|font\/woff2);base64,([A-Za-z0-9+/=\s]+)\)\s*format\(['"]?woff2['"]?\)\s*;?\s*\}/gi;
  let m;
  while ((m = fontRe.exec(svgText)) !== null) {
    const family = m[1];
    const b64 = m[2].replace(/\s+/g, '');
    try {
      fonts.set(family, opener(Buffer.from(b64, 'base64')));
    } catch {
      // Skip unreadable font face
    }
  }
  if (!fonts.size) {
    return { svg: svgText, outlinedGlyphs: 0, outlinedFonts: 0 };
  }

  const styles = new Map();
  const styleRe = /text\.([\w-]+)\s*\{([^}]*)\}/g;
  while ((m = styleRe.exec(svgText)) !== null) {
    const cls = m[1];
    const body = m[2];
    const fam = body.match(/font-family:\s*([\w-]+)/i);
    const sz = body.match(/font-size:\s*([\d.]+)\s*(?:px|pt)?/i);
    if (fam && sz && Number(sz[1]) > 0 && fonts.has(fam[1])) {
      styles.set(cls, { family: fam[1], size: Number(sz[1]) });
    }
  }
  if (!styles.size) {
    return { svg: svgText, outlinedGlyphs: 0, outlinedFonts: fonts.size };
  }

  let outlinedGlyphs = 0;
  const converted = svgText.replace(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi, (fullMatch, rawAttrs, innerXml) => {
    const textAttrs = parseXmlAttrs(rawAttrs);
    const cls = textAttrs.get('class');
    const st = cls ? styles.get(cls) : null;
    const font = st ? fonts.get(st.family) : null;
    if (!font || !(font.unitsPerEm > 0)) return fullMatch;

    const scale = st.size / font.unitsPerEm;
    const parseCoords = val => (val != null && val.trim() !== ''
      ? val.trim().split(/[\s,]+/).map(Number).filter(Number.isFinite)
      : []);

    let xList = parseCoords(textAttrs.get('x'));
    let yList = parseCoords(textAttrs.get('y'));
    let x = xList.length ? xList[0] : 0;
    let y = yList.length ? yList[0] : 0;

    const groupAttrs = [];
    for (const [k, v] of textAttrs.entries()) {
      if (k === 'class' || k === 'x' || k === 'y' || k === 'xml:space') continue;
      groupAttrs.push(`${k}="${escapeXmlAttr(v)}"`);
    }

    const pathEls = [];
    const emitRun = (rawText, xCoords, yCoords, runFill) => {
      const chars = Array.from(decodeXmlTextEntities(rawText));
      let coordIdx = 0;
      for (const ch of chars) {
        if (ch === '\n' || ch === '\r' || ch === '\t') continue;
        if (coordIdx < xCoords.length) x = xCoords[coordIdx];
        if (coordIdx < yCoords.length) y = yCoords[coordIdx];
        coordIdx++;
        if (/\s/u.test(ch)) {
          const spCp = ch.codePointAt(0);
          if (font.hasGlyphForCodePoint(spCp)) {
            x += font.glyphForCodePoint(spCp).advanceWidth * scale;
          }
          continue;
        }
        const cp = ch.codePointAt(0);
        if (!font.hasGlyphForCodePoint(cp)) continue;
        const glyph = font.glyphForCodePoint(cp);
        const d = glyph.path?.toSVG?.() || '';
        if (d) {
          const fillAttr = runFill ? ` fill="${escapeXmlAttr(runFill)}"` : '';
          pathEls.push(
            `<path d="${d}" transform="translate(${Number(x.toFixed(4))},${Number(y.toFixed(4))}) scale(${Number(scale.toFixed(6))},${Number((-scale).toFixed(6))})"${fillAttr}/>`,
          );
          outlinedGlyphs++;
        }
        x += glyph.advanceWidth * scale;
      }
    };

    // Walk direct text nodes and <tspan ...>...</tspan> children in order
    const tspanRe = /<tspan\b([^>]*)>([\s\S]*?)<\/tspan>/gi;
    let cursor = 0;
    let firstDirect = true;
    let tm;
    while ((tm = tspanRe.exec(innerXml)) !== null) {
      if (tm.index > cursor) {
        const directChunk = innerXml.slice(cursor, tm.index);
        if (directChunk) {
          emitRun(directChunk, firstDirect ? xList : [], firstDirect ? yList : [], null);
          firstDirect = false;
        }
      }
      const tsAttrs = parseXmlAttrs(tm[1]);
      const tsX = parseCoords(tsAttrs.get('x'));
      const tsY = parseCoords(tsAttrs.get('y'));
      const tsFill = tsAttrs.get('fill') || null;
      emitRun(tm[2], tsX, tsY, tsFill);
      firstDirect = false;
      cursor = tm.index + tm[0].length;
    }
    if (cursor < innerXml.length) {
      const tailChunk = innerXml.slice(cursor);
      if (tailChunk) {
        emitRun(tailChunk, firstDirect ? xList : [], firstDirect ? yList : [], null);
      }
    }

    return `<g${groupAttrs.length ? ' ' + groupAttrs.join(' ') : ''}>${pathEls.join('')}</g>`;
  });

  // Remove embedded woff2 @font-face declarations so CLI rasterizers never choke on unloaded woff2 rules
  const cleaned = outlinedGlyphs > 0 ? converted.replace(fontRe, '') : converted;
  return { svg: cleaned, outlinedGlyphs, outlinedFonts: fonts.size };
}

export function buildGroundedSvg(svgText, {
  background = DEFAULT_BACKGROUND,
  dpi = DEFAULT_DPI,
  scale = 1,
  maxDimensionPx = DEFAULT_MAX_DIMENSION_PX,
  woff2FontOpener = undefined,
} = {}) {
  const geom = inspectSvgGeometry(svgText);
  const effectiveOpener = woff2FontOpener === undefined ? tryLoadOptionalFontkit() : woff2FontOpener;
  const outlined = geom.hasWoff2
    ? outlineEmbeddedWoff2Text(svgText, effectiveOpener)
    : { svg: svgText, outlinedGlyphs: 0, outlinedFonts: 0 };
  const workingSvg = outlined.svg;
  const workingGeom = outlined.outlinedGlyphs > 0 ? inspectSvgGeometry(workingSvg) : geom;
  let targetW = Math.max(1, Math.round((workingGeom.widthPt * dpi * scale) / 72));
  let targetH = Math.max(1, Math.round((workingGeom.heightPt * dpi * scale) / 72));
  const peak = Math.max(targetW, targetH);
  if (peak > maxDimensionPx) {
    const shrink = maxDimensionPx / peak;
    targetW = Math.max(1, Math.round(targetW * shrink));
    targetH = Math.max(1, Math.round(targetH * shrink));
  }

  let updatedOpen = workingGeom.openTag.replace(/\s+\b(?:width|height)\s*=\s*(['"])[^'"]*\1/gi, '');
  if (!workingGeom.hadViewBox) {
    const vbAttr = ` viewBox="${workingGeom.viewBox.x} ${workingGeom.viewBox.y} ${workingGeom.viewBox.width} ${workingGeom.viewBox.height}"`;
    updatedOpen = updatedOpen.replace(/\/?>$/, m => `${vbAttr}${m}`);
  }
  const sizeAttrs = ` width="${targetW}px" height="${targetH}px"`;
  updatedOpen = updatedOpen.replace(/\/?>$/, m => `${sizeAttrs}${m}`);

  const isSelfClosing = /\/>$/.test(updatedOpen);
  const wantRect = background && background !== 'transparent' && background !== 'none';
  const bgRect = wantRect
    ? `<rect x="${workingGeom.viewBox.x}" y="${workingGeom.viewBox.y}" width="${workingGeom.viewBox.width}" height="${workingGeom.viewBox.height}" fill="${background}"/>`
    : '';

  let rewritten;
  if (isSelfClosing) {
    const openExpanded = updatedOpen.replace(/\/>$/, '>');
    rewritten =
      workingSvg.slice(0, workingGeom.openTagIndex) +
      openExpanded +
      bgRect +
      '</svg>' +
      workingSvg.slice(workingGeom.openTagIndex + workingGeom.openTag.length);
  } else {
    rewritten =
      workingSvg.slice(0, workingGeom.openTagIndex) +
      updatedOpen +
      bgRect +
      workingSvg.slice(workingGeom.openTagIndex + workingGeom.openTag.length);
  }

  return {
    svg: rewritten,
    targetW,
    targetH,
    viewBox: workingGeom.viewBox,
    hasWoff2: geom.hasWoff2,
    outlinedGlyphs: outlined.outlinedGlyphs,
  };
}

/**
 * Rasterize an SVG file or UTF-8 Buffer/string to a bounded PNG without mutating the source SVG.
 */
export function rasterizeSvgToPng(svgInput, {
  background = DEFAULT_BACKGROUND,
  dpi = DEFAULT_DPI,
  scale = 1,
  maxDimensionPx = DEFAULT_MAX_DIMENSION_PX,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  woff2FontOpener = undefined,
  customSvgRasterizer = null,
  cache = null,
  cacheDir,
  ttlMs = DEFAULT_CACHE_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  const rawBytes = typeof svgInput === 'string' && !svgInput.trimStart().startsWith('<')
    ? fs.readFileSync(svgInput)
    : (Buffer.isBuffer(svgInput) ? svgInput : Buffer.from(String(svgInput), 'utf8'));
  const svgText = rawBytes.toString('utf8');
  const sourceSha256 = sha256Buffer(rawBytes);
  const resolvedFontOpener = woff2FontOpener === undefined ? tryLoadOptionalFontkit() : woff2FontOpener;
  const hasWoff2Outliner = typeof resolvedFontOpener === 'function';

  const rasterCache = cache || createRasterCache({ cacheDir, ttlMs });
  const cacheKey = sha256Text(JSON.stringify({
    v: 2,
    kind: 'svg-png',
    sourceSha256,
    background,
    dpi,
    scale,
    maxDimensionPx,
    hasWoff2Outliner,
    hasCustomRasterizer: typeof customSvgRasterizer === 'function',
  }));

  const cached = rasterCache.get(cacheKey, nowMs);
  if (cached) {
    assertPngWithinBounds(cached.pngBuffer, { maxDimensionPx, maxImageBytes, label: 'cached SVG' });
    return { ...cached, sourceSha256, background };
  }

  const grounded = buildGroundedSvg(svgText, {
    background,
    dpi,
    scale,
    maxDimensionPx,
    woff2FontOpener: resolvedFontOpener,
  });

  if (typeof customSvgRasterizer === 'function') {
    const customBuf = customSvgRasterizer(grounded.svg, {
      width: grounded.targetW,
      height: grounded.targetH,
      background,
    });
    assertPngWithinBounds(customBuf, { maxDimensionPx, maxImageBytes, label: 'SVG' });
    const stored = rasterCache.put(cacheKey, customBuf, {
      kind: 'svg-png',
      sourceSha256,
      background,
      renderer: 'custom',
      hasWoff2: grounded.hasWoff2,
      outlinedGlyphs: grounded.outlinedGlyphs,
    }, nowMs);
    return { ...stored, sourceSha256, background, renderer: 'custom', outlinedGlyphs: grounded.outlinedGlyphs };
  }

  if (grounded.hasWoff2 && grounded.outlinedGlyphs === 0 && !hasWoff2Outliner) {
    throw new Error(
      'SVG contains embedded @font-face woff2 math fonts, which CLI SVG rasterizers drop without a woff2 outliner or browser hook. ' +
      'Install `fontkit` or supply `customSvgRasterizer` so glyphs are never silently substituted.',
    );
  }
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pe-svg-'));
  try {
    const inSvg = path.join(scratchDir, 'grounded.svg');
    const outPng = path.join(scratchDir, 'rendered.png');
    fs.writeFileSync(inSvg, grounded.svg, 'utf8');

    const candidates = [];
    const resvgBin = resolveSystemBinary('resvg');
    if (resvgBin) {
      candidates.push({
        name: 'resvg',
        bin: resvgBin,
        args: [inSvg, outPng, '--width', String(grounded.targetW)],
      });
    }
    const rsvgBin = resolveSystemBinary('rsvg-convert');
    if (rsvgBin) {
      candidates.push({
        name: 'rsvg-convert',
        bin: rsvgBin,
        args: ['-w', String(grounded.targetW), '-h', String(grounded.targetH), '-o', outPng, inSvg],
      });
    }
    const sipsBin = resolveSystemBinary('sips');
    if (sipsBin) {
      candidates.push({
        name: 'sips',
        bin: sipsBin,
        args: ['-s', 'format', 'png', inSvg, '--out', outPng],
      });
    }
    const magickBin = resolveSystemBinary('magick');
    if (magickBin) {
      candidates.push({
        name: 'magick',
        bin: magickBin,
        args: [
          ...(background && background !== 'transparent' ? ['-background', background] : ['-background', 'none']),
          '-density', String(dpi),
          inSvg,
          ...(background && background !== 'transparent' ? ['-alpha', 'remove', '-alpha', 'off'] : []),
          outPng,
        ],
      });
    }

    if (!candidates.length) {
      throw new Error(
        'No SVG rasterizer found on this machine (checked resvg, rsvg-convert, sips, magick). ' +
        'Install librsvg (`rsvg-convert`) or `resvg` to rasterize SVG files.',
      );
    }

    const errors = [];
    let pngBuffer = null;
    let rendererUsed = null;

    for (const tool of candidates) {
      fs.rmSync(outPng, { force: true });
      const run = spawnSync(tool.bin, tool.args, { encoding: 'utf8', timeout: 30_000 });
      if (run.status === 0 && fs.existsSync(outPng)) {
        try {
          const candidateBuf = fs.readFileSync(outPng);
          readPngDimensions(candidateBuf);
          pngBuffer = candidateBuf;
          rendererUsed = tool.name;
          break;
        } catch (err) {
          errors.push(`${tool.name}: ${err.message}`);
        }
      } else {
        errors.push(`${tool.name} exited ${run.status}: ${(run.stderr || run.stdout || '').trim().slice(0, 180)}`);
      }
    }

    if (!pngBuffer) {
      throw new Error(`SVG rasterization failed across available tools (${errors.join('; ')})`);
    }

    assertPngWithinBounds(pngBuffer, { maxDimensionPx, maxImageBytes, label: 'SVG' });
    const stored = rasterCache.put(cacheKey, pngBuffer, {
      kind: 'svg-png',
      sourceSha256,
      background,
      renderer: rendererUsed,
      hasWoff2: grounded.hasWoff2,
      outlinedGlyphs: grounded.outlinedGlyphs,
    }, nowMs);
    return { ...stored, sourceSha256, background, renderer: rendererUsed, outlinedGlyphs: grounded.outlinedGlyphs };
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

/**
 * Parse 1-based page selection ("1-3,5" or [1,2,3]) and enforce page-count bounds.
 */
export function parsePageRange(spec, totalPages, { maxPages = DEFAULT_MAX_PAGES } = {}) {
  if (!Number.isInteger(totalPages) || totalPages < 1) {
    throw new Error(`PDF has invalid total page count (${totalPages})`);
  }
  let selected;
  if (spec === undefined || spec === null || spec === '') {
    if (totalPages > maxPages) {
      throw new Error(
        `PDF has ${totalPages} pages, which exceeds maxPages (${maxPages}). ` +
        `Pass an explicit page range such as --pages 1-${Math.min(5, maxPages)} or raise --max-pages.`,
      );
    }
    selected = Array.from({ length: totalPages }, (_, i) => i + 1);
  } else if (Array.isArray(spec)) {
    const out = new Set();
    for (const raw of spec) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid page number ${JSON.stringify(raw)} (pages are 1-based)`);
      out.add(n);
    }
    selected = [...out].sort((a, b) => a - b);
  } else {
    const out = new Set();
    for (const part of String(spec).split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const m = trimmed.match(/^(\d+)(?:-(\d+))?$/);
      if (!m) {
        throw new Error(`Invalid page range token ${JSON.stringify(trimmed)} (expected 1-based numbers or ranges like "1-3,5")`);
      }
      const lo = Number(m[1]);
      const hi = Number(m[2] || m[1]);
      if (lo < 1 || hi < lo) {
        throw new Error(`Invalid page range ${JSON.stringify(trimmed)} (start must be >= 1 and <= end)`);
      }
      for (let p = lo; p <= hi; p++) out.add(p);
    }
    selected = [...out].sort((a, b) => a - b);
  }

  if (!selected.length) {
    throw new Error('Page selection is empty; pass a 1-based page or range like "1-3"');
  }
  const outOfBounds = selected.filter(p => p > totalPages);
  if (outOfBounds.length) {
    throw new Error(
      `Requested page(s) ${outOfBounds.join(', ')} exceed PDF length (${totalPages} page${totalPages === 1 ? '' : 's'}).`,
    );
  }
  if (selected.length > maxPages) {
    throw new Error(
      `Requested ${selected.length} pages, which exceeds maxPages (${maxPages}). ` +
      'Request a smaller --pages window or increase --max-pages.',
    );
  }
  return selected;
}

export function inspectPdf(pdfPath) {
  const absPath = path.resolve(pdfPath);
  const raw = fs.readFileSync(absPath);
  if (raw.length < 5 || raw.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error(`Not a valid PDF file: ${path.basename(absPath)}`);
  }
  const sha256 = sha256Buffer(raw);

  const pdfinfoBin = resolveSystemBinary('pdfinfo');
  if (pdfinfoBin) {
    const run = spawnSync(pdfinfoBin, [absPath], { encoding: 'utf8', timeout: 15_000 });
    if (run.status === 0) {
      const mPages = run.stdout.match(/^Pages:\s+(\d+)/m);
      const mSize = run.stdout.match(/^Page size:\s+([0-9.]+)\s*x\s*([0-9.]+)\s*pts/m);
      if (mPages) {
        return {
          totalPages: Number(mPages[1]),
          widthPt: mSize ? Number(mSize[1]) : 612,
          heightPt: mSize ? Number(mSize[2]) : 792,
          sha256,
          bytes: raw.length,
        };
      }
    }
  }

  // Fallback page counter when pdfinfo is absent
  const latin = raw.toString('latin1');
  const pageHits = latin.match(/\/Type\s*\/Page\b(?!s)/g);
  if (pageHits && pageHits.length > 0) {
    return { totalPages: pageHits.length, widthPt: 612, heightPt: 792, sha256, bytes: raw.length };
  }
  throw new Error(`Could not determine page count of PDF ${path.basename(absPath)} (install poppler/pdfinfo)`);
}

export function extractBoundedPdfPageText(pdfPath, pageNumber, {
  maxChars = DEFAULT_TEXT_MAX_CHARS_PER_PAGE,
} = {}) {
  const pdftotextBin = resolveSystemBinary('pdftotext');
  if (!pdftotextBin) return { text: '', truncated: false, available: false };
  const run = spawnSync(
    pdftotextBin,
    ['-f', String(pageNumber), '-l', String(pageNumber), '-layout', '-nopgbrk', path.resolve(pdfPath), '-'],
    { encoding: 'utf8', timeout: 20_000, maxBuffer: 16 * 1024 * 1024 },
  );
  if (run.status !== 0) {
    return { text: '', truncated: false, available: true, error: (run.stderr || '').trim().slice(0, 160) };
  }
  const cleaned = String(run.stdout || '').replace(/\r\n/g, '\n').trimEnd();
  if (cleaned.length <= maxChars) {
    return { text: cleaned, truncated: false, available: true };
  }
  const omitted = cleaned.length - maxChars;
  return {
    text: `${cleaned.slice(0, maxChars)}\n[... truncated ${omitted} characters on page ${pageNumber} ...]`,
    truncated: true,
    omittedChars: omitted,
    available: true,
  };
}

export function rasterizePdfPageToPng(pdfPath, pageNumber, {
  pdfInfo = null,
  dpi = DEFAULT_DPI,
  scaleTo = null,
  crop = null,
  maxDimensionPx = DEFAULT_MAX_DIMENSION_PX,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  cache = null,
  cacheDir,
  ttlMs = DEFAULT_CACHE_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  const pdftocairoBin = resolveSystemBinary('pdftocairo');
  if (!pdftocairoBin) {
    throw new Error('pdftocairo not found on PATH; install Poppler (`brew install poppler` or `apt-get install poppler-utils`).');
  }
  const absPdf = path.resolve(pdfPath);
  const info = pdfInfo || inspectPdf(absPdf);
  const rasterCache = cache || createRasterCache({ cacheDir, ttlMs });

  const estW = Math.ceil((info.widthPt * dpi) / 72);
  const estH = Math.ceil((info.heightPt * dpi) / 72);
  let effectiveScaleTo = scaleTo != null ? Number(scaleTo) : null;
  if (effectiveScaleTo != null && (!Number.isFinite(effectiveScaleTo) || effectiveScaleTo < 1 || effectiveScaleTo > maxDimensionPx)) {
    throw new Error(`Invalid scaleTo (${scaleTo}): must be between 1 and maxDimensionPx (${maxDimensionPx})`);
  }
  if (!crop && effectiveScaleTo == null && Math.max(estW, estH) > maxDimensionPx) {
    effectiveScaleTo = maxDimensionPx;
  }

  let normalizedCrop = null;
  if (crop) {
    const { x = 0, y = 0, width, height } = crop;
    if (![x, y, width, height].every(Number.isFinite) || width < 1 || height < 1) {
      throw new Error(`Invalid PDF crop box ${JSON.stringify(crop)} (width and height must be >= 1px)`);
    }
    if (width > maxDimensionPx || height > maxDimensionPx) {
      throw new Error(`Requested crop ${width}x${height}px exceeds maxDimensionPx (${maxDimensionPx}px)`);
    }
    normalizedCrop = { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
  }

  const cacheKey = sha256Text(JSON.stringify({
    v: 1,
    kind: 'pdf-page-png',
    sourceSha256: info.sha256,
    pageNumber,
    dpi,
    scaleTo: effectiveScaleTo,
    crop: normalizedCrop,
    maxDimensionPx,
  }));

  const cached = rasterCache.get(cacheKey, nowMs);
  if (cached) {
    assertPngWithinBounds(cached.pngBuffer, { maxDimensionPx, maxImageBytes, label: `PDF page ${pageNumber}` });
    return { ...cached, pageNumber, sourceSha256: info.sha256 };
  }

  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pe-pdf-'));
  try {
    const outPrefix = path.join(scratchDir, 'page');
    const args = ['-png', '-r', String(dpi), '-f', String(pageNumber), '-l', String(pageNumber), '-singlefile'];
    if (effectiveScaleTo != null) {
      args.push('-scale-to', String(Math.round(effectiveScaleTo)));
    }
    if (normalizedCrop) {
      args.push(
        '-x', String(normalizedCrop.x),
        '-y', String(normalizedCrop.y),
        '-W', String(normalizedCrop.width),
        '-H', String(normalizedCrop.height),
      );
    }
    args.push(absPdf, outPrefix);

    const run = spawnSync(pdftocairoBin, args, { encoding: 'utf8', timeout: 45_000 });
    const outPng = `${outPrefix}.png`;
    if (run.status !== 0 || !fs.existsSync(outPng)) {
      throw new Error(
        `pdftocairo failed on page ${pageNumber} of ${path.basename(absPdf)} (exit ${run.status}): ` +
        `${(run.stderr || run.stdout || '').trim().slice(0, 220)}`,
      );
    }
    const pngBuffer = fs.readFileSync(outPng);
    assertPngWithinBounds(pngBuffer, { maxDimensionPx, maxImageBytes, label: `PDF page ${pageNumber}` });
    const stored = rasterCache.put(cacheKey, pngBuffer, {
      kind: 'pdf-page-png',
      sourceSha256: info.sha256,
      pageNumber,
      dpi,
    }, nowMs);
    return { ...stored, pageNumber, sourceSha256: info.sha256 };
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

/**
 * Normalize a standalone raster image (.png/.jpg/.jpeg/.webp/.gif) to a bounded PNG.
 */
export function normalizeRasterToPng(imagePath, {
  background = DEFAULT_BACKGROUND,
  maxDimensionPx = DEFAULT_MAX_DIMENSION_PX,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  cache = null,
  cacheDir,
  ttlMs = DEFAULT_CACHE_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  const absPath = path.resolve(imagePath);
  const raw = fs.readFileSync(absPath);
  const sourceSha256 = sha256Buffer(raw);
  const ext = path.extname(absPath).toLowerCase();
  const rasterCache = cache || createRasterCache({ cacheDir, ttlMs });

  if (ext === '.png') {
    const dims = assertPngWithinBounds(raw, { maxDimensionPx, maxImageBytes, label: path.basename(absPath) });
    const cacheKey = sha256Text(JSON.stringify({ v: 1, kind: 'raster-png-pass', sourceSha256, maxDimensionPx }));
    const cached = rasterCache.get(cacheKey, nowMs);
    if (cached) return { ...cached, sourceSha256 };
    return {
      ...rasterCache.put(cacheKey, raw, { kind: 'raster-png', sourceSha256 }, nowMs),
      ...dims,
      sourceSha256,
    };
  }

  const cacheKey = sha256Text(JSON.stringify({
    v: 1,
    kind: 'raster-to-png',
    sourceSha256,
    background,
    maxDimensionPx,
  }));
  const cached = rasterCache.get(cacheKey, nowMs);
  if (cached) {
    assertPngWithinBounds(cached.pngBuffer, { maxDimensionPx, maxImageBytes, label: path.basename(absPath) });
    return { ...cached, sourceSha256 };
  }

  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pe-img-'));
  try {
    const outPng = path.join(scratchDir, 'converted.png');
    const sipsBin = resolveSystemBinary('sips');
    const magickBin = resolveSystemBinary('magick');
    let ok = false;
    if (sipsBin) {
      const run = spawnSync(sipsBin, ['-s', 'format', 'png', absPath, '--out', outPng], { encoding: 'utf8', timeout: 20_000 });
      ok = run.status === 0 && fs.existsSync(outPng);
    }
    if (!ok && magickBin) {
      const run = spawnSync(
        magickBin,
        ['-background', background || '#ffffff', absPath, '-alpha', 'remove', '-alpha', 'off', outPng],
        { encoding: 'utf8', timeout: 20_000 },
      );
      ok = run.status === 0 && fs.existsSync(outPng);
    }
    if (!ok) {
      throw new Error(`Could not convert ${path.basename(absPath)} to PNG (requires sips or ImageMagick)`);
    }
    const pngBuffer = fs.readFileSync(outPng);
    assertPngWithinBounds(pngBuffer, { maxDimensionPx, maxImageBytes, label: path.basename(absPath) });
    const stored = rasterCache.put(cacheKey, pngBuffer, { kind: 'raster-to-png', sourceSha256 }, nowMs);
    return { ...stored, sourceSha256 };
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

/**
 * Export a PDF into the standard `export.md` + `assets/*.png` bundle format.
 */
export function exportPdfBundle(pdfPath, {
  outDir = null,
  pages,
  dpi = DEFAULT_DPI,
  scaleTo = null,
  crop = null,
  maxPages = DEFAULT_MAX_PAGES,
  maxDimensionPx = DEFAULT_MAX_DIMENSION_PX,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  maxCharsPerPage = DEFAULT_TEXT_MAX_CHARS_PER_PAGE,
  maxTotalChars = DEFAULT_TEXT_MAX_TOTAL_CHARS,
  includeSource = false,
  archivePath = null,
  cache = null,
  cacheDir,
  ttlMs = DEFAULT_CACHE_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  const absPdf = path.resolve(pdfPath);
  const info = inspectPdf(absPdf);
  const selectedPages = parsePageRange(pages, info.totalPages, { maxPages });
  const rasterCache = cache || createRasterCache({ cacheDir, ttlMs });

  const bundleDir = outDir ? path.resolve(outDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'paper-export-pdf-'));
  const assetsDir = path.join(bundleDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const assets = [];
  const mdSections = [
    `# ${path.basename(absPdf)}`,
    '',
    `- **Format:** PDF (${info.totalPages} page${info.totalPages === 1 ? '' : 's'}, ${info.widthPt}×${info.heightPt} pt)`,
    `- **Selected pages:** ${selectedPages.join(', ')}`,
    `- **SHA-256:** \`${info.sha256}\``,
    `- **DPI:** ${dpi}`,
    '',
  ];

  let totalTextChars = 0;
  for (const pageNumber of selectedPages) {
    const rendered = rasterizePdfPageToPng(absPdf, pageNumber, {
      pdfInfo: info,
      dpi,
      scaleTo,
      crop,
      maxDimensionPx,
      maxImageBytes,
      cache: rasterCache,
      nowMs,
    });
    const fileName = `page-${String(pageNumber).padStart(3, '0')}.png`;
    const relPath = `assets/${fileName}`;
    const absAsset = path.join(assetsDir, fileName);
    fs.writeFileSync(absAsset, rendered.pngBuffer);

    const remainingBudget = Math.max(0, maxTotalChars - totalTextChars);
    const pageBudget = Math.min(maxCharsPerPage, remainingBudget);
    const extracted = pageBudget > 0
      ? extractBoundedPdfPageText(absPdf, pageNumber, { maxChars: pageBudget })
      : { text: '[... omitted: total PDF text budget reached ...]', truncated: true, available: true };
    totalTextChars += extracted.text.length;

    assets.push({
      kind: 'pdf-page',
      pageNumber,
      relPath,
      absPath: absAsset,
      cachePath: rendered.pngPath,
      width: rendered.width,
      height: rendered.height,
      bytes: rendered.bytes,
      sha256: rendered.sha256,
      cacheHit: rendered.cacheHit,
      caption: `${path.basename(absPdf)} — Page ${pageNumber}/${info.totalPages}`,
    });

    mdSections.push(`## Page ${pageNumber} of ${info.totalPages}`);
    mdSections.push('');
    mdSections.push(`![Page ${pageNumber}](${relPath})`);
    mdSections.push('');
    if (extracted.text.trim()) {
      mdSections.push('```text');
      mdSections.push(extracted.text);
      mdSections.push('```');
      mdSections.push('');
    } else {
      mdSections.push('*(No extractable text layer on this page.)*');
      mdSections.push('');
    }
  }

  if (includeSource) {
    const sourceDir = path.join(bundleDir, 'source');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.copyFileSync(absPdf, path.join(sourceDir, path.basename(absPdf)));
  }

  const markdown = mdSections.join('\n').trimEnd() + '\n';
  const exportMdPath = path.join(bundleDir, 'export.md');
  fs.writeFileSync(exportMdPath, markdown, 'utf8');

  let archive = null;
  if (archivePath) {
    archive = zipDirectory(bundleDir, archivePath);
  }

  return {
    kind: 'pdf',
    sourcePath: absPdf,
    sourceSha256: info.sha256,
    totalPages: info.totalPages,
    selectedPages,
    bundleDir,
    exportMdPath,
    markdown,
    assets,
    archive,
  };
}

/**
 * Export a standalone `.svg` or raster image into the standard `export.md` + `assets/*.png` bundle format.
 */
export function exportImageBundle(filePath, {
  outDir = null,
  background = DEFAULT_BACKGROUND,
  dpi = DEFAULT_DPI,
  scale = 1,
  maxDimensionPx = DEFAULT_MAX_DIMENSION_PX,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  includeSource = false,
  archivePath = null,
  cache = null,
  cacheDir,
  ttlMs = DEFAULT_CACHE_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  const absFile = path.resolve(filePath);
  const ext = path.extname(absFile).toLowerCase();
  const isSvg = ext === '.svg';
  const rasterCache = cache || createRasterCache({ cacheDir, ttlMs });

  let svgGeom = null;
  let rendered;
  if (isSvg) {
    const svgText = fs.readFileSync(absFile, 'utf8');
    svgGeom = inspectSvgGeometry(svgText);
    rendered = rasterizeSvgToPng(absFile, {
      background,
      dpi,
      scale,
      maxDimensionPx,
      maxImageBytes,
      cache: rasterCache,
      nowMs,
    });
  } else {
    rendered = normalizeRasterToPng(absFile, {
      background,
      maxDimensionPx,
      maxImageBytes,
      cache: rasterCache,
      nowMs,
    });
  }

  const bundleDir = outDir ? path.resolve(outDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'paper-export-img-'));
  const assetsDir = path.join(bundleDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const safeStem = path.basename(absFile, ext).replace(/[^A-Za-z0-9._-]+/g, '-') || 'image';
  const assetName = `${safeStem}.png`;
  const relPath = `assets/${assetName}`;
  const absAsset = path.join(assetsDir, assetName);
  fs.writeFileSync(absAsset, rendered.pngBuffer);

  if (includeSource) {
    const sourceDir = path.join(bundleDir, 'source');
    fs.mkdirSync(sourceDir, { recursive: true });
    fs.copyFileSync(absFile, path.join(sourceDir, path.basename(absFile)));
  }

  const mdLines = [
    `# ${path.basename(absFile)}`,
    '',
    `- **Format:** ${isSvg ? `SVG${svgGeom?.hasWoff2 ? ' (embedded woff2 fonts)' : ''}` : ext.slice(1).toUpperCase()}`,
    `- **Rendered PNG:** \`${relPath}\` (${rendered.width}×${rendered.height} px, ${rendered.bytes} bytes${isSvg ? `, background \`${background}\`` : ''})`,
    `- **Source SHA-256:** \`${rendered.sourceSha256}\``,
    ...(svgGeom ? [`- **SVG viewBox:** \`${svgGeom.viewBox.x} ${svgGeom.viewBox.y} ${svgGeom.viewBox.width} ${svgGeom.viewBox.height}\``] : []),
    '',
    `![${path.basename(absFile)}](${relPath})`,
    '',
  ];
  const markdown = mdLines.join('\n');
  const exportMdPath = path.join(bundleDir, 'export.md');
  fs.writeFileSync(exportMdPath, markdown, 'utf8');

  let archive = null;
  if (archivePath) {
    archive = zipDirectory(bundleDir, archivePath);
  }

  const asset = {
    kind: isSvg ? 'svg' : 'raster',
    relPath,
    absPath: absAsset,
    cachePath: rendered.pngPath,
    width: rendered.width,
    height: rendered.height,
    bytes: rendered.bytes,
    sha256: rendered.sha256,
    cacheHit: rendered.cacheHit,
    caption: `${path.basename(absFile)} (${rendered.width}×${rendered.height} px)`,
  };

  return {
    kind: isSvg ? 'svg' : 'raster',
    sourcePath: absFile,
    sourceSha256: rendered.sourceSha256,
    bundleDir,
    exportMdPath,
    markdown,
    assets: [asset],
    archive,
  };
}
