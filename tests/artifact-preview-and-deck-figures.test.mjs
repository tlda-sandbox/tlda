import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { runPreviewCli } from '../cli/lib/preview-cli.mjs';
import {
  assembleDeckReadBlocks,
  formatDeckBundleMarkdown,
  materializeRawFigures,
  renderedFrameText,
} from '../mcp-server/lib/deck-capture.mjs';
import { createDocumentReader } from '../mcp-server/lib/document-reader.mjs';
import { uploadViewResult } from '../mcp-server/lib/view-result.mjs';
import { readPngDimensions, sha256Buffer } from '../packages/paper-export/src/index.mjs';
import { previewLocalArtifact } from '../shared/artifact-preview.mjs';
import { resolveEventImages } from '../shared/image-attachments.mjs';
import { collectDeckLinear } from '../src/linearizeDeckExport.ts';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 1x1 valid PNG fixture for scripted bridge tests
const TINY_PNG_A = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);
const TINY_PNG_B = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000002000000010802000000915d39240000000e4944415408d763606060f80f00010401005f8c30890000000049454e44ae426082',
  'hex',
);
const TINY_SLIDE_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000002000000020802000000fdd49a73000000104944415408d763f8ffffff3f03030008fc02fe079a6c300000000049454e44ae426082',
  'hex',
);

test('tldaMeasureRenderedLines + renderedFrameText eliminate nested and loose list-item wrapped-line duplication (slide 3 regression #12576962)', () => {
  const injectorSrc = fs.readFileSync(new URL('../server/lib/html-injector.mjs', import.meta.url), 'utf8');
  const fnStart = injectorSrc.indexOf('  function tldaMeasureRenderedLines(');
  const fnEnd = injectorSrc.indexOf("  window.addEventListener('message', function(event) {\n    if (event.data?.type !== 'tlda-measure-rendered-lines')", fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'located tldaMeasureRenderedLines in html-injector.mjs');
  // Unescape template-literal double backslashes (`\\s` -> `\s`, `\\S` -> `\S`) so standalone eval matches injected HTML script
  const bridgeFnCode = injectorSrc
    .slice(fnStart, fnEnd)
    .replace(/\\\\([sSwWdDbB])/g, '\\$1');

  for (const [mode, listHtml] of [
    [
      'tight nested bullet list',
      `<ul>
        <li>These weren't randomly selected American men.</li>
        <li>They were recruited into a program intended to help people struggling to find work,
          <ul>
            <li>often beyond the difficulties associated with their demographic circumstances.</li>
          </ul>
        </li>
      </ul>`,
    ],
    [
      'loose paragraph-wrapped nested bullet list',
      `<ul>
        <li><p>These weren't randomly selected American men.</p></li>
        <li>
          <p>They were recruited into a program intended to help people struggling to find work,</p>
          <ul>
            <li><p>often beyond the difficulties associated with their demographic circumstances.</p></li>
          </ul>
        </li>
      </ul>`,
    ],
  ]) {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div class="reveal"><div class="slides">
        <section class="slide level2 present" id="who-are-these-people">
          <h2>Who Are These People?</h2>
          <p>National Supported Work was a 1970s employment program.</p>
          ${listHtml}
          <p>Our population for this calculation is these 445 participants.</p>
        </section>
      </div></div>
    </body></html>`, { pretendToBeVisual: true, runScripts: 'outside-only' });

    const { window } = dom;
    const { document } = window;
    let visualIdx = 0;

    // Assign realistic visual rects: wrap "circumstances." onto a second visual baseline (+28px)
    window.Range.prototype.getClientRects = function getClientRects() {
      const txt = this.toString();
      if (!txt.trim()) return [];
      const ownerEl = this.startContainer.parentElement;
      const blockEl = ownerEl?.closest('h2, p, li') || ownerEl;
      if (!blockEl._baseTop) {
        visualIdx += 1;
        blockEl._baseTop = visualIdx * 60;
      }
      const isWrappedTail = txt.trim() === 'circumstances.';
      const top = blockEl._baseTop + (isWrappedTail ? 28 : 0);
      const left = isWrappedTail ? 40 : 40 + (this.startOffset || 0) * 6;
      return [{ top, bottom: top + 20, left, right: left + Math.max(10, txt.length * 6), width: Math.max(10, txt.length * 6), height: 20 }];
    };
    window.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      return { left: 0, top: 0, right: 1200, bottom: 900, width: 1200, height: 900 };
    };

    window.eval(`${bridgeFnCode}\nwindow.__measure = tldaMeasureRenderedLines;`);
    const measurement = window.__measure(null, true, true, true);
    // Bullet records remain intact for slide-delivery rule checks
    assert.equal(measurement.blocks.filter(b => b.tag === 'li').length, 3, `${mode}: keeps 3 <li> records`);

    const rendered = renderedFrameText(measurement.blocks);
    const occurrences = rendered.split('often beyond the difficulties associated with their demographic').length - 1;
    assert.equal(occurrences, 1, `${mode}: nested sub-bullet must appear once, got:\n${rendered}`);
    assert.match(
      rendered,
      /often beyond the difficulties associated with their demographic \[wrap\]\ncircumstances\./,
      `${mode}: soft-wrap [wrap] marker preserved on wrapped sub-bullet`,
    );
  }
});

test('Deck view collects per-figure PNGs in capture mode and interleaves inline figure PNGs in reading order alongside full-slide PNG (#12576962)', async t => {
  const dir = makeTempDir('pe-deck-figs-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1. Verify collectDeckLinear requests tlda-serialize-figures in captureHold when pictures.length > 0
  const priorWindow = globalThis.window;
  const priorDocument = globalThis.document;
  const priorRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = cb => { queueMicrotask(() => cb(0)); return 1; };
  try {
    const listeners = new Set();
    const emit = data => queueMicrotask(() => {
      for (const fn of [...listeners]) fn({ source: clone, data });
    });
    const clone = {
      postMessage(msg) {
        if (msg.type === 'tlda-read-panel-tabs') {
          emit({ type: 'tlda-panel-tabs', requestId: msg.requestId, defaults: [], extra: [] });
        } else if (msg.type === 'tlda-slide-goto' || msg.type === 'tlda-fragment-goto') {
          emit({
            type: 'tlda-fragment-state',
            requestId: msg.requestId,
            indexh: 0,
            indexv: 0,
            current: 0,
            total: 0,
            slideBox: { x: 0, y: 0, w: 1290, h: 1000 },
          });
        } else if (msg.type === 'tlda-measure-rendered-lines') {
          emit({
            type: 'tlda-rendered-lines',
            requestId: msg.requestId,
            measurement: {
              blocks: [
                { tag: 'h2', id: null, text: 'Who Are These People?', lines: ['Who Are These People?'], reflowLines: [] },
                { tag: 'p', id: null, text: 'National Supported Work summary.', lines: ['National Supported Work summary.'], reflowLines: [] },
              ],
              visibleTextRects: [{ left: 20, right: 400, top: 420, bottom: 450 }],
              pictures: [
                { tag: 'svg', id: 'fig-1', alt: null, kind: 'figure', figureIndex: 1, pictureIndex: 1, elementIdentity: 1, layoutRect: { x: 20, y: 80, left: 20, right: 560, top: 80, bottom: 380, width: 540, height: 300 } },
                { tag: 'svg', id: 'fig-2', alt: null, kind: 'figure', figureIndex: 2, pictureIndex: 2, elementIdentity: 2, layoutRect: { x: 600, y: 80, left: 600, right: 1140, top: 80, bottom: 380, width: 540, height: 300 } },
              ],
              visibleTextFragments: [],
              figureFragmentText: [],
              boldText: [],
              overflowXPx: 0,
            },
          });
        } else if (msg.type === 'tlda-serialize-figures') {
          emit({
            type: 'tlda-figures',
            requestId: msg.requestId,
            figures: [
              { kind: 'svg', png: `data:image/png;base64,${TINY_PNG_A.toString('base64')}`, width: 540, height: 300, note: null, caption: 'Observed earnings', afterBlockIndex: 1 },
              { kind: 'svg', png: `data:image/png;base64,${TINY_PNG_B.toString('base64')}`, width: 540, height: 300, note: null, caption: 'Without replacement', afterBlockIndex: 1 },
            ],
          });
        }
      },
    };
    const parent = {
      location: { href: 'https://example.test/', search: '' },
      __tldaLinearizeFrames: [],
      __tldaLinearizeRelease: 0,
      addEventListener: (_t, fn) => listeners.add(fn),
      removeEventListener: (_t, fn) => listeners.delete(fn),
    };
    globalThis.window = parent;
    globalThis.document = {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, contentWindow: clone, remove() {} }),
      body: { appendChild() {} },
    };
    const timer = setInterval(() => {
      parent.__tldaLinearizeRelease = parent.__tldaLinearizeFrames.at(-1)?.key || 0;
    }, 5);
    try {
      const p = collectDeckLinear('https://example.test/deck.html', { captureHold: true, captureSlides: [1] });
      emit({ type: 'tlda-deck-extent', slides: [{ index: 0, indexh: 0, indexv: 0, id: 'who', contentHeight: 900 }] });
      const linear = await p;
      assert.equal(linear.frames[0].figures.length, 2, 'captureHold collects per-figure PNGs when pictures exist');

      // 2. Materialize into assets/ and assemble both CLI export.md and MCP blocks
      const figBytesMap = new Map();
      const materialized = materializeRawFigures(linear.frames[0].figures, {
        slideIndex: 3,
        frame: 1,
        writePng: (relPath, buf) => {
          const abs = path.join(dir, relPath);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, buf);
          figBytesMap.set(relPath, buf);
        },
      });
      assert.equal(materialized.length, 2);

      const state = {
        slideIndex: 3,
        indexh: 2,
        indexv: 0,
        slideId: 'who',
        frame: 1,
        totalFrames: 1,
        title: 'Who Are These People?',
        sourceFile: 'decks/slides.qmd',
        sourceLine: 11,
        sourceLineIsHeading: true,
        png: 'slide-3-frame-1.png',
        pngBytes: TINY_SLIDE_PNG.length,
        blocks: linear.frames[0].blocks,
        text: renderedFrameText(linear.frames[0].blocks),
        figures: materialized,
        figureCount: 2,
      };
      const manifest = {
        artifactId: 'abcdef0123456789abcdef0123456789',
        capturedAt: '2026-12-30T18:00:00.000Z',
      };

      const { content } = assembleDeckReadBlocks({
        states: [state],
        manifest,
        pngBytesFor: () => TINY_SLIDE_PNG,
        figureBytesFor: (_st, fig) => figBytesMap.get(fig.relPath),
      });

      const imageBlocks = content.filter(b => b.type === 'image');
      assert.equal(imageBlocks.length, 3, '2 inline figure PNGs + 1 whole-slide layout PNG');
      assert.equal(imageBlocks[0].data, TINY_PNG_A.toString('base64'));
      assert.equal(imageBlocks[1].data, TINY_PNG_B.toString('base64'));
      assert.equal(imageBlocks[2].data, TINY_SLIDE_PNG.toString('base64'));

      const combinedText = content.filter(b => b.type === 'text').map(b => b.text).join('\n\n');
      assert.doesNotMatch(combinedText, /embedded in the linear export/, 'stale placeholder replaced by real inline figure PNGs');
      assert.ok(
        combinedText.indexOf('Who Are These People?') < combinedText.indexOf('Figure 1/2 — Observed earnings') &&
        combinedText.indexOf('Figure 2/2 — Without replacement') < combinedText.indexOf('National Supported Work summary.') &&
        combinedText.indexOf('National Supported Work summary.') < combinedText.indexOf('Full slide layout'),
        'reading order: Heading -> Figure 1 -> Figure 2 -> Prose -> Full slide layout',
      );

      // CLI export.md shares the exact same reading order
      const md = formatDeckBundleMarkdown({ states: [state], manifest });
      assert.ok(
        md.indexOf('Who Are These People?') < md.indexOf('assets/slide-3-frame-1-fig-1.png') &&
        md.indexOf('assets/slide-3-frame-1-fig-2.png') < md.indexOf('National Supported Work summary.') &&
        md.indexOf('National Supported Work summary.') < md.indexOf('slide-3-frame-1.png'),
      );

      // uploadViewResult uploads all 3 PNGs with distinct human captions
      const uploaded = await uploadViewResult({ content, provenance: { artifactId: manifest.artifactId } }, async (_bytes, name) => ({
        url: `https://fleet.example/uploads/${name}`,
      }));
      assert.equal(uploaded.attachments.length, 3);
      assert.match(uploaded.attachments[0].caption, /Figure 1\/2 — Observed earnings/);
      assert.match(uploaded.attachments[1].caption, /Figure 2\/2 — Without replacement/);
      assert.match(uploaded.attachments[2].caption, /Full slide layout/);
    } finally {
      clearInterval(timer);
    }
  } finally {
    globalThis.requestAnimationFrame = priorRaf;
    if (priorWindow === undefined) delete globalThis.window;
    else globalThis.window = priorWindow;
    if (priorDocument === undefined) delete globalThis.document;
    else globalThis.document = priorDocument;
  }
});

test('tlda preview CLI and MCP view({ path }) share bundle format, enforce credential path refusal, and project hydratesMcpImages true vs false (AGY)', async t => {
  const dir = makeTempDir('pe-adapter-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const svgFile = path.join(dir, 'curve.svg');
  fs.writeFileSync(
    svgFile,
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><path d="M5 35 L75 5" stroke="#111" stroke-width="3"/></svg>\n',
    'utf8',
  );

  // 1. CLI `tlda preview`
  const cliOutDir = path.join(dir, 'cli-bundle');
  let cliStdout = '';
  let cliStderr = '';
  const exitCode = await runPreviewCli([svgFile, '--out', cliOutDir, '--json'], {
    cwd: dir,
    stdout: { write: s => { cliStdout += s; } },
    stderr: { write: s => { cliStderr += s; } },
  });
  assert.equal(exitCode, 0, cliStderr);
  const cliSummary = JSON.parse(cliStdout);
  assert.equal(cliSummary.assets.length, 1);
  assert.ok(fs.existsSync(path.join(cliOutDir, 'export.md')));
  assert.ok(fs.existsSync(path.join(cliOutDir, 'assets/curve.png')));

  // 2. MCP view({ path }) under hydratesMcpImages: true (Claude/Codex/Muse/Goose)
  const reader = createDocumentReader({
    serverFetch: async () => { throw new Error('local path preview must not contact server'); },
    configDir: path.join(dir, 'cfg'),
    environment: 'testing',
    projectRoot: path.resolve(import.meta.dirname, '..'),
  });

  const hydrated = await reader.runLocalPreview({ path: svgFile, hydratesMcpImages: true });
  assert.equal(hydrated.isError, undefined);
  const hydratedImgs = hydrated.content.filter(b => b.type === 'image');
  assert.equal(hydratedImgs.length, 1);
  assert.equal(hydratedImgs[0].mimeType, 'image/png');
  readPngDimensions(Buffer.from(hydratedImgs[0].data, 'base64'));
  for (const tb of hydrated.content.filter(b => b.type === 'text')) {
    assert.doesNotMatch(tb.text, /iVBORw0KGgo/, 'never embed base64 PNG strings inside MCP text blocks');
  }

  // 3. MCP view({ path }) under hydratesMcpImages: false (AGY)
  const agyRes = await reader.runLocalPreview({ path: svgFile, hydratesMcpImages: false });
  assert.equal(agyRes.isError, undefined);
  assert.equal(agyRes.content.filter(b => b.type === 'image').length, 0, 'AGY omits dead MCP image blocks');
  assert.match(agyRes.content[0].text, /File on this machine: ".*curve\.png"/);

  // 4. Hosted MCP refuses local filesystem path access cleanly
  const hostedReader = createDocumentReader({
    serverFetch: async () => ({}),
    configDir: path.join(dir, 'cfg'),
    environment: 'testing',
    projectRoot: path.resolve(import.meta.dirname, '..'),
    pinRenderedRevision: true,
  });
  const hostedRes = await hostedReader.runLocalPreview({ path: svgFile });
  assert.equal(hostedRes.isError, true);
  assert.match(hostedRes.content[0].text, /unavailable on hosted MCP/);

  // 5. Credential and secret paths (including symlinks) are refused before reading
  const secretEnv = path.join(dir, '.env');
  fs.writeFileSync(secretEnv, 'SECRET_TOKEN=nope\n', 'utf8');
  const sshDir = path.join(dir, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true });
  const sshKey = path.join(sshDir, 'id_ed25519');
  fs.writeFileSync(sshKey, 'fake-key\n', 'utf8');
  const sneakLink = path.join(dir, 'harmless.svg');
  fs.symlinkSync(secretEnv, sneakLink);

  for (const forbidden of [secretEnv, sshKey, sneakLink, path.join(dir, 'credentials.json'), path.join(dir, 'tokens.json')]) {
    await assert.rejects(
      () => previewLocalArtifact(forbidden, { cwd: dir, configDir: path.join(dir, 'cfg') }),
      /Protected credential or secret path/,
    );
    const mcpRefusal = await reader.runLocalPreview({ path: forbidden });
    assert.equal(mcpRefusal.isError, true);
    assert.match(mcpRefusal.content[0].text, /Protected credential or secret path/);
  }
});

test('shared/image-attachments rasterizes image/svg+xml chat attachments to white-ground image/png and exposes PNG localPath for AGY', async t => {
  const dir = makeTempDir('pe-svg-att-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const svgBytes = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 40"><circle cx="30" cy="20" r="12" fill="#222"/></svg>\n',
    'utf8',
  );
  const svgSha = sha256Buffer(svgBytes);
  const fetcher = async () => ({ ok: true, arrayBuffer: async () => svgBytes });

  const resolved = await resolveEventImages(
    [
      {
        type: 'file',
        id: 0,
        name: 'plot.svg',
        mimeType: 'image/svg+xml',
        url: 'https://fleet.example/api/file?path=/uploads/0-plot.svg',
        sha256: svgSha,
        size: svgBytes.length,
        caption: 'Transparent SVG figure',
      },
    ],
    {
      deliver: true,
      readerId: 'fleet:test-reader',
      metadata: {},
      eventId: 777,
      eventTimestamp: '2026-12-30T18:00:00.000Z',
      sourceAgent: 'fleet:sender',
      fetcher,
      root: path.join(dir, 'inbox-refs'),
    },
  );

  assert.equal(resolved.failures.length, 0);
  assert.equal(resolved.blocks.length, 1);
  assert.equal(resolved.blocks[0].mimeType, 'image/png', 'SVG attachment delivered as rasterized image/png block');
  const dims = readPngDimensions(Buffer.from(resolved.blocks[0].data, 'base64'));
  assert.ok(dims.width > 20 && dims.height > 15);
  assert.ok(resolved.results[0].localPath.endsWith('.png'), 'AGY localPath points to cached rasterized .png file');
  assert.ok(fs.existsSync(resolved.results[0].localPath));
});
