import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../bin/paper-export.mjs';
import {
  createRasterCache,
  exportArtifact,
  exportImageBundle,
  exportPdfBundle,
  exportTexBundle,
  flattenTex,
  lookupSourceLine,
  parsePageRange,
  rasterizeSvgToPng,
  readPngDimensions,
  resolveSystemBinary,
  sha256Buffer,
} from '../src/index.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSyntheticPaperFixture(rootDir) {
  fs.mkdirSync(path.join(rootDir, 'preambles'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'sections'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'figs'), { recursive: true });

  const mathPreamble = [
    '% Synthetic math preamble',
    '\\newcommand{\\E}{\\mathbb{E}}',
    '\\newcommand{\\norm}[1]{\\left\\|#1\\right\\|}',
    '\\DeclareMathOperator{\\Var}{Var}',
    '\\DeclareMathOperator*{\\argmin}{arg\\,min}',
    '\\newcommand{\\todo}[1]{}',
    '\\newcommand{\\est}[2][\\hat]{#1{\\theta}_{#2}}',
    '\\DeclareMathOperator{\\tr}{tr}',
    '\\let\\trace\\tr',
    '\\renewcommand{\\arraystretch}{1.2}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(rootDir, 'preambles/math.tex'), mathPreamble, 'utf8');

  const plotSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" width="120pt" height="80pt">',
    '  <line x1="10" y1="70" x2="110" y2="15" stroke="#111111" stroke-width="4"/>',
    '  <circle cx="60" cy="42" r="8" fill="#1a1a1a"/>',
    '</svg>',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(rootDir, 'figs/overview-plot.svg'), plotSvg, 'utf8');

  const secondSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60">',
    '  <rect x="12" y="10" width="76" height="40" fill="none" stroke="#222222" stroke-width="3"/>',
    '</svg>',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(rootDir, 'figs/diagnostic.svg'), secondSvg, 'utf8');

  const introTex = [
    '\\section{Introduction}\\label{sec:intro}',
    'We study synthetic estimation of $\\E[Y_i(1) - Y_i(0)]$ with penalty $\\norm{w}_2^2$.',
    '',
    '\\begin{figure}[ht]',
    '  \\centering',
    '  \\includegraphics[width=0.7\\textwidth]{overview-plot}',
    '  \\caption{Synthetic treatment effect trajectory.}',
    '  \\label{fig:overview}',
    '\\end{figure}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(rootDir, 'sections/intro.tex'), introTex, 'utf8');

  const theoryTex = [
    '\\section{Main Guarantee}\\label{sec:theory}',
    '\\begin{theorem}[Synthetic Variance Bound]\\label{thm:bound}',
    'For any weight vector $w$, $\\Var(\\hat{\\tau}_w) \\le \\norm{w}_2^2 \\sigma^2$,',
    'and the optional estimator $\\est{n}$ satisfies $\\trace(\\Sigma) = \\tr(\\Sigma)$.',
    '\\end{theorem}',
    '',
    '\\begin{proof}',
    'Choose $w^* \\in \\argmin_{w} \\norm{w}_2^2$ and apply Cauchy--Schwarz.',
    '\\end{proof}',
    '',
    '\\begin{align}\\label{eq:obj}',
    '  w^* &= \\argmin_{w \\in \\Delta_n} \\left\\{ \\norm{X^\\top w - \\bar{X}}_2^2 + \\lambda \\Var(w^\\top Y) \\right\\}.',
    '\\end{align}',
    '',
    '\\begin{tabular}{lc}',
    '  \\hline',
    '  Estimator & Rate \\\\',
    '  \\hline',
    '  Balanced & $n^{-1/2}$ \\\\',
    '  \\hline',
    '\\end{tabular}',
    '',
    '\\begin{figure}[ht]',
    '  \\includegraphics{diagnostic.svg}',
    '  \\caption{Second figure in reading order.}',
    '  \\label{fig:diag}',
    '\\end{figure}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(rootDir, 'sections/theory.tex'), theoryTex, 'utf8');

  const bblTex = [
    '\\begin{thebibliography}{1}',
    '\\bibitem[Synthetic(2026)]{syn2026} Synthetic Author. \\emph{Balanced Weights}. Journal of Tests, 2026.',
    '\\end{thebibliography}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(rootDir, 'main.bbl'), bblTex, 'utf8');

  const mainTex = [
    '\\documentclass[11pt]{article}',
    '\\usepackage{amsmath,amssymb,amsthm,graphicx}',
    '\\newtheorem{theorem}{Theorem}',
    '\\graphicspath{{figs/}}',
    '\\input{preambles/math}',
    '\\title{Synthetic Paper Export Fixture}',
    '\\author{Test Suite}',
    '\\date{2026}',
    '\\begin{document}',
    '\\maketitle',
    '\\begin{abstract}',
    'This abstract checks $\\E[X_i]$ and preserves \\cite{syn2026}.',
    '\\end{abstract}',
    '\\todo{hidden note}',
    '\\input{sections/intro}',
    '\\include{sections/theory}',
    '\\bibliography{refs}',
    '\\end{document}',
    '',
  ].join('\n');
  const mainPath = path.join(rootDir, 'main.tex');
  fs.writeFileSync(mainPath, mainTex, 'utf8');
  return mainPath;
}

test('Stage 1 flattenTex inlines multi-file TeX, expands safe author macros, guards edge cases, and maps file:line provenance without touching originals', t => {
  const dir = makeTempDir('pe-test-s1-');
  const outDir = makeTempDir('pe-test-s1-out-');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  const mainPath = createSyntheticPaperFixture(dir);
  const beforeHashes = new Map();
  for (const rel of ['main.tex', 'preambles/math.tex', 'sections/intro.tex', 'sections/theory.tex', 'figs/overview-plot.svg']) {
    beforeHashes.set(rel, sha256Buffer(fs.readFileSync(path.join(dir, rel))));
  }

  const s1 = flattenTex(mainPath, { outDir });
  assert.ok(fs.existsSync(s1.flattenedPath));
  assert.ok(fs.existsSync(s1.macrosPath));
  assert.ok(fs.existsSync(s1.sourceMapPath));

  // Verify authored files are completely untouched
  for (const [rel, sha] of beforeHashes.entries()) {
    assert.equal(sha256Buffer(fs.readFileSync(path.join(dir, rel))), sha, `authored file ${rel} must not be mutated`);
  }

  // Body author macros expanded cleanly while standard LaTeX math and guarded macros remain valid
  const docBody = s1.flattenedTex.slice(s1.flattenedTex.indexOf('\\begin{document}'));
  assert.match(docBody, /\\mathbb\{E\}\[Y_i\(1\) - Y_i\(0\)\]/);
  assert.match(docBody, /\\left\\\|w\\right\\\|_2\^2/);
  assert.match(docBody, /\\operatorname\{Var\}/);
  assert.match(docBody, /\\operatorname\*\{arg\\,min\}/);
  assert.doesNotMatch(docBody, /\\E\[/);
  assert.doesNotMatch(docBody, /\\norm\{/);

  // Guarded definitions must NOT corrupt preamble \let or optional-arg calls
  assert.match(s1.flattenedTex, /\\let\\trace\\tr\b/);
  assert.match(docBody, /\\est\{n\}/, 'optional-default-arg macro stays intact and documented in macros.tex');
  assert.match(docBody, /\\todo\{hidden note\}/, 'empty-body macro does not crash Python 3 de-macro');

  // macros.tex records verbatim definitions and exact file:line provenance
  assert.match(s1.macrosTex, /% source: preambles\/math\.tex:2 \[expanded in flattened\.tex\]/);
  assert.match(s1.macrosTex, /\\newcommand\{\\E\}\{\\mathbb\{E\}\}/);
  assert.match(s1.macrosTex, /% source: preambles\/math\.tex:6 \[preserved \(empty-body\)\]/);
  assert.match(s1.macrosTex, /% source: preambles\/math\.tex:7 \[preserved \(optional-default-arg\)\]/);
  assert.match(s1.macrosTex, /% source: preambles\/math\.tex:8 \[preserved \(let-coupled\)\]/);

  // source-map.json maps lines back to exact included files & line numbers
  const flatLines = s1.flattenedTex.split('\n');
  const thmFlatIdx = flatLines.findIndex(l => l.includes('\\begin{theorem}[Synthetic Variance Bound]'));
  assert.ok(thmFlatIdx >= 0, 'theorem line exists in flattened.tex');
  assert.deepEqual(lookupSourceLine(s1.sourceMap, thmFlatIdx + 1), {
    file: 'sections/theory.tex',
    line: 2,
  });

  // Pure-JS macro expander fallback works identically when de-macro is bypassed
  const s1Js = flattenTex(mainPath, { preferDeMacro: false });
  const jsBody = s1Js.flattenedTex.slice(s1Js.flattenedTex.indexOf('\\begin{document}'));
  assert.equal(s1Js.macroExpanderUsed, 'js-safe-expander');
  assert.match(jsBody, /\\mathbb\{E\}\[Y_i\(1\) - Y_i\(0\)\]/);
  assert.match(jsBody, /\\operatorname\{Var\}/);
});

test('Stage 2 exportTexBundle emits reading-order export.md + assets/*.png, preserves exact LaTeX math, copies --include-source, and writes --archive .zip', t => {
  const dir = makeTempDir('pe-test-s2-');
  const outDir = makeTempDir('pe-test-s2-out-');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  const mainPath = createSyntheticPaperFixture(dir);
  const zipPath = path.join(outDir, 'portable-bundle.zip');
  const bundle = exportTexBundle(mainPath, {
    outDir: path.join(outDir, 'bundle'),
    includeSource: true,
    archivePath: zipPath,
  });

  assert.ok(fs.existsSync(bundle.exportMdPath));
  assert.ok(bundle.assets.length >= 2, 'at least two figure PNGs materialized');
  for (const asset of bundle.assets) {
    assert.ok(fs.existsSync(asset.absPath), `asset ${asset.relPath} exists on disk`);
    const dims = readPngDimensions(fs.readFileSync(asset.absPath));
    assert.ok(dims.width > 10 && dims.height > 10);
  }

  // Reading order in export.md: Intro -> Figure 1 -> Main Guarantee -> Theorem -> align equation -> tabular -> Figure 2 -> References
  const md = bundle.markdown;
  const idxIntro = md.indexOf('## Introduction {#sec:intro}');
  const idxFig1 = md.indexOf('fig-overview-plot.png)');
  const idxTheory = md.indexOf('## Main Guarantee {#sec:theory}');
  const idxThm = md.indexOf('**Theorem (Synthetic Variance Bound, `thm:bound`).**');
  const idxEq = md.indexOf('\\begin{align}\\label{eq:obj}');
  const idxTab = md.indexOf('\\begin{tabular}{lc}');
  const idxFig2 = md.indexOf('fig-diagnostic.png)');
  const idxRefs = md.indexOf('## References');

  assert.ok(idxIntro > 0, 'Intro heading present');
  assert.ok(idxFig1 > idxIntro, 'Figure 1 follows Intro');
  assert.ok(idxTheory > idxFig1, 'Theory section follows Figure 1');
  assert.ok(idxThm > idxTheory, 'Theorem follows Theory heading');
  assert.ok(idxEq > idxThm, 'Display align block preserved verbatim after Theorem');
  assert.ok(idxTab > idxEq, 'Tabular block follows equation');
  assert.ok(idxFig2 > idxTab, 'Figure 2 follows tabular in reading order');
  assert.ok(idxRefs > idxFig2, 'Bibliography follows Figure 2');

  // Exact LaTeX math preserved without lossy Markdown underscore/asterisk mangling
  assert.match(md, /\$\\mathbb\{E\}\[Y_i\(1\) - Y_i\(0\)\]\$/);
  assert.match(md, /\\left\\\|X\^\\top w - \\bar\{X\}\\right\\\|_2\^2/);
  assert.match(md, /<!-- source: sections\/theory\.tex:2 -->/);

  // --include-source copied canonical untouched sources
  assert.ok(fs.existsSync(path.join(bundle.bundleDir, 'source/main.tex')));
  assert.ok(fs.existsSync(path.join(bundle.bundleDir, 'source/sections/theory.tex')));
  assert.ok(fs.existsSync(path.join(bundle.bundleDir, 'source/figs/overview-plot.svg')));

  // --archive produced a valid standard PKZIP readable by system unzip
  assert.ok(fs.existsSync(zipPath));
  const unzipBin = resolveSystemBinary('unzip');
  if (unzipBin) {
    const listing = spawnSync(unzipBin, ['-l', zipPath], { encoding: 'utf8' });
    assert.equal(listing.status, 0);
    assert.match(listing.stdout, /export\.md/);
    assert.match(listing.stdout, /flattened\.tex/);
    assert.match(listing.stdout, /macros\.tex/);
    assert.match(listing.stdout, /source\/main\.tex/);
  }
});

test('SVG rasterizer grounds transparent dark-ink and dvisvgm woff2 SVGs on #ffffff, caches by content hash with TTL expiry, and never mutates original SVG', t => {
  const dir = makeTempDir('pe-test-svg-');
  const cacheDir = path.join(dir, 'cache');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const svgPath = path.join(dir, 'dark-plot.svg');
  const svgContent = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60" width="100pt" height="60pt">',
    '  <path d="M 10 50 L 50 15 L 90 45" fill="none" stroke="#121212" stroke-width="5"/>',
    '</svg>',
  ].join('\n');
  fs.writeFileSync(svgPath, svgContent, 'utf8');
  const fixedTime = new Date('2026-06-01T12:00:00Z');
  fs.utimesSync(svgPath, fixedTime, fixedTime);
  const origStat = fs.statSync(svgPath);
  const origSha = sha256Buffer(fs.readFileSync(svgPath));

  const cache = createRasterCache({ cacheDir, ttlMs: 5_000 });
  const r1 = rasterizeSvgToPng(svgPath, { cache, nowMs: 1_000 });
  assert.equal(r1.cacheHit, false);
  assert.ok(r1.width > 50 && r1.height > 30);

  // Second read within TTL hits cache
  const r2 = rasterizeSvgToPng(svgPath, { cache, nowMs: 3_000 });
  assert.equal(r2.cacheHit, true);
  assert.equal(r2.sha256, r1.sha256);

  // After TTL expires, entry is invalidated and regenerated
  const r3 = rasterizeSvgToPng(svgPath, { cache, nowMs: 7_000 });
  assert.equal(r3.cacheHit, false);
  assert.equal(cache.prune(15_000), 1, 'prune removes expired cache entry');

  // Original SVG bytes and mtime remain untouched
  assert.equal(sha256Buffer(fs.readFileSync(svgPath)), origSha);
  assert.equal(fs.statSync(svgPath).mtimeMs, origStat.mtimeMs);

  // Verify white background (#ffffff) vs dark ink via ImageMagick stats when available
  const magickBin = resolveSystemBinary('magick');
  if (magickBin) {
    const corner = spawnSync(magickBin, [r3.pngPath, '-format', '%[hex:p{0,0}] %[min] %[max]', 'info:'], { encoding: 'utf8' });
    if (corner.status === 0) {
      assert.match(corner.stdout.trim(), /^FFFFFF/i, 'top-left background pixel must be opaque white #FFFFFF');
      const [, minVal, maxVal] = corner.stdout.trim().split(/\s+/);
      assert.ok(Number(minVal) < Number(maxVal), 'dark ink pixels must render visibly against white ground');
    }
  }

  // Test dvisvgm --font-format=woff2 SVG math glyph fidelity against dvisvgm --no-fonts vector ground truth
  const latexBin = resolveSystemBinary('latex');
  const dvisvgmBin = resolveSystemBinary('dvisvgm');
  if (latexBin && dvisvgmBin) {
    const texDir = path.join(dir, 'dvi');
    fs.mkdirSync(texDir, { recursive: true });
    fs.writeFileSync(
      path.join(texDir, 'eq.tex'),
      '\\documentclass{article}\\usepackage{amsmath,amssymb}\\pagestyle{empty}\\begin{document}$$\\hat{\\tau}_w = \\sum_{i=1}^n \\frac{w_i Y_i}{\\sqrt{n}} \\in \\mathbb{R}$$\\end{document}\n',
    );
    const lRun = spawnSync(latexBin, ['-interaction=nonstopmode', 'eq.tex'], { cwd: texDir });
    const dWoff2 = spawnSync(dvisvgmBin, ['--font-format=woff2', '--exact', '-o', 'eq-woff2.svg', 'eq.dvi'], { cwd: texDir });
    const dPaths = spawnSync(dvisvgmBin, ['--no-fonts', '--exact', '-o', 'eq-nofonts.svg', 'eq.dvi'], { cwd: texDir });
    if (lRun.status === 0 && dWoff2.status === 0 && dPaths.status === 0) {
      const eqSvgPath = path.join(texDir, 'eq-woff2.svg');
      const eqPathsSvg = path.join(texDir, 'eq-nofonts.svg');
      const rWoff2 = rasterizeSvgToPng(eqSvgPath, { dpi: 200, cache });
      const rTruth = rasterizeSvgToPng(eqPathsSvg, { dpi: 200, cache });
      assert.ok(rWoff2.outlinedGlyphs >= 10, `expected embedded woff2 glyphs outlined to vector paths, got ${rWoff2.outlinedGlyphs}`);
      assert.equal(rWoff2.width, rTruth.width);
      assert.equal(rWoff2.height, rTruth.height);
      if (magickBin) {
        const m1 = spawnSync(magickBin, [rWoff2.pngPath, '-format', '%[fx:mean]', 'info:'], { encoding: 'utf8' });
        const m2 = spawnSync(magickBin, [rTruth.pngPath, '-format', '%[fx:mean]', 'info:'], { encoding: 'utf8' });
        if (m1.status === 0 && m2.status === 0) {
          const diff = Math.abs(Number(m1.stdout.trim()) - Number(m2.stdout.trim()));
          assert.ok(diff < 0.015, `woff2-outlined ink density (${m1.stdout.trim()}) must match dvisvgm --no-fonts ground truth (${m2.stdout.trim()})`);
        }
      }
      // Also verify refusal when woff2 outliner and customSvgRasterizer are both disabled
      assert.throws(
        () => rasterizeSvgToPng(eqSvgPath, { woff2FontOpener: null, cache: createRasterCache({ cacheDir: path.join(dir, 'empty-cache') }) }),
        /woff2 math fonts/,
      );
      const imgBundle = exportImageBundle(eqSvgPath, { outDir: path.join(dir, 'eq-bundle'), cache });
      assert.match(imgBundle.markdown, /embedded woff2 fonts/);
      assert.equal(imgBundle.assets.length, 1);
      assert.ok(imgBundle.assets[0].bytes > 200);
    }
  }
});

test('PDF export rasterizes selected page ranges, extracts bounded pdftotext, and enforces page/dimension limits with actionable errors', t => {
  const pdflatexBin = resolveSystemBinary('pdflatex');
  const pdftocairoBin = resolveSystemBinary('pdftocairo');
  if (!pdflatexBin || !pdftocairoBin) {
    t.skip('pdflatex and pdftocairo required for synthetic PDF integration test');
    return;
  }

  const dir = makeTempDir('pe-test-pdf-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pdfTex = [
    '\\documentclass{article}',
    '\\begin{document}',
    'AlphaPageOne marker text.',
    '\\newpage',
    'BetaPageTwo unique theorem marker.',
    '\\newpage',
    'GammaPageThree empirical plot discussion.',
    '\\newpage',
    'DeltaPageFour appendix details.',
    '\\end{document}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'sample.tex'), pdfTex, 'utf8');
  const build = spawnSync(pdflatexBin, ['-interaction=nonstopmode', 'sample.tex'], { cwd: dir });
  assert.equal(build.status, 0);
  const pdfPath = path.join(dir, 'sample.pdf');
  const beforeSha = sha256Buffer(fs.readFileSync(pdfPath));

  const bundle = exportPdfBundle(pdfPath, {
    outDir: path.join(dir, 'pdf-out'),
    pages: '2-3',
    dpi: 100,
    maxCharsPerPage: 30,
  });

  assert.equal(bundle.totalPages, 4);
  assert.deepEqual(bundle.selectedPages, [2, 3]);
  assert.equal(bundle.assets.length, 2);
  assert.match(bundle.markdown, /BetaPageTwo/);
  assert.match(bundle.markdown, /GammaPageThree/);
  assert.match(bundle.markdown, /truncated \d+ characters on page 3/);
  assert.doesNotMatch(bundle.markdown, /AlphaPageOne/);
  assert.doesNotMatch(bundle.markdown, /DeltaPageFour/);
  assert.equal(sha256Buffer(fs.readFileSync(pdfPath)), beforeSha, 'source PDF untouched');

  // Bounds errors are actionable
  assert.throws(
    () => parsePageRange(undefined, 25, { maxPages: 10 }),
    /exceeds maxPages \(10\).*--pages/,
  );
  assert.throws(
    () => exportPdfBundle(pdfPath, { pages: '3-5' }),
    /exceed PDF length \(4 pages\)/,
  );
  assert.throws(
    () => exportPdfBundle(pdfPath, { pages: '1', scaleTo: 9000, maxDimensionPx: 2048 }),
    /maxDimensionPx \(2048\)/,
  );

  // CLI end-to-end JSON check
  let outJson = '';
  let errText = '';
  const code = runCli(
    [pdfPath, '--pages', '1,4', '--dpi', '96', '--out', path.join(dir, 'cli-out'), '--json'],
    {
      stdout: { write: s => { outJson += s; } },
      stderr: { write: s => { errText += s; } },
    },
  );
  assert.equal(code, 0, errText);
  const parsed = JSON.parse(outJson);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.assets.length, 2);
  assert.equal(exportArtifact(pdfPath, { pages: '1', dpi: 72 }).assets.length, 1);
});

test('flattenTex introduces zero spurious blank/paragraph-break lines across trailing-newline, standalone-input, and no-trailing-newline input boundaries', t => {
  const dir = makeTempDir('pe-test-bounds-');
  const outDir = makeTempDir('pe-test-bounds-out-');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  });

  // Case A: included file WITH trailing newline immediately before next command (no blank line between them in parent)
  fs.writeFileSync(path.join(dir, 'with-nl.tex'), '\\newcommand{\\Alpha}{A}\n\n\\newcommand{\\Beta}{B}\n', 'utf8');
  // Case B: included file WITHOUT trailing newline followed by blank line + \medskip (exact idiosyncratic-randomization pattern)
  fs.writeFileSync(
    path.join(dir, 'no-nl.tex'),
    'We study synthetic control intervals that remain accurate while event-study intervals fail.',
    'utf8',
  );
  // Case C: included file WITHOUT trailing newline invoked on a directive line with trailing comment (`\input{algo} %\newpage`)
  fs.writeFileSync(path.join(dir, 'algo-no-nl.tex'), '\\begin{algorithm}\nStep 1\n\\end{algorithm}', 'utf8');
  // Case D: table body included inside table environment with trailing newline right before \end{table}
  fs.writeFileSync(path.join(dir, 'tbl-inner.tex'), '\\begin{tabular}{c}\n1\\\\\n\\end{tabular}\n', 'utf8');

  const mainTex = [
    '\\documentclass{article}',
    '\\input{with-nl}',
    '\\newcommand{\\GammaSym}{G}',
    '\\begin{document}',
    '\\begin{abstract}',
    '\t\\input{no-nl}',
    '',
    '\\medskip',
    '\\noindent\\textbf{Keywords:} synthetic control.',
    '\\end{abstract}',
    '\\input{algo-no-nl}',
    '%\\newpage',
    '\\section{Next}',
    '\\begin{table}[ht]',
    '\\input{tbl-inner}',
    '\\end{table}',
    '\\bibliography{unexpanded-refs}',
    '\\end{document}',
    '',
  ].join('\n');
  const mainPath = path.join(dir, 'main.tex');
  fs.writeFileSync(mainPath, mainTex, 'utf8');

  const res = flattenTex(mainPath, { outDir: path.join(outDir, 'sys'), expandMacros: false });
  const lines = res.flattenedTex.split('\n');

  // 1. Exact parity against plain `latexpand --keep-comments` when latexpand is installed
  const latexpandBin = resolveSystemBinary('latexpand');
  if (latexpandBin) {
    const plain = spawnSync(latexpandBin, ['--keep-comments', 'main.tex'], { cwd: dir, encoding: 'utf8' });
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(
      res.flattenedTex,
      plain.stdout,
      'stripped flattened.tex matches plain latexpand byte-for-byte with zero spurious blank lines',
    );
  }

  // 2. No blank line inserted between with-nl.tex's last line and \newcommand{\GammaSym}{G}
  const betaIdx = lines.findIndex(l => l.includes('\\newcommand{\\Beta}{B}'));
  assert.ok(betaIdx >= 0, 'found Beta');
  assert.equal(lines[betaIdx + 1].trim(), '\\newcommand{\\GammaSym}{G}');

  // 3. Internal intentional blank line inside with-nl.tex IS preserved
  const alphaIdx = lines.findIndex(l => l.includes('\\newcommand{\\Alpha}{A}'));
  assert.equal(lines[alphaIdx + 1].trim(), '');
  assert.equal(betaIdx, alphaIdx + 2);

  // 4. No synthetic `' '` blank line between no-nl.tex and \medskip, and provenance maps to no-nl.tex:1
  const abstractIdx = lines.findIndex(l => l.includes('event-study intervals fail.'));
  assert.ok(abstractIdx >= 0, 'found no-nl content');
  assert.equal(lines[abstractIdx + 1].trim(), '\\medskip');
  assert.deepEqual(lookupSourceLine(res.sourceMap, abstractIdx + 1), { file: 'no-nl.tex', line: 1 });

  // 5. Next-line parent comment (`%\newpage` after `\input{algo-no-nl}`) merges onto `\end{algorithm}` line
  //    and first-hit provenance reports the active child code (`algo-no-nl.tex:3`), not the parent comment!
  const endAlgoIdx = lines.findIndex(l => l.includes('\\end{algorithm}'));
  assert.ok(endAlgoIdx >= 0);
  assert.match(lines[endAlgoIdx], /\\end\{algorithm\}\s+%\\newpage/);
  assert.deepEqual(lookupSourceLine(res.sourceMap, endAlgoIdx + 1), { file: 'algo-no-nl.tex', line: 3 });

  // 6. Unexpanded \bibliography{...} (when no .bbl exists) maps to its exact line in main.tex (line 18, not 17)
  const bibIdx = lines.findIndex(l => l.includes('\\bibliography{unexpanded-refs}'));
  assert.ok(bibIdx >= 0);
  const expectedBibLine = mainTex.split('\n').findIndex(l => l.includes('\\bibliography{unexpanded-refs}')) + 1;
  assert.deepEqual(lookupSourceLine(res.sourceMap, bibIdx + 1), { file: 'main.tex', line: expectedBibLine });

  // 6. No blank line inserted between tbl-inner.tex's \end{tabular} and parent's \end{table} (and in JS fallback too)
  const endTabIdx = lines.findIndex(l => l.includes('\\end{tabular}'));
  assert.ok(endTabIdx >= 0);
  assert.equal(lines[endTabIdx + 1].trim(), '\\end{table}');

  const jsRes = flattenTex(mainPath, { outDir: path.join(outDir, 'js'), expandMacros: false, preferJsFallback: true });
  const jsLines = jsRes.flattenedTex.split('\n');
  const jsEndTabIdx = jsLines.findIndex(l => l.includes('\\end{tabular}'));
  assert.equal(jsLines[jsEndTabIdx + 1].trim(), '\\end{table}', 'JS fallback also avoids trailing-newline blank line');
});
