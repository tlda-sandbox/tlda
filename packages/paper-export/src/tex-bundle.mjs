// Stage 2 TeX pipeline: project Stage 1 (`flattened.tex` + `source-map.json` +
// `macros.tex`) into a portable agent-readable `export.md` + `assets/*.png`
// bundle in exact reading order, preserving LaTeX math verbatim.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRasterCache,
  DEFAULT_BACKGROUND,
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_DPI,
  DEFAULT_MAX_DIMENSION_PX,
  DEFAULT_MAX_IMAGE_BYTES,
  normalizeRasterToPng,
  rasterizePdfPageToPng,
  rasterizeSvgToPng,
  resolveSystemBinary,
  sha256Text,
} from './rasterize.mjs';
import {
  flattenTex,
  lookupSourceLine,
  scanBalancedGroup,
  scanOptionalBracket,
  stripTexComment,
} from './tex-flatten.mjs';
import { zipDirectory } from './zip.mjs';

const DISPLAY_MATH_ENVS = new Set([
  'equation', 'equation*',
  'align', 'align*',
  'gather', 'gather*',
  'multline', 'multline*',
  'flalign', 'flalign*',
  'eqnarray', 'eqnarray*',
  'alignat', 'alignat*',
]);

const THEOREM_LABELS = new Map([
  ['theorem', 'Theorem'],
  ['thm', 'Theorem'],
  ['lemma', 'Lemma'],
  ['lem', 'Lemma'],
  ['proposition', 'Proposition'],
  ['prop', 'Proposition'],
  ['corollary', 'Corollary'],
  ['cor', 'Corollary'],
  ['definition', 'Definition'],
  ['defn', 'Definition'],
  ['assumption', 'Assumption'],
  ['assump', 'Assumption'],
  ['remark', 'Remark'],
  ['rem', 'Remark'],
  ['example', 'Example'],
  ['ex', 'Example'],
  ['claim', 'Claim'],
  ['conjecture', 'Conjecture'],
  ['fact', 'Fact'],
  ['condition', 'Condition'],
  ['proof', 'Proof'],
]);

const REGION_FALLBACK_ENVS = new Set([
  'tikzpicture',
  'pgfpicture',
  'algorithm',
  'algorithm*',
  'algorithm2e',
  'tabular',
  'tabular*',
  'tabularx',
  'longtable',
]);

const SECTION_LEVELS = new Map([
  ['part', 1],
  ['chapter', 1],
  ['section', 2],
  ['subsection', 3],
  ['subsubsection', 4],
  ['paragraph', 5],
  ['subparagraph', 6],
]);

function buildLineAtOffset(text) {
  const lines = text.split('\n');
  const offsets = [];
  let acc = 0;
  for (const l of lines) {
    offsets.push(acc);
    acc += l.length + 1;
  }
  return function lineOf(offset) {
    let lo = 0;
    let hi = offsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(1, hi + 1);
  };
}

function extractGraphicsPaths(preambleTex) {
  const dirs = [''];
  const idx = preambleTex.indexOf('\\graphicspath');
  if (idx < 0) return dirs;
  const outer = scanBalancedGroup(preambleTex, idx + '\\graphicspath'.length);
  if (!outer) return dirs;
  let pos = 0;
  while (pos < outer.content.length) {
    const g = scanBalancedGroup(outer.content, pos);
    if (!g) break;
    const clean = g.content.trim();
    if (clean) dirs.push(clean);
    pos = g.end;
  }
  return dirs;
}

function extractPreambleMetadata(flattenedTex) {
  const meta = { title: null, author: null, date: null };
  for (const field of ['title', 'author', 'date']) {
    const re = new RegExp(`\\\\${field}(?:\\[[^\\]]*\\])?\\s*\\{`);
    const m = re.exec(flattenedTex);
    if (!m) continue;
    const bracePos = flattenedTex.indexOf('{', m.index);
    const g = scanBalancedGroup(flattenedTex, bracePos);
    if (g) {
      meta[field] = formatInlineTexProse(g.content).replace(/\s*\n\s*/g, ' ').trim();
    }
  }
  return meta;
}

/**
 * Protect math and verbatim spans before converting lightweight TeX prose
 * commands (`\emph`, `\textbf`, `\texttt`, quotes, `~`) to Markdown, then
 * restore exact LaTeX math tokens untouched.
 */
export function formatInlineTexProse(texChunk) {
  const stash = [];
  const put = token => {
    const key = `\x00PE_SPAN_${stash.length}\x00`;
    stash.push(token);
    return key;
  };

  // Strip unescaped % comments first while keeping line structure
  let s = String(texChunk)
    .split('\n')
    .map(stripTexComment)
    .join('\n');

  // 1) Protect \verb<delim>...<delim>
  s = s.replace(/\\verb\*?([^A-Za-z0-9\s])([\s\S]*?)\1/g, (_, _d, code) => put(`\`${code}\``));

  // 2) Protect display math: $$...$$, \[...\], and display math environments
  s = s.replace(/\$\$([\s\S]*?)\$\$/g, m => put(m));
  s = s.replace(/\\\[([\s\S]*?)\\\]/g, (_, inner) => put(`$$\n${inner.trim()}\n$$`));
  s = s.replace(
    /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|flalign\*?|eqnarray\*?|alignat\*?)\}([\s\S]*?)\\end\{\1\}/g,
    m => put(`\n$$\n${m.trim()}\n$$\n`),
  );

  // 3) Protect inline math: \(...\) and $...$
  s = s.replace(/\\\(([\s\S]*?)\\\)/g, (_, inner) => put(`$${inner.trim()}$`));
  {
    let out = '';
    let i = 0;
    while (i < s.length) {
      if (s[i] === '\\' && i + 1 < s.length) {
        out += s.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (s[i] === '$') {
        let j = i + 1;
        while (j < s.length) {
          if (s[j] === '\\') { j += 2; continue; }
          if (s[j] === '$') break;
          j++;
        }
        if (j < s.length && s[j] === '$') {
          out += put(s.slice(i, j + 1));
          i = j + 1;
          continue;
        }
      }
      out += s[i++];
    }
    s = out;
  }

  // 4) Format simple nested inline prose commands (outside math)
  function replaceCmd(input, cmd, render) {
    let text = input;
    const needle = `\\${cmd}`;
    for (let pass = 0; pass < 4; pass++) {
      let idx = text.indexOf(needle);
      if (idx < 0) break;
      let built = '';
      let cursor = 0;
      let changed = false;
      while (idx >= 0) {
        const afterCmd = idx + needle.length;
        if (/[A-Za-z@]/.test(text[afterCmd] || '')) {
          built += text.slice(cursor, afterCmd);
          cursor = afterCmd;
          idx = text.indexOf(needle, cursor);
          continue;
        }
        let pos = afterCmd;
        const opt = scanOptionalBracket(text, pos);
        if (opt) pos = opt.end;
        const g = scanBalancedGroup(text, pos);
        if (!g) {
          built += text.slice(cursor, afterCmd);
          cursor = afterCmd;
          idx = text.indexOf(needle, cursor);
          continue;
        }
        built += text.slice(cursor, idx) + render(g.content, opt?.content ?? null);
        cursor = g.end;
        changed = true;
        idx = text.indexOf(needle, cursor);
      }
      built += text.slice(cursor);
      text = built;
      if (!changed) break;
    }
    return text;
  }

  s = replaceCmd(s, 'texttt', inner => put(`\`${inner}\``));
  s = replaceCmd(s, 'url', inner => put(`<${inner.trim()}>`));
  s = replaceCmd(s, 'href', (urlText, _opt) => urlText); // handled with 2-arg href below if present
  // 2-arg \href{url}{label}
  {
    let cursor = 0;
    let built = '';
    let idx = s.indexOf('\\href');
    while (idx >= 0) {
      const after = idx + 5;
      const g1 = scanBalancedGroup(s, after);
      const g2 = g1 ? scanBalancedGroup(s, g1.end) : null;
      if (g1 && g2) {
        built += s.slice(cursor, idx) + `[${g2.content}](${g1.content.trim()})`;
        cursor = g2.end;
      } else {
        built += s.slice(cursor, after);
        cursor = after;
      }
      idx = s.indexOf('\\href', cursor);
    }
    s = built + s.slice(cursor);
  }

  s = replaceCmd(s, 'textbf', inner => `**${inner}**`);
  s = replaceCmd(s, 'emph', inner => `*${inner}*`);
  s = replaceCmd(s, 'textit', inner => `*${inner}*`);
  s = replaceCmd(s, 'textsc', inner => inner);
  s = replaceCmd(s, 'textrm', inner => inner);
  s = replaceCmd(s, 'textsf', inner => inner);
  s = replaceCmd(s, 'footnote', inner => ` *(Footnote: ${inner.trim()})*`);
  s = replaceCmd(s, 'thanks', inner => ` *(${inner.trim()})*`);

  // Strip presentation-only spacing commands outside math while keeping citations & refs intact
  s = s
    .replace(/\\(?:noindent|centering|raggedright|raggedleft|maketitle|newpage|clearpage|pagebreak|bigskip|medskip|smallskip|hfill|vfill)\b\{?\s*\}?/g, '')
    .replace(/\\(?:vspace|hspace)\*?\s*\{[^}]*\}/g, ' ')
    .replace(/``/g, '\u201c')
    .replace(/''/g, '\u201d')
    .replace(/---/g, '\u2014')
    .replace(/--/g, '\u2013')
    .replace(/([^\\]|^)~/g, '$1 ')
    .replace(/\\&/g, '&')
    .replace(/\\%/g, '%')
    .replace(/\\_/g, '_')
    .replace(/\\#/g, '#')
    .replace(/\\\$/g, '$');

  // Restore exact math & code spans
  s = s.replace(/\x00PE_SPAN_(\d+)\x00/g, (_, idx) => stash[Number(idx)]);
  return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function resolveGraphicsFile(paperRoot, graphicsPaths, rawSpec) {
  const cleaned = String(rawSpec || '').trim().replace(/^\{|\}$/g, '');
  if (!cleaned) return null;
  const exts = path.extname(cleaned) ? [''] : ['', '.pdf', '.svg', '.png', '.jpg', '.jpeg', '.eps'];
  for (const dirPrefix of graphicsPaths) {
    for (const ext of exts) {
      const candidate = path.resolve(paperRoot, dirPrefix, cleaned + ext);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
  }
  return null;
}

function materializeFigureAsset({
  resolvedPath,
  assetSeq,
  assetsDir,
  dpi,
  background,
  maxDimensionPx,
  maxImageBytes,
  rasterCache,
  nowMs,
}) {
  const ext = path.extname(resolvedPath).toLowerCase();
  const safeStem = path.basename(resolvedPath, ext).replace(/[^A-Za-z0-9._-]+/g, '-') || 'figure';
  const assetFile = `${String(assetSeq).padStart(3, '0')}-fig-${safeStem}.png`;
  const relPath = `assets/${assetFile}`;
  const absAsset = path.join(assetsDir, assetFile);

  let rendered;
  if (ext === '.svg') {
    rendered = rasterizeSvgToPng(resolvedPath, {
      background,
      dpi,
      maxDimensionPx,
      maxImageBytes,
      cache: rasterCache,
      nowMs,
    });
  } else if (ext === '.pdf') {
    rendered = rasterizePdfPageToPng(resolvedPath, 1, {
      dpi,
      maxDimensionPx,
      maxImageBytes,
      cache: rasterCache,
      nowMs,
    });
  } else {
    rendered = normalizeRasterToPng(resolvedPath, {
      background,
      maxDimensionPx,
      maxImageBytes,
      cache: rasterCache,
      nowMs,
    });
  }

  fs.writeFileSync(absAsset, rendered.pngBuffer);
  return {
    kind: 'figure',
    sourceFile: resolvedPath,
    relPath,
    absPath: absAsset,
    cachePath: rendered.pngPath,
    width: rendered.width,
    height: rendered.height,
    bytes: rendered.bytes,
    sha256: rendered.sha256,
    cacheHit: rendered.cacheHit,
  };
}

/**
 * Best-effort region rasterizer for unsupported visual LaTeX constructs
 * (`tikzpicture`, `algorithm`, `tabular`, etc.) using local `pdflatex` +
 * `pdftocairo` (or `latex` + `dvisvgm` + SVG rasterizer). Degrades gracefully
 * without failing the export when local TeX packages or compilers are unavailable.
 */
function tryRasterizeTexRegion({
  snippetTex,
  envName,
  preambleTex,
  paperRoot,
  assetSeq,
  assetsDir,
  dpi,
  background,
  maxDimensionPx,
  maxImageBytes,
  rasterCache,
  nowMs,
}) {
  const pdflatexBin = resolveSystemBinary('pdflatex');
  const pdftocairoBin = resolveSystemBinary('pdftocairo');
  if (!pdflatexBin || !pdftocairoBin) return null;

  const cacheKey = sha256Text(JSON.stringify({
    v: 1,
    kind: 'tex-region-png',
    preambleSha: sha256Text(preambleTex),
    snippetTex,
    dpi,
    background,
    maxDimensionPx,
  }));

  const safeEnv = String(envName || 'region').replace(/[^A-Za-z0-9_-]+/g, '');
  const assetFile = `${String(assetSeq).padStart(3, '0')}-region-${safeEnv}.png`;
  const relPath = `assets/${assetFile}`;
  const absAsset = path.join(assetsDir, assetFile);

  const cached = rasterCache.get(cacheKey, nowMs);
  if (cached) {
    fs.writeFileSync(absAsset, cached.pngBuffer);
    return {
      kind: 'region',
      envName,
      relPath,
      absPath: absAsset,
      cachePath: cached.pngPath,
      width: cached.width,
      height: cached.height,
      bytes: cached.bytes,
      sha256: cached.sha256,
      cacheHit: true,
    };
  }

  // Extract safe \usepackage / macro lines from preamble without \documentclass or geometry overrides
  const preambleLines = preambleTex
    .split('\n')
    .filter(line => {
      const t = stripTexComment(line).trim();
      if (!t) return false;
      if (/^\\documentclass\b/.test(t)) return false;
      if (/^\\usepackage(?:\[[^\]]*\])?\{(?:geometry|fullpage|hyperref|xr|xr-hyper)\}/.test(t)) return false;
      if (/^\\(?:externaldocument|bibliography|bibliographystyle)\b/.test(t)) return false;
      return true;
    })
    .join('\n');

  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pe-region-'));
  try {
    const docTex = [
      '\\documentclass[preview,border=4pt]{standalone}',
      preambleLines,
      '\\begin{document}',
      snippetTex,
      '\\end{document}',
      '',
    ].join('\n');
    const texFile = path.join(scratchDir, 'region.tex');
    fs.writeFileSync(texFile, docTex, 'utf8');

    const env = {
      ...process.env,
      TEXINPUTS: `${paperRoot}${path.delimiter}${process.env.TEXINPUTS || ''}`,
    };
    const compile = spawnSync(
      pdflatexBin,
      ['-interaction=nonstopmode', '-halt-on-error', 'region.tex'],
      { cwd: scratchDir, env, encoding: 'utf8', timeout: 30_000 },
    );
    const pdfOut = path.join(scratchDir, 'region.pdf');
    if (compile.status !== 0 || !fs.existsSync(pdfOut)) {
      return null;
    }
    const rendered = rasterizePdfPageToPng(pdfOut, 1, {
      dpi,
      maxDimensionPx,
      maxImageBytes,
      cache: rasterCache,
      nowMs,
    });
    const stored = rasterCache.put(cacheKey, rendered.pngBuffer, { kind: 'tex-region-png', envName }, nowMs);
    fs.writeFileSync(absAsset, stored.pngBuffer);
    return {
      kind: 'region',
      envName,
      relPath,
      absPath: absAsset,
      cachePath: stored.pngPath,
      width: stored.width,
      height: stored.height,
      bytes: stored.bytes,
      sha256: stored.sha256,
      cacheHit: false,
    };
  } catch {
    return null;
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

function renderListEnvironment(envName, bodyTex) {
  const clean = bodyTex
    .split('\n')
    .map(stripTexComment)
    .join('\n');
  const parts = [];
  const itemRe = /\\item(?:\s*\[([^\]]*)\])?/g;
  const matches = [...clean.matchAll(itemRe)];
  if (!matches.length) return formatInlineTexProse(clean);

  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : clean.length;
    const optLabel = matches[i][1] ? formatInlineTexProse(matches[i][1]) : null;
    const itemBody = formatInlineTexProse(clean.slice(start, end)).replace(/\n+/g, ' ').trim();
    if (envName === 'enumerate') {
      parts.push(`${i + 1}. ${optLabel ? `**${optLabel}** ` : ''}${itemBody}`);
    } else if (envName === 'description' && optLabel) {
      parts.push(`- **${optLabel}:** ${itemBody}`);
    } else {
      parts.push(`- ${optLabel ? `${optLabel} ` : ''}${itemBody}`);
    }
  }
  return parts.join('\n');
}

function findMatchingEnvEnd(str, beginEndOffset, envName) {
  const esc = envName.replace(/\*/g, '\\*');
  const tokenRe = new RegExp(`\\\\(begin|end)\\{${esc}\\}`, 'g');
  tokenRe.lastIndex = beginEndOffset;
  let depth = 1;
  let m;
  while ((m = tokenRe.exec(str)) !== null) {
    if (m[1] === 'begin') depth++;
    else depth--;
    if (depth === 0) {
      return { innerEnd: m.index, outerEnd: m.index + m[0].length };
    }
  }
  return null;
}

/**
 * Stage 2 entry point: build a complete portable `export.md` + `assets/*.png`
 * bundle (plus Stage 1 `flattened.tex`, `macros.tex`, `source-map.json`,
 * optional `source/`, and optional `.zip` archive).
 */
export function exportTexBundle(entryTexPath, {
  outDir = null,
  rootDir = null,
  stage1 = null,
  expandMacros = true,
  preferDeMacro = true,
  rasterizeRegions = true,
  includeSource = false,
  archivePath = null,
  dpi = DEFAULT_DPI,
  background = DEFAULT_BACKGROUND,
  maxDimensionPx = DEFAULT_MAX_DIMENSION_PX,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  cache = null,
  cacheDir,
  ttlMs = DEFAULT_CACHE_TTL_MS,
  nowMs = Date.now(),
} = {}) {
  const bundleDir = outDir ? path.resolve(outDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'paper-export-tex-'));
  const assetsDir = path.join(bundleDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const s1 = stage1 || flattenTex(entryTexPath, {
    outDir: bundleDir,
    rootDir,
    expandMacros,
    preferDeMacro,
  });

  // Always ensure Stage 1 artifacts exist in bundleDir
  const flattenedPath = path.join(bundleDir, 'flattened.tex');
  const sourceMapPath = path.join(bundleDir, 'source-map.json');
  const macrosPath = path.join(bundleDir, 'macros.tex');
  if (!fs.existsSync(flattenedPath)) fs.writeFileSync(flattenedPath, s1.flattenedTex, 'utf8');
  if (!fs.existsSync(sourceMapPath)) fs.writeFileSync(sourceMapPath, JSON.stringify(s1.sourceMap, null, 2) + '\n', 'utf8');
  if (!fs.existsSync(macrosPath)) fs.writeFileSync(macrosPath, s1.macrosTex, 'utf8');

  const rasterCache = cache || createRasterCache({ cacheDir, ttlMs });
  const tex = s1.flattenedTex;
  const lineAtOffset = buildLineAtOffset(tex);
  const provCommentAt = offset => {
    const loc = lookupSourceLine(s1.sourceMap, lineAtOffset(offset));
    return loc ? `<!-- source: ${loc.file}:${loc.line} -->` : '';
  };

  const beginDocMatch = tex.match(/\\begin\{document\}/);
  const endDocIdx = tex.lastIndexOf('\\end{document}');
  const preambleTex = beginDocMatch ? tex.slice(0, beginDocMatch.index) : '';
  const bodyStartOffset = beginDocMatch ? beginDocMatch.index + beginDocMatch[0].length : 0;
  const bodyEndOffset = endDocIdx >= 0 ? endDocIdx : tex.length;
  const bodyTex = tex.slice(bodyStartOffset, bodyEndOffset);

  const graphicsPaths = extractGraphicsPaths(preambleTex);
  const meta = extractPreambleMetadata(preambleTex + '\n' + bodyTex.slice(0, 4000));

  const assets = [];
  let assetSeq = 0;
  const referencedFigureFiles = new Set();

  const mdBlocks = [];
  const docTitle = meta.title || path.basename(s1.entryPath, '.tex');
  mdBlocks.push(`# ${docTitle}`);
  const metaBullets = [];
  if (meta.author) metaBullets.push(`- **Authors:** ${meta.author}`);
  if (meta.date) metaBullets.push(`- **Date:** ${meta.date}`);
  metaBullets.push(`- **Entry TeX:** \`${s1.entryRel}\``);
  metaBullets.push(`- **Stage 1 Artifacts:** \`flattened.tex\`, \`macros.tex\`, \`source-map.json\``);
  metaBullets.push(
    `- **Author Macros:** ${s1.eligibleMacros.length} expanded in body, ${s1.preservedMacros.length} preserved verbatim in \`macros.tex\``,
  );
  mdBlocks.push(metaBullets.join('\n'));

  if (s1.preservedMacros.length > 0) {
    const previewDefs = s1.preservedMacros
      .slice(0, 25)
      .map(r => `% ${r.provenance.file}:${r.provenance.line}\n${r.rawDefinition}`)
      .join('\n');
    const moreNote = s1.preservedMacros.length > 25
      ? `\n% ... (${s1.preservedMacros.length - 25} more definitions in macros.tex)`
      : '';
    mdBlocks.push(
      `### Preserved Macro Definitions (\`macros.tex\`)\n\n\`\`\`latex\n${previewDefs}${moreNote}\n\`\`\``,
    );
  }

  function emitGraphicsTag(rawPath, captionText, labelText, absOffset) {
    const resolved = resolveGraphicsFile(s1.paperRoot, graphicsPaths, rawPath);
    const prov = provCommentAt(absOffset);
    if (!resolved) {
      return `${prov ? `${prov}\n` : ''}> **[Missing figure source: \`${rawPath}\`]**${captionText ? ` — ${captionText}` : ''}`;
    }
    referencedFigureFiles.add(resolved);
    assetSeq++;
    try {
      const asset = materializeFigureAsset({
        resolvedPath: resolved,
        assetSeq,
        assetsDir,
        dpi,
        background,
        maxDimensionPx,
        maxImageBytes,
        rasterCache,
        nowMs,
      });
      const cap = captionText || path.basename(resolved);
      assets.push({ ...asset, caption: cap, label: labelText || null });
      const lines = [];
      if (prov) lines.push(prov);
      lines.push(`![${cap.replace(/[\[\]]/g, '')}](${asset.relPath})`);
      if (captionText || labelText) {
        lines.push(`*Figure${labelText ? ` (\`${labelText}\`)` : ''}:* ${captionText || path.basename(resolved)}`);
      }
      return lines.join('\n\n');
    } catch (err) {
      return `${prov ? `${prov}\n` : ''}> **[Figure rasterization failed for \`${rawPath}\`: ${err.message}]**`;
    }
  }

  function processFigureBody(figTex, absOffset) {
    let captionText = null;
    const capIdx = figTex.indexOf('\\caption');
    if (capIdx >= 0) {
      let pos = capIdx + '\\caption'.length;
      if (figTex[pos] === '*') pos++;
      const opt = scanOptionalBracket(figTex, pos);
      if (opt) pos = opt.end;
      const g = scanBalancedGroup(figTex, pos);
      if (g) captionText = formatInlineTexProse(g.content).replace(/\s+/g, ' ').trim();
    }
    const labelMatch = figTex.match(/\\label\{([^}]+)\}/);
    const labelText = labelMatch ? labelMatch[1].trim() : null;

    const pieces = [];
    // Check if figure contains a tikzpicture
    const tikzBegin = figTex.match(/\\begin\{(tikzpicture|pgfpicture)\}/);
    if (tikzBegin) {
      const matchEnd = findMatchingEnvEnd(figTex, tikzBegin.index + tikzBegin[0].length, tikzBegin[1]);
      if (matchEnd) {
        const snippet = figTex.slice(tikzBegin.index, matchEnd.outerEnd);
        pieces.push(processUnsupportedRegion(tikzBegin[1], snippet, absOffset + tikzBegin.index, captionText, labelText));
      }
    }

    const igRe = /\\includegraphics(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g;
    let m;
    let count = 0;
    while ((m = igRe.exec(figTex)) !== null) {
      count++;
      const subCap = count === 1 ? captionText : (captionText ? `${captionText} (panel ${count})` : null);
      pieces.push(emitGraphicsTag(m[1], subCap, count === 1 ? labelText : null, absOffset + m.index));
    }

    if (!pieces.length) {
      const prov = provCommentAt(absOffset);
      pieces.push(`${prov ? `${prov}\n` : ''}\`\`\`latex\n${figTex.trim()}\n\`\`\``);
    }
    return pieces.join('\n\n');
  }

  function processUnsupportedRegion(envName, fullEnvTex, absOffset, captionText = null, labelText = null) {
    const prov = provCommentAt(absOffset);
    const out = [];
    if (prov) out.push(prov);
    if (rasterizeRegions) {
      assetSeq++;
      const asset = tryRasterizeTexRegion({
        snippetTex: fullEnvTex,
        envName,
        preambleTex,
        paperRoot: s1.paperRoot,
        assetSeq,
        assetsDir,
        dpi,
        background,
        maxDimensionPx,
        maxImageBytes,
        rasterCache,
        nowMs,
      });
      if (asset) {
        const cap = captionText || `Rendered ${envName}${labelText ? ` (${labelText})` : ''}`;
        assets.push({ ...asset, caption: cap, label: labelText || null });
        out.push(`![${cap.replace(/[\[\]]/g, '')}](${asset.relPath})`);
      } else {
        assetSeq--;
        out.push(`*(Rendered preview unavailable for \`${envName}\`; exact LaTeX source preserved below.)*`);
      }
    }
    if (captionText || labelText) {
      out.push(`*${captionText || envName}${labelText ? ` (\`${labelText}\`)` : ''}*`);
    }
    out.push(`\`\`\`latex\n${fullEnvTex.trim()}\n\`\`\``);
    return out.join('\n\n');
  }

  function flushProseSegment(segmentTex, segBaseOffset) {
    // Walk section headings and standalone \includegraphics inside prose segment
    const tokenRe = /\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph)(\*?)\s*(?:\[[^\]]*\])?\s*\{|\\includegraphics(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/g;
    let cursor = 0;
    let m;

    const pushParagraphs = (rawChunk, chunkOffset) => {
      const formatted = formatInlineTexProse(rawChunk);
      if (!formatted) return;
      const paras = formatted.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
      for (const p of paras) {
        // Skip bare preamble-like leftover commands such as \bibliographystyle{...}
        if (/^\\(?:bibliographystyle|bibliography)\{[^}]+\}$/.test(p)) continue;
        mdBlocks.push(p);
      }
    };

    while ((m = tokenRe.exec(segmentTex)) !== null) {
      if (m.index > cursor) {
        pushParagraphs(segmentTex.slice(cursor, m.index), segBaseOffset + cursor);
      }
      if (m[1]) {
        const secKind = m[1];
        const level = SECTION_LEVELS.get(secKind) || 2;
        const bracePos = segmentTex.indexOf('{', m.index + m[1].length + 1);
        const g = scanBalancedGroup(segmentTex, bracePos);
        if (!g) {
          cursor = m.index + m[0].length;
          tokenRe.lastIndex = cursor;
          continue;
        }
        let afterPos = g.end;
        let secLabel = null;
        const afterSlice = segmentTex.slice(afterPos, afterPos + 120);
        const lm = afterSlice.match(/^\s*\\label\{([^}]+)\}/);
        if (lm) {
          secLabel = lm[1].trim();
          afterPos += lm[0].length;
        }
        const headingTitle = formatInlineTexProse(g.content).replace(/\s+/g, ' ').trim();
        const prov = provCommentAt(segBaseOffset + m.index);
        const hashes = '#'.repeat(level);
        mdBlocks.push(
          `${prov ? `${prov}\n` : ''}${hashes} ${headingTitle}${secLabel ? ` {#${secLabel}}` : ''}`,
        );
        cursor = afterPos;
        tokenRe.lastIndex = cursor;
      } else if (m[3]) {
        mdBlocks.push(emitGraphicsTag(m[3], null, null, segBaseOffset + m.index));
        cursor = m.index + m[0].length;
        tokenRe.lastIndex = cursor;
      }
    }
    if (cursor < segmentTex.length) {
      pushParagraphs(segmentTex.slice(cursor), segBaseOffset + cursor);
    }
  }

  // Sequential top-level walk over document body environments in exact reading order
  const beginEnvRe = /\\begin\{([A-Za-z0-9*]+)\}/g;
  let cursor = 0;
  let bm;
  while ((bm = beginEnvRe.exec(bodyTex)) !== null) {
    // Ignore \begin{...} inside a % comment line
    const lineStart = bodyTex.lastIndexOf('\n', bm.index) + 1;
    const prefixOnLine = bodyTex.slice(lineStart, bm.index);
    if (stripTexComment(prefixOnLine) !== prefixOnLine) {
      continue;
    }

    const envName = bm[1];
    const absEnvStart = bodyStartOffset + bm.index;

    // Recognize environments we structure explicitly; let inline/unknown wrappers flow through prose
    const isDisplayMath = DISPLAY_MATH_ENVS.has(envName);
    const isFigure = envName === 'figure' || envName === 'figure*' || envName === 'wrapfigure';
    const isTableFloat = envName === 'table' || envName === 'table*';
    const isRegion = REGION_FALLBACK_ENVS.has(envName);
    const isTheorem = THEOREM_LABELS.has(envName.replace(/\*$/, '').toLowerCase());
    const isAbstract = envName === 'abstract';
    const isList = envName === 'itemize' || envName === 'enumerate' || envName === 'description';
    const isBib = envName === 'thebibliography';

    if (!isDisplayMath && !isFigure && !isTableFloat && !isRegion && !isTheorem && !isAbstract && !isList && !isBib) {
      continue;
    }

    if (bm.index > cursor) {
      flushProseSegment(bodyTex.slice(cursor, bm.index), bodyStartOffset + cursor);
    }

    const matchEnd = findMatchingEnvEnd(bodyTex, bm.index + bm[0].length, envName);
    if (!matchEnd) {
      cursor = bm.index + bm[0].length;
      beginEnvRe.lastIndex = cursor;
      continue;
    }

    const innerRaw = bodyTex.slice(bm.index + bm[0].length, matchEnd.innerEnd);
    const fullEnvRaw = bodyTex.slice(bm.index, matchEnd.outerEnd);

    if (isDisplayMath) {
      const prov = provCommentAt(absEnvStart);
      mdBlocks.push(`${prov ? `${prov}\n` : ''}$$\n${fullEnvRaw.trim()}\n$$`);
    } else if (isAbstract) {
      const prov = provCommentAt(absEnvStart);
      mdBlocks.push(`${prov ? `${prov}\n` : ''}## Abstract\n\n${formatInlineTexProse(innerRaw)}`);
    } else if (isFigure) {
      mdBlocks.push(processFigureBody(innerRaw, absEnvStart));
    } else if (isTableFloat) {
      let captionText = null;
      const capIdx = innerRaw.indexOf('\\caption');
      if (capIdx >= 0) {
        let pos = capIdx + '\\caption'.length;
        if (innerRaw[pos] === '*') pos++;
        const opt = scanOptionalBracket(innerRaw, pos);
        if (opt) pos = opt.end;
        const g = scanBalancedGroup(innerRaw, pos);
        if (g) captionText = formatInlineTexProse(g.content).replace(/\s+/g, ' ').trim();
      }
      const lm = innerRaw.match(/\\label\{([^}]+)\}/);
      mdBlocks.push(processUnsupportedRegion(envName, fullEnvRaw, absEnvStart, captionText, lm ? lm[1].trim() : null));
    } else if (isRegion) {
      mdBlocks.push(processUnsupportedRegion(envName, fullEnvRaw, absEnvStart));
    } else if (isTheorem) {
      const baseKey = envName.replace(/\*$/, '').toLowerCase();
      const thmTitleLabel = THEOREM_LABELS.get(baseKey) || envName;
      let rest = innerRaw;
      let optName = null;
      const opt = scanOptionalBracket(rest, 0);
      if (opt) {
        optName = formatInlineTexProse(opt.content).trim();
        rest = rest.slice(opt.end);
      }
      let thmLabel = null;
      const lm = rest.match(/^\s*\\label\{([^}]+)\}/);
      if (lm) {
        thmLabel = lm[1].trim();
        rest = rest.slice(lm[0].length);
      }
      const prov = provCommentAt(absEnvStart);
      const qualifiers = [
        ...(optName ? [optName] : []),
        ...(thmLabel ? [`\`${thmLabel}\``] : []),
      ].join(', ');
      const header = baseKey === 'proof'
        ? `*${optName || 'Proof'}.*`
        : `**${thmTitleLabel}${qualifiers ? ` (${qualifiers})` : ''}.**`;
      const bodyFormatted = formatInlineTexProse(rest);
      const qed = baseKey === 'proof' ? ' $\\square$' : '';
      mdBlocks.push(`${prov ? `${prov}\n` : ''}${header} ${bodyFormatted}${qed}`);
    } else if (isList) {
      mdBlocks.push(renderListEnvironment(envName, innerRaw));
    } else if (isBib) {
      const prov = provCommentAt(absEnvStart);
      const bibItems = [];
      const bibRe = /\\bibitem(?:\[([^\]]*)\])?\{([^}]+)\}/g;
      const bMatches = [...innerRaw.matchAll(bibRe)];
      for (let i = 0; i < bMatches.length; i++) {
        const start = bMatches[i].index + bMatches[i][0].length;
        const end = i + 1 < bMatches.length ? bMatches[i + 1].index : innerRaw.length;
        const key = bMatches[i][2].trim();
        const citeLabel = bMatches[i][1] ? formatInlineTexProse(bMatches[i][1]).trim() : key;
        const entryText = formatInlineTexProse(innerRaw.slice(start, end)).replace(/\s+/g, ' ').trim();
        bibItems.push(`- **[${citeLabel}]** (\`${key}\`): ${entryText}`);
      }
      if (bibItems.length) {
        mdBlocks.push(`${prov ? `${prov}\n` : ''}## References\n\n${bibItems.join('\n')}`);
      }
    }

    cursor = matchEnd.outerEnd;
    beginEnvRe.lastIndex = cursor;
  }

  if (cursor < bodyTex.length) {
    flushProseSegment(bodyTex.slice(cursor), bodyStartOffset + cursor);
  }

  if (includeSource) {
    const sourceRoot = path.join(bundleDir, 'source');
    for (const sf of s1.sourceFiles) {
      const srcAbs = path.join(s1.paperRoot, sf.rel);
      const dstAbs = path.join(sourceRoot, sf.rel);
      if (dstAbs.startsWith(sourceRoot + path.sep) && fs.existsSync(srcAbs)) {
        fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
        fs.copyFileSync(srcAbs, dstAbs);
      }
    }
    for (const figAbs of referencedFigureFiles) {
      const rel = path.relative(s1.paperRoot, figAbs);
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
        const dstAbs = path.join(sourceRoot, rel);
        fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
        fs.copyFileSync(figAbs, dstAbs);
      }
    }
  }

  const markdown = mdBlocks.filter(Boolean).join('\n\n').trimEnd() + '\n';
  const exportMdPath = path.join(bundleDir, 'export.md');
  fs.writeFileSync(exportMdPath, markdown, 'utf8');

  let archive = null;
  if (archivePath) {
    archive = zipDirectory(bundleDir, archivePath);
  }

  return {
    kind: 'tex',
    sourcePath: s1.entryPath,
    paperRoot: s1.paperRoot,
    bundleDir,
    exportMdPath,
    flattenedPath,
    macrosPath,
    sourceMapPath,
    markdown,
    assets,
    stage1: s1,
    archive,
  };
}
