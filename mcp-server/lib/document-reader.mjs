// Shared document readers. Local and hosted MCPs use the same selection,
// capture drivers and artifact identity; transports own admission and delivery.
import { webPageLength, webPageLengthMarkdown } from '../../shared/web-page-length.mjs';
import { printedOutlineMarkdown } from '../../shared/printed-outline.mjs';
import { captureFailureMessage } from './capture-failure.mjs';
import { paperItemMarkdownLink } from '../../shared/paper-item-link.mjs';
import { projectVersionMarkdownLink } from '../../shared/project-link.mjs';
import { VOICE_TRANSCRIPT, voiceTranscriptUrl } from '../../shared/voice-transcript.mjs';
import { randomUUID } from 'node:crypto';
import { readWholeSource } from './whole-source.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import lockfile from 'proper-lockfile';
import { parseRevealSlides } from '../../server/lib/slides-parser.mjs';
import { parseDeckOutline, formatDeckOutlineMarkdown } from '../../shared/deck-outline.mjs';
import { projectTargets, resolveLabelAcrossRoots } from '../../shared/root-lookup.mjs';
import { readerCompanionPage, READER_COMPANION_FILE } from '../../server/lib/reader-companion.mjs';
import { annotationShapeTypes, deckAnnotationOverlays, findDeckStripPage, OVERLAY_DEFS } from './deck-annotation-overlay.mjs';
import {
  artifactIdFor,
  assembleDeckReadBlocks,
  captureArtifactsRoot,
  captureRefusal,
  deckDocPath,
  extractSlidesBridge,
  findReusableCapture,
  loadPointerRecord,
  materializeRawFigures,
  mergeCaptureStates,
  pointerRecordPath,
  readRunnerSha,
  readWalkVersion,
  renderedFrameText,
  resolveCaptureOpts,
  RESOLUTION_PRESETS,
  resolveSelection,
  savePointerRecord,
  sha256Hex,
  unsupportedIdentity,
} from './deck-capture.mjs';
import { harnessHydratesMcpImages } from './harness-adapters.mjs';
import { previewLocalArtifact } from '../../shared/artifact-preview.mjs';
import {
  CHAPTER_CANDIDATES,
  assembleChapterViewText,
  chapterViewArtifactId,
  chapterViewArtifactsRoot,
  chapterViewIdMatches,
  chapterViewIdentity,
  chapterViewRecordPath,
  chapterCaptureMismatches,
  extractMeasurementBridge,
  normalizeViewSelection,
  selectViewBlocks,
} from './document-view.mjs';


// A capture runs for up to its runner's 600 s, so a capture of the same deck
// waits that long, plus a margin, before giving up.
export const DECK_CAPTURE_LOCK_WAIT_MS = 660_000;

const fencedLockError = error => error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOENT';

const inProcessDeckCaptureChains = new Map();

/**
 * How many headless capture browsers may run on this box at once, across
 * every agent's reader. Four at once put the Mini's load average at 43 on 10
 * cores (2026-11-10) and their clones missed the walk's fragment answers.
 */
export const HEADLESS_CAPTURE_SLOTS = 2;

/**
 * How long a deck at a version may take to arrive. Old builds are evicted, and
 * the server rebuilds one when it is asked for (it is a cache, and rebuilding
 * to show an old version is fine); that takes seconds to minutes, so the
 * ordinary 10 s request limit failed every first view of an evicted version
 * while its rebuild ran (2026-11-11, 30de139).
 */
export const VERSION_DECK_WAIT_MS = 600_000;

/** How long the server waits for a viewer's browser to capture the slides. */
const VIEWER_CAPTURE_WAIT_MS = 90_000;

/** A version whose deck took longer than this to arrive was rebuilt for the call. */
const VERSION_REBUILT_AFTER_MS = 5_000;

/**
 * One capture at a time per deck build (`key`), across every agent on this
 * box. Captures of different decks run side by side; a second capture of the
 * same build waits for the first and then finds its result reusable. The
 * holder is written beside the lock, so a capture that gives up says who held
 * it, for which deck, and since when.
 *
 * With `slots`, the lock is any one of that many keys (`key-0` …): at most
 * `slots` holders at once, the rest waiting. The headless runner takes one
 * this way, which caps the browsers on the box.
 */
const PRINTED_TIMEOUT_MS = 10 * 60_000;
// An outline is answered in the call itself, and clients drop a call after a minute.
const PRINTED_OUTLINE_WAIT_MS = 45_000;
const MAX_PRINTED_PAGES = 12;

/** "1-3,5" as [1, 2, 3, 5]; null when it is not that, or names too many. */
export function parsePageSelection(selection) {
  const pages = new Set();
  for (const part of String(selection).split(',')) {
    const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part);
    const from = Number(match?.[1]), to = Number(match?.[2] ?? match?.[1]);
    if (!match || from < 1 || to < from || to - from >= MAX_PRINTED_PAGES) return null;
    for (let page = from; page <= to; page++) pages.add(page);
  }
  return pages.size <= MAX_PRINTED_PAGES ? [...pages] : null;
}

export async function withDeckCaptureLock(lockDir, fn, { key = 'all', owner = null, waitMs = DECK_CAPTURE_LOCK_WAIT_MS, slots = 0 } = {}) {
  if (slots > 0) return withAnyCaptureSlot(lockDir, fn, { key, owner, waitMs, slots });
  const prev = inProcessDeckCaptureChains.get(key) || Promise.resolve();
  let releaseInProcess;
  const mine = new Promise((resolve) => { releaseInProcess = resolve; });
  const tail = prev.then(() => mine);
  inProcessDeckCaptureChains.set(key, tail);
  await prev;
  let releaseFileLock = null;
  const ownerPath = lockDir ? path.join(lockDir, `.capture-${key}.owner.json`) : null;
  try {
    if (lockDir) {
      const waitStarted = Date.now();
      try {
        fs.mkdirSync(lockDir, { recursive: true });
        // proper-lockfile tracks a lock by the path it is given, so each deck
        // build needs its own path or two keys release each other's locks.
        releaseFileLock = await lockfile.lock(path.join(lockDir, `.capture-${key}`), {
          lockfilePath: path.join(lockDir, `.capture-${key}.lock`),
          stale: 180_000,
          realpath: false,
          retries: { retries: 10_000, minTimeout: 1000, maxTimeout: 5000, factor: 1.2, maxRetryTime: waitMs },
        });
      } catch (lockErr) {
        if (lockErr?.code === 'ELOCKED') {
          let holder = null;
          try { holder = JSON.parse(fs.readFileSync(ownerPath, 'utf8')); } catch { /* holder file absent: say so below */ }
          const waited = Math.round((Date.now() - waitStarted) / 1000);
          const held = holder
            ? `It is held by ${holder.agent || 'an unnamed agent'} (pid ${holder.pid}) capturing ${holder.project} slides ${holder.slides}, since ${holder.startedAt} (${Math.round((Date.now() - Date.parse(holder.startedAt)) / 1000)} s ago).`
            : 'The holder did not record itself.';
          const err = new Error(`The deck capture lock for this deck build was still held after waiting ${waited} s. ${held}`);
          err.code = 'ELOCKED';
          throw err;
        }
        // Seatbelt-fenced sessions without lockDir write access still serialize in-process
        if (!fencedLockError(lockErr)) throw lockErr;
      }
      if (releaseFileLock && owner) {
        try { fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, pid: process.pid, startedAt: new Date().toISOString() })); } catch { /* the holder record is a courtesy for waiters; the lock itself is held */ }
      }
    }
    return await fn();
  } finally {
    if (releaseFileLock) {
      try { fs.rmSync(ownerPath, { force: true }); } catch { /* a stale holder file is overwritten by the next holder */ }
      await releaseFileLock();
    }
    releaseInProcess();
    if (inProcessDeckCaptureChains.get(key) === tail) inProcessDeckCaptureChains.delete(key);
  }
}

async function withAnyCaptureSlot(lockDir, fn, { key, owner, waitMs, slots }) {
  if (!lockDir) return fn();
  const waitStarted = Date.now();
  let held = null;
  try {
    fs.mkdirSync(lockDir, { recursive: true });
    while (!held) {
      for (let i = 0; i < slots && !held; i++) {
        const slotKey = `${key}-${i}`;
        try {
          const release = await lockfile.lock(path.join(lockDir, `.capture-${slotKey}`), {
            lockfilePath: path.join(lockDir, `.capture-${slotKey}.lock`),
            stale: 180_000,
            realpath: false,
            retries: 0,
          });
          held = { release, ownerPath: path.join(lockDir, `.capture-${slotKey}.owner.json`) };
        } catch (lockErr) {
          if (lockErr?.code !== 'ELOCKED') throw lockErr;
        }
      }
      if (held) break;
      if (Date.now() - waitStarted > waitMs) {
        const holders = [];
        for (let i = 0; i < slots; i++) {
          try {
            const h = JSON.parse(fs.readFileSync(path.join(lockDir, `.capture-${key}-${i}.owner.json`), 'utf8'));
            holders.push(`${h.agent || 'an unnamed agent'} (pid ${h.pid}) capturing ${h.project} slides ${h.slides} since ${h.startedAt}`);
          } catch { holders.push('a holder that did not record itself'); }
        }
        const err = new Error(`All ${slots} headless capture slots on this box were still held after waiting ${Math.round((Date.now() - waitStarted) / 1000)} s: ${holders.join('; ')}.`);
        err.code = 'ELOCKED';
        throw err;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } catch (lockErr) {
    // Seatbelt-fenced sessions without lockDir write access run uncapped.
    if (lockErr?.code === 'ELOCKED' || !fencedLockError(lockErr)) throw lockErr;
    return fn();
  }
  if (owner) {
    try { fs.writeFileSync(held.ownerPath, JSON.stringify({ ...owner, pid: process.pid, startedAt: new Date().toISOString() })); } catch { /* the holder record is a courtesy for waiters; the slot itself is held */ }
  }
  try {
    return await fn();
  } finally {
    try { fs.rmSync(held.ownerPath, { force: true }); } catch { /* a stale holder file is overwritten by the next holder */ }
    await held.release();
  }
}

/**
 * The capture index is one file every agent's reader rewrites. Captures of
 * different decks now finish concurrently, so each read-modify-write of it
 * holds this short lock.
 */
export async function withCaptureRecordLock(recordPath, fn) {
  let release = null;
  try {
    fs.mkdirSync(path.dirname(recordPath), { recursive: true });
    release = await lockfile.lock(recordPath, {
      lockfilePath: `${recordPath}.lock`,
      stale: 30_000,
      realpath: false,
      retries: { retries: 200, minTimeout: 50, maxTimeout: 500, factor: 1.3 },
    });
  } catch (lockErr) {
    if (!fencedLockError(lockErr)) throw lockErr;
  }
  try {
    return await fn();
  } finally {
    if (release) await release();
  }
}

function projectMetadataFailure(operation, project, error) {
  const description = error.status === 404 ? 'unknown project' : 'cannot fetch project metadata for';
  return `${operation}: ${description} "${project}" (${error.message}).`;
}

function joinedViewerPage(maps, targets, producer, localPage) {
  if (!Array.isArray(targets) || !Number.isSafeInteger(localPage) || localPage < 1 ||
      !Array.isArray(producer.roots) || targets.length !== producer.roots.length ||
      targets.some((target, i) => target.mainFile !== producer.roots[i])) return null;
  let offset = 0;
  for (const target of targets) {
    const p = maps.find(item => item.texBase === target.texBase)?.map?.publication;
    if (!p || p.project !== producer.project || p.sourceRevision !== producer.sourceRevision ||
        p.input !== producer.input || p.acceptSeq !== producer.acceptSeq || p.root !== target.mainFile ||
        p.target !== target.texBase || !Number.isSafeInteger(p.pages) || p.pages <= 0 ||
        p.pages !== target.pages || JSON.stringify(p.roots) !== JSON.stringify(producer.roots)) return null;
    if (p.target === producer.target) return localPage <= p.pages ? offset + localPage : null;
    offset += p.pages;
  }
  return null;
}

export function createDocumentReader({ serverFetch, serverUrl: TLDA_SERVER,
  configDir: CONFIG_DIR, environment, projectRoot: PROJECT_ROOT,
  pinRenderedRevision = false, correlateMetadataRequests = false,
  buildWaitMs = VERSION_DECK_WAIT_MS, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now }) {
  const getActiveEnvName = () => typeof environment === 'function' ? environment() : environment;
function selectEligibleDeckEntry(projectName, info, { deckFile } = {}) {
  const pageInfo = Array.isArray(info?.pageInfo) ? info.pageInfo : [];
  const eligible = pageInfo.filter(p => p?.variant === 'slides' || (typeof p?.file === 'string' && p.file.endsWith('.html') && Array.isArray(p?.slides)));
  if (eligible.length === 0) {
    throw new Error(`deck: project "${projectName}" has no slides deck page (document roots: ${(Array.isArray(info?.documentRoots) ? info.documentRoots.map(r => typeof r === 'string' ? r : `${r?.path} (${r?.format})`) : []).join(', ') || 'none'}).`);
  }
  const describeEligible = pages => pages.map(page => {
    const sourceFile = typeof page?.source?.file === 'string' ? page.source.file : null;
    return `${JSON.stringify(page?.file)} (source: ${JSON.stringify(sourceFile)})`;
  }).join(', ');
  let entry;
  if (deckFile !== undefined) {
    const cleanDeckFile = typeof deckFile === 'string' ? deckFile.replace(/^\.\//, '') : deckFile;
    entry = eligible.find(p => p?.file === cleanDeckFile || p?.file === deckFile);
    if (!entry) {
      const declaredRoots = [...new Set((Array.isArray(info?.documentRoots) ? info.documentRoots : [])
        .map(root => typeof root === 'string' ? root : root?.path)
        .filter(root => typeof root === 'string' && root))];
      let matchingRoots = [];
      if (declaredRoots.includes(cleanDeckFile)) {
        matchingRoots = [cleanDeckFile];
      } else if (typeof cleanDeckFile === 'string' && !cleanDeckFile.includes('/') && !cleanDeckFile.includes('\\')) {
        matchingRoots = declaredRoots.filter(root => path.posix.basename(root) === cleanDeckFile);
      }

      if (matchingRoots.length > 1) {
        const matchingPages = eligible.filter(page => matchingRoots.includes(page?.source?.file));
        throw new Error(`deck: source basename ${JSON.stringify(deckFile)} is ambiguous in project "${projectName}" (matching document roots: ${matchingRoots.map(root => JSON.stringify(root)).join(', ')}; eligible pages and sources: ${describeEligible(matchingPages) || 'none'}).`);
      }
      if (matchingRoots.length === 1) {
        const matchingPages = eligible.filter(page => page?.source?.file === matchingRoots[0]);
        if (matchingPages.length > 1) {
          throw new Error(`deck: source root ${JSON.stringify(matchingRoots[0])} matches multiple eligible deck pages (eligible pages and sources: ${describeEligible(matchingPages)}).`);
        }
        entry = matchingPages[0];
      }
      if (!entry && typeof cleanDeckFile === 'string') {
        const directSourceMatches = eligible.filter(p => p?.source?.file === cleanDeckFile);
        if (directSourceMatches.length === 1) {
          entry = directSourceMatches[0];
        } else if (!cleanDeckFile.includes('/') && !cleanDeckFile.includes('\\')) {
          const baseSourceMatches = eligible.filter(p => typeof p?.source?.file === 'string' && path.posix.basename(p.source.file) === cleanDeckFile);
          if (baseSourceMatches.length === 1) entry = baseSourceMatches[0];
        }
        if (!entry && /\.(?:qmd|md|markdown|rmd|tex)$/i.test(cleanDeckFile)) {
          const htmlCandidate = cleanDeckFile.replace(/\.(?:qmd|md|markdown|rmd|tex)$/i, '.html');
          const htmlMatches = eligible.filter(p => p?.file === htmlCandidate || (!htmlCandidate.includes('/') && typeof p?.file === 'string' && path.posix.basename(p.file) === htmlCandidate));
          if (htmlMatches.length === 1) entry = htmlMatches[0];
        }
      }
      if (!entry) {
        throw new Error(`deck: project "${projectName}" has no eligible deck file ${JSON.stringify(deckFile)} (eligible pages and source roots: ${describeEligible(eligible)}).`);
      }
    }
  } else if (eligible.length > 1) {
    throw new Error(`deck: project "${projectName}" holds ${eligible.length} eligible decks; pass deckFile to select one: ${eligible.map(p => JSON.stringify(p?.file)).join(', ')}.`);
  } else {
    entry = eligible[0];
  }
  if (!entry?.file) {
    throw new Error(`deck: project "${projectName}" has no slides deck page (document roots: ${(Array.isArray(info?.documentRoots) ? info.documentRoots.map(r => typeof r === 'string' ? r : `${r?.path} (${r?.format})`) : []).join(', ') || 'none'}).`);
  }
  return entry;
}

async function resolveDeckForRead(projectName, { deckFile, info: suppliedInfo, pinRevision = pinRenderedRevision, version } = {}) {
  let info = suppliedInfo;
  try {
    if (!info) info = await serverFetch(`/api/projects/${projectName}?include=page-info`);
  } catch (e) {
    throw new Error(projectMetadataFailure('deck', projectName, e));
  }
  const entry = selectEligibleDeckEntry(projectName, info, { deckFile });
  // A version is a recorded build (the hashes `project_version` and
  // `history` list). Its deck is the history render of this same page, which
  // the server makes on demand and keeps.
  if (version !== undefined && !/^[0-9a-f]{7,40}$/i.test(String(version))) {
    throw new Error(`deck: version must be a recorded build hash, 7 to 40 hex characters; got ${JSON.stringify(version)}.`);
  }
  const version7 = version !== undefined ? String(version).slice(0, 7).toLowerCase() : null;
  const deckPath = version7
    ? `/docs/${encodeURIComponent(projectName)}/history/shadow-${version7}/quarto/${entry.file.split('/').map(encodeURIComponent).join('/')}`
    : deckDocPath(projectName, entry.file);
  let deckHtml;
  const fetchStarted = now();
  try {
    for (;;) {
      try {
        deckHtml = await serverFetch(deckPath, version7 ? { timeoutMs: Math.max(1, buildWaitMs - (now() - fetchStarted)) } : {});
        break;
      } catch (error) {
        // A long HTTP timeout cannot help an immediate 404 while that same
        // project's build is in flight. Wait only while the server says it
        // is building, and retry the exact pinned URL; never substitute latest.
        const remaining = buildWaitMs - (now() - fetchStarted);
        if (remaining <= 0 || !/Old version unavailable|Not found|HTTP (?:404|503)|built.*unavailable/i.test(error.message || '')) throw error;
        const status = await serverFetch(`/api/projects/${encodeURIComponent(projectName)}/build/status`);
        if (status?.status !== 'building') throw error;
        await sleep(Math.min(1000, remaining));
      }
    }
  } catch (e) {
    const waited = Math.round((now() - fetchStarted) / 1000);
    throw new Error(version7
      ? `deck: cannot fetch "${entry.file}" at version ${version7} after waiting ${waited} s for the server to serve or rebuild it (${e.message}). The recorded builds are listed by project_version.`
      : `deck: cannot fetch built deck "${entry.file}" (${e.message}).`);
  }
  const fetchMs = now() - fetchStarted;
  if (typeof deckHtml !== 'string' || !deckHtml.includes('<section')) {
    throw new Error(`deck: built file "${entry.file}" is not deck HTML.`);
  }
  const { slides, width } = parseRevealSlides(deckHtml);
  if (!slides.length) {
    throw new Error(`deck: "${entry.file}" contains no reveal slides.`);
  }
  return {
    deckFile: entry.file,
    sourceFile: entry?.source?.file || null,
    sourceRevision: version7 ? `version ${version7}` : ((pinRevision ? entry?.build?.sourceRevision : info?.sourceRevision) || 'unknown'),
    buildId: version7 ? `shadow-${version7}` : (entry?.build?.buildId || 'unknown'),
    pageEntry: entry,
    deckHtml,
    slides,
    width,
    version: version7,
    rebuiltMs: version7 && fetchMs > VERSION_REBUILT_AFTER_MS ? fetchMs : null,
  };
}

function readDeckPngBytes(entry, state) {
  const file = entry?.pngDir ? path.join(entry.pngDir, state.pngFile) : null;
  if (!file || !fs.existsSync(file)) throw new Error('captured PNG bytes missing from local store');
  const buf = fs.readFileSync(file);
  if (!buf.length) throw new Error('captured PNG file is empty');
  return buf;
}

function readDeckFigurePngBytes(entry, fig) {
  const file = entry?.pngDir && fig?.pngFile ? path.join(entry.pngDir, fig.pngFile) : null;
  if (!file || !fs.existsSync(file)) throw new Error('captured figure PNG bytes missing from local store');
  const buf = fs.readFileSync(file);
  if (!buf.length) throw new Error('captured figure PNG file is empty');
  return buf;
}

function stateStoredBytes(st) {
  const base = st?.pngBytes || 0;
  const figs = Array.isArray(st?.figures)
    ? st.figures.reduce((sum, f) => sum + (f?.pngBytes || 0), 0)
    : 0;
  return base + figs;
}

function viewUploadCache(recordPath, artifactId) {
  return {
    read: () => loadPointerRecord(recordPath).captures?.[artifactId]?.viewUploads || {},
    write: urls => {
      const record = loadPointerRecord(recordPath);
      const entry = record.captures?.[artifactId];
      if (!entry) return; // Eviction does not invalidate already uploaded results.
      entry.viewUploads = { ...entry.viewUploads, ...urls };
      savePointerRecord(recordPath, record);
    },
  };
}

  async function readSource(args, { withIdentity = false, readableFiles } = {}) {
    // History versions belong to the server's snapshot repository; explicit
    // source revisions belong to the owning checkout. Neither reads local files.
    const doc = args?.project;
    if (!doc) return { content: [{ type: 'text', text: 'ref: `project` is required.' }], isError: true };
    const provenance = args.include === 'provenance';
    if (provenance && doc !== process.env.VITE_TLDA_PROVENANCE_PROJECT) {
      return { isError: true, content: [{ type: 'text', text: 'ref: passage history is limited to the selected preview project.' }] };
    }
    if (!provenance && args.target !== undefined && (!args.ref || args.startLine > 0)) {
      return { isError: true, content: [{ type: 'text', text: 'ref: target requires a label lookup.' }] };
    }
    if (args.version !== undefined && args.sourceRevision !== undefined) {
      return { content: [{ type: 'text', text: 'ref: choose version (project history) or sourceRevision (checkout source), not both.' }], isError: true };
    }
    if (args.sourceRevision !== undefined && (typeof args.sourceRevision !== 'string' || !/^[0-9a-f]{7,40}$/i.test(args.sourceRevision))) {
      return { content: [{ type: 'text', text: 'ref: sourceRevision must be a source Git commit hash (7–40 hexadecimal characters).' }], isError: true };
    }
    let cfg;
    try { cfg = await serverFetch(`/api/projects/${encodeURIComponent(doc)}`); }
    catch (e) { return { content: [{ type: 'text', text: projectMetadataFailure('ref', doc, e) }], isError: true }; }
    // The paper the last build made, else the first declared root, as stored:
    // a project has no main file.
    const declaredRoots = (Array.isArray(cfg.documentRoots) ? cfg.documentRoots.map(r => typeof r === 'string' ? r : r?.path).filter(Boolean) : []);
    const mainFile = cfg.targets?.[0]?.mainFile || declaredRoots[0] || null;
    const file = args.file || mainFile;
    if (!file) return { content: [{ type: 'text', text: `read_project: no file given and project "${doc}" declares no document root.` }], isError: true };
    let relFile = String(file).replaceAll('\\', '/').replace(/^\.\/+/, '');
    if (path.posix.isAbsolute(relFile) || path.win32.isAbsolute(relFile) || relFile.includes('\0') || relFile.split('/').includes('..')) {
      return { content: [{ type: 'text', text: `read_project: file must be project-relative: ${file}` }], isError: true };
    }

    if (args.whole !== undefined) {
      try {
        return await readWholeSource(args, relFile, serverFetch, readableFiles);
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: `ref: ${doc}/${relFile} at ${args.sourceRevision || '(no revision)'}: ${error.message}` }] };
      }
    }
    let sourceRevision = null;
    let historyVersion = null;
    let historicalInput = null;
    let producerAcceptSeq = null;
    let matchedSource;
    let stampedMap = false;
    async function passage(target, file, line, producer) {
      if (!producer || !target || !producer.input || !producer.sourceRevision || !producer.acceptSeq) {
        return { isError: true, content: [{ type: 'text', text: 'ref: this passage has no verified published build.' }] };
      }
      const { sourceRevision, input, acceptSeq } = producer;
      const params = new URLSearchParams({ target, file, line, sourceRevision, input, acceptSeq });
      try {
        const history = await serverFetch(`/api/projects/${encodeURIComponent(doc)}/history/passage?${params}`);
        return { content: [{ type: 'text', text: JSON.stringify(history, null, 2) }], structuredContent: history };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: `ref: ${file} line ${line} at ${sourceRevision}: ${error.message}` }] };
      }
    }
    if (provenance && (!args.ref || args.startLine > 0)) {
      const target = projectTargets(cfg)?.find(t => t.texBase === args.target);
      if (!target || !args.file || args.ref || !Number.isSafeInteger(args.startLine) || args.startLine < 1 || args.version || args.sourceRevision) {
        return { isError: true, content: [{ type: 'text', text: 'ref: provenance needs a compiled label or a current target, file and startLine.' }] };
      }
      try {
        const map = await serverFetch(`/docs/${encodeURIComponent(doc)}/${encodeURIComponent(target.texBase)}-source-map.json`);
        return passage(target.texBase, relFile, args.startLine,
          map.publication?.sourceRevision === cfg.sourceRevision ? map.publication : null);
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: `ref: ${target.texBase} source map unavailable: ${error.message}` }] };
      }
    }
    const transcript = relFile === VOICE_TRANSCRIPT;
    if (transcript && (withIdentity || args.version || args.sourceRevision || args.ref || args.include)) {
      return { isError: true, content: [{ type: 'text', text: 'ref: the Voice transcript has live lines only, without source revisions or labels.' }] };
    }
    const fetchSource = async (sourceFile) => {
      if (transcript) return serverFetch(voiceTranscriptUrl(doc));
      if (args.version) {
        const result = await serverFetch(`/api/projects/${encodeURIComponent(doc)}/history/shadow/source?version=${encodeURIComponent(args.version)}&file=${encodeURIComponent(sourceFile)}`);
        historyVersion = result.version;
        if (args.ref) sourceRevision = result.sourceRevision ?? null;
        historicalInput = result.input;
        producerAcceptSeq = result.producerAcceptSeq;
        return result.content;
      }
      const url = `/api/projects/${encodeURIComponent(doc)}/source/${encodeURIComponent(sourceFile)}`
        + (args.sourceRevision ? `?revision=${encodeURIComponent(args.sourceRevision)}` : '');
      // As it is written: the client would take a file apart that is JSON, such as a Lean check's record.
      const response = await serverFetch(url, { raw: true });
      // A subsequent lean_build can pin the exact source this agent read.
      if (!withIdentity && !args.sourceRevision && args.include !== 'location' && !stampedMap && !sourceFile.endsWith('.lean')) {
        const text = await response.text();
        if (response.ok) return text;
        let body = text;
        try { body = JSON.parse(text); } catch { /* not an error of the server's own, which is JSON */ }
        throw Object.assign(new Error(body?.error || text || `HTTP ${response.status}`), { status: response.status, body });
      }
      if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status} reading ${sourceFile}`), { status: response.status });
      sourceRevision = response.headers.get('X-TLDA-Source-Revision');
      if (args.ref && args.sourceRevision && !sourceRevision?.toLowerCase().startsWith(args.sourceRevision.toLowerCase())) {
        throw new Error('source response does not match the requested revision');
      }
      if (!sourceRevision && (withIdentity || args.sourceRevision)) throw new Error('source response has no revision identity');
      return response.text();
    };

    // ref/label shorthand → anchor line. The source map's labels come from the
    // .aux file, which records page/number/title but NOT the source line — so we
    // resolve the line from the actual `\label{...}` location in source.
    let anchorLine = 0;
    let resolvedRef = null;
    let refNote = '';
    let linkNote = '';
    const historyLink = /^[0-9a-f]{7,40}$/i.test(args.version || '') ? args.version.slice(0, 7).toLowerCase() : null;
    if (args.ref && !(args.startLine > 0)) {
      // Labels live in per-target source maps; a label resolves through the
      // root that defines it. Without recorded targets this is the one
      // legacy main-file map read.
      const targets = projectTargets(cfg);
      const firstTex = declaredRoots.find(root => /\.tex$/i.test(root));
      const bases = targets ? targets.map(t => t.texBase) : [String(firstTex || 'main').replace(/\.tex$/, '').split('/').pop()];
      const sourceMaps = [];
      let fetchError = null;
      for (const texBase of bases) {
        try {
          sourceMaps.push({ texBase, map: await serverFetch(`/docs/${encodeURIComponent(doc)}/${encodeURIComponent(texBase)}-source-map.json`) });
        } catch (e) { fetchError ??= e; }
      }
      const pinned = Boolean(args.version || args.sourceRevision);
      if (!pinned && args.include !== 'location' && sourceMaps.length === 0) {
        return { content: [{ type: 'text', text: `read_project: ref lookup unavailable for ${doc} (${fetchError?.message || 'not found'} — build the project first).` }], isError: true };
      }
      const q = String(args.ref).trim();
      const rootOf = base => targets?.find(t => t.texBase === base)?.mainFile ?? (!targets ? firstTex : null);
      const filesOf = ({ texBase, map }) => [rootOf(texBase), ...Object.values(map?.pages || {}).flat().map(row => row?.file)];
      const scoped = args.target !== undefined || Boolean(args.file);
      if (args.target !== undefined && !bases.includes(args.target)) {
        return { isError: true, content: [{ type: 'text', text: 'ref: unknown target for this project.' }] };
      }
      const selectedMaps = sourceMaps.filter(item => (args.target === undefined || args.target === item.texBase) &&
        (!args.file || filesOf(item).includes(relFile)));
      if (args.target !== undefined && args.file && !selectedMaps.length) {
        return { isError: true, content: [{ type: 'text', text: 'ref: source file is not recorded in the selected target.' }] };
      }
      const match = resolveLabelAcrossRoots(selectedMaps, q);
      let resolvedMatch = match;
      if (!resolvedMatch && !pinned && args.include !== 'location') {
        const suffix = bases.length > 1 ? `'s source maps (checked ${bases.join(', ')})` : `'s source map`;
        return { content: [{ type: 'text', text: `read_project: ref "${q}" not found in ${doc}${suffix}.` }], isError: true };
      }
      let e = resolvedMatch?.entry ?? { label: q };
      const targetMap = sourceMaps.find(item => item.texBase === resolvedMatch?.texBase)?.map;
      let publication = targetMap?.publication;
      stampedMap = Boolean(publication);
      const exact = entry => entry.label === q || entry.number === q;
      const predicate = resolvedMatch && exact(e) ? exact : entry => entry.label?.includes(q) || entry.number?.includes(q);
      let matches = selectedMaps.flatMap(item => (item.map.labels || []).filter(predicate).map(entry => ({ ...item, entry })));
      const strict = scoped || matches.length > 1 || pinned || args.include === 'location' || Boolean(publication);
      if (matches.length > 1) stampedMap = true;
      const verifies = (item, hit) => {
        const p = item?.map?.publication;
        return p && filesOf(item).includes(hit.file) && p.project === doc && p.root === rootOf(item.texBase) &&
          p.target === item.texBase && /^[0-9a-f]{40}$/.test(p.input) && /^[0-9a-f]{40}$/.test(p.sourceRevision) &&
          Number.isSafeInteger(p.acceptSeq) && p.acceptSeq > 0 && p.sourceRevision === hit.sourceRevision &&
          (!args.version || (p.input === hit.historicalInput && p.acceptSeq === hit.producerAcceptSeq));
      };
      let found = null;
      try {
        const pinnedFile = pinned && Boolean(args.file);
        const { files = [] } = pinnedFile ? {} : await serverFetch(`/api/projects/${encodeURIComponent(doc)}/files`);
        // Every root's rendered files: the source maps' page index carries
        // each target's .tex files with their project-relative paths, which
        // the bare file listing does not include for TeX projects.
        const mapFiles = sourceMaps.flatMap(({ map }) =>
          Object.values(map?.pages || {}).flat().map(entry => entry?.file))
        const inventory = [mainFile, ...(targets || []).map(t => t.mainFile), ...files, ...mapFiles];
        const selectedFiles = args.file ? [relFile] : args.target !== undefined ? selectedMaps.flatMap(filesOf) : inventory;
        const candidates = [...new Set(selectedFiles)].filter(candidate => typeof candidate === 'string' &&
          candidate.endsWith('.tex') && !path.win32.isAbsolute(candidate) && !candidate.startsWith('/') && !candidate.includes('\\') &&
          !candidate.includes('\0') && !candidate.split('/').includes('..') &&
          (pinnedFile || inventory.includes(candidate)));
        const labels = [...new Set([...(pinned ? [q] : []), ...matches.map(item => item.entry.label), e.label])];
        const patterns = labels.map(label => {
          const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp(String.raw`\\label\s*\{\s*${escaped}\s*\}`);
        });
        const hits = new Map();
        for (const candidate of candidates) {
          let text;
          try { text = await fetchSource(candidate); }
          catch (error) { if (error.status === 404) continue; throw error; }
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const code = lines[i].replace(/(^|[^\\])((?:\\\\)*)%.*/, '$1$2');
            for (let j = 0; j < patterns.length; j++) {
              if (!patterns[j].test(code)) continue;
              const label = labels[j];
              if (!hits.has(label)) hits.set(label, []);
              hits.get(label).push({ label, file: candidate, line: i + 1, sourceRevision, historicalInput, producerAcceptSeq, text });
            }
            if (!strict && hits.size) break;
          }
          if (!strict && hits.size) break;
        }
        if (matches.length > 1) {
          const candidates = [];
          for (const item of matches) {
            const declarations = (hits.get(item.entry.label) || []).filter(hit => filesOf(item).includes(hit.file));
            for (const hit of declarations) {
              // A file selector must resolve a single declaration within its file.
              if (declarations.some(other => other !== hit && other.file === hit.file)) continue;
              const choice = { target: item.texBase, root: rootOf(item.texBase), file: hit.file, line: hit.line,
                label: hit.label, sourceRevision: hit.sourceRevision, compiledPageStatus: 'unavailable' };
              if (declarations.length === 1 && verifies(item, hit)) {
                const { sourceRevision, input, acceptSeq } = item.map.publication;
                Object.assign(choice, { compiledPageStatus: 'verified', number: item.entry.number,
                  localPage: item.entry.page, producer: { sourceRevision, input, acceptSeq } });
              }
              candidates.push(choice);
            }
          }
          const matchedLabels = [...new Set(matches.map(item => item.entry.label))];
          const uniqueSourceHits = [
            ...new Map(
              matchedLabels
                .flatMap(label => hits.get(label) || [])
                .map(hit => [`${hit.file}:${hit.line}`, hit]),
            ).values(),
          ];
          const uniqueCandidateLocations = new Set(candidates.map(choice => `${choice.file}:${choice.line}`));
          const canDedupSourceRead = !provenance && args.include !== 'location'
            && uniqueSourceHits.length === 1
            && uniqueCandidateLocations.size <= 1
            && (uniqueCandidateLocations.size === 0 || uniqueCandidateLocations.has(`${uniqueSourceHits[0].file}:${uniqueSourceHits[0].line}`));
          if (!canDedupSourceRead) {
            return { isError: true, content: [{ type: 'text', text: `ref: ambiguous compiled label "${q}". Source choices: ${JSON.stringify(candidates)}` }],
              structuredContent: { candidates } };
          }
          const singleHit = uniqueSourceHits[0];
          const preferred = matches.find(item => item.entry.label === singleHit.label && verifies(item, singleHit))
            ?? matches.find(item => item.entry.label === singleHit.label && filesOf(item).includes(singleHit.file))
            ?? matches.find(item => item.entry.label === singleHit.label)
            ?? matches[0];
          resolvedMatch = { texBase: preferred.texBase, entry: preferred.entry };
          e = preferred.entry;
          publication = preferred.map?.publication;
          matches = [preferred];
        }
        const declarations = labels.map(label => hits.get(label)).find(Boolean) || [];
        if (declarations.length > 1) throw new Error(`ambiguous source declaration for ${q}`);
        found = declarations[0];
        matchedSource = found?.text;
      } catch (e) {
        return { content: [{ type: 'text', text: `read_project: failed to resolve ref "${q}" in ${doc}: ${e.message}` }], isError: true };
      }
      if (!found && (!resolvedMatch || pinned)) return { isError: true, content: [{ type: 'text', text: `ref: no source declaration found for "${q}" in the selected source.` }] };
      if (!found) return { content: [{ type: 'text', text: `read_project: ref "${q}" matched label ${e.label} (p.${e.page}) but its \\label{} line wasn't found in the source files — the project may need a rebuild.` }], isError: true };
      anchorLine = found.line;
      relFile = found.file;   // read the file the label actually lives in
      sourceRevision = found.sourceRevision;
      const root = rootOf(resolvedMatch?.texBase);
      const verified = matches.length === 1 && verifies(matches[0], found);
      const compiled = found.label === e.label && (!strict || matches.length === 1) && (verified || (!publication && !pinned));
      if (!compiled && found.label !== q) {
        return { isError: true, content: [{ type: 'text', text: `ref: no verified compiled match for "${q}" at the selected source; use the exact source label.` }] };
      }
      const localPage = compiled ? e.page ?? null : null;
      const viewerPage = verified && compiled ? joinedViewerPage(sourceMaps, targets, publication, localPage) : null;
      resolvedRef = { query: q, label: found.label, number: compiled ? e.number || null : null, page: localPage,
        localPage, viewerPage, pageConvention: localPage === null ? null : 'target-local',
        compiledPageStatus: localPage === null ? 'unavailable' : verified ? 'verified' : 'legacy-unverified',
        target: compiled ? resolvedMatch.texBase : null, root: compiled ? root : null,
        ...(verified && compiled && { producer: { sourceRevision, input: publication.input, acceptSeq: publication.acceptSeq } }),
        file: found.file, line: found.line };
      refNote = ` (ref "${q}" → ${resolvedRef.number || found.label} @ ${found.file}:${found.line})`;
      if (!compiled) refNote += ' [compiled page unavailable]';
      // The link a reader clicks to go to the item in the paper. A later
      // target's label names its target.
      if (compiled) {
        resolvedRef.link = paperItemMarkdownLink({ project: doc, label: found.label, type: e.type, number: resolvedRef.number, history: historyLink,
          target: bases.length > 1 && resolvedMatch.texBase !== bases[0] ? resolvedMatch.texBase : null });
        linkNote = `\nLink it in chat: ${resolvedRef.link}`;
      }
    }
    if (provenance && resolvedRef) return passage(resolvedRef.target, relFile, anchorLine, resolvedRef.producer);
    if (args.include === 'location' && resolvedRef) {
      return { content: [{ type: 'text', text: JSON.stringify({ project: doc, version: args.version || null, ...(sourceRevision && { sourceRevision }), ...resolvedRef }, null, 2) }] };
    }

    // Read current source or a past source directly from the store server.
    let data, versionNote = '';
    try {
      data = matchedSource ?? await fetchSource(relFile);
      if (args.version) versionNote = ` @${args.version}`;
    } catch (e) {
      return { content: [{ type: 'text', text: `read_project: couldn't read ${relFile}${args.version ? ` @${args.version}` : ''}${args.sourceRevision ? ` revision ${args.sourceRevision}` : ''}: ${e.message}` }], isError: true };
    }

    const allLines = data.split('\n');
    if (transcript && allLines.at(-1) === '') allLines.pop();
    const total = allLines.length;
    // Window: a ref anchors a focused window (a few lines above + ~80 tall); a
    // plain read uses startLine + a 400-line page. `before`/`lines` override.
    let off, count;
    if (anchorLine > 0) {
      const before = args.before >= 0 ? args.before : 3;
      off = Math.max(0, anchorLine - 1 - before);
      count = args.lines > 0 ? args.lines : 80;
    } else {
      off = args.startLine > 0 ? args.startLine - 1 : 0;
      count = args.lines > 0 ? args.lines : 400;
      if (transcript && !args.startLine && !args.endLine) off = Math.max(0, total - count);
    }
    if (withIdentity && off >= total) return { isError: true, content: [{ type: 'text', text: `Requested line ${off + 1} is beyond the source's ${total} lines.` }] };
    let end = args.endLine > 0 ? Math.min(args.endLine, total) : Math.min(off + count, total);
    let body = allLines.slice(off, end).join('\n');
    let capNote = '';
    const MAX = 60000;
    if (body.length > MAX && withIdentity) {
      const selected = [];
      let used = 0;
      for (let index = off; index < end; index++) {
        const size = allLines[index].length + (selected.length ? 1 : 0);
        if (used + size > MAX) break;
        selected.push(allLines[index]); used += size;
      }
      if (!selected.length) return { isError: true, content: [{ type: 'text', text: `Source line ${off + 1} exceeds the ${MAX}-character response budget.` }] };
      end = off + selected.length;
      body = selected.join('\n');
    } else if (body.length > MAX) { body = body.slice(0, MAX); capNote = `\n→ output capped at ${MAX} chars — narrow the range with endLine.`; }
    let displayBody = body;
    if (!transcript) {
      const lineWidth = String(Math.max(end, 1)).length;
      const numbered = [];
      for (let index = off; index < end; index++) {
        const lineText = allLines[index];
        numbered.push(`${String(index + 1).padStart(lineWidth, ' ')}:${lineText ? ` ${lineText}` : ''}`);
      }
      displayBody = numbered.join('\n');
      if (!withIdentity && displayBody.length > MAX) {
        displayBody = displayBody.slice(0, MAX);
        capNote = `\n→ output capped at ${MAX} chars — narrow the range with endLine.`;
      }
    }
    const pageNote = end < total ? `\n→ ${total - end} more lines — call again with startLine=${end + 1}.` : '';
    // Opens this version beside the paper as it is now.
    if (historyLink && !resolvedRef?.link) linkNote = `\nLink this version in chat: ${projectVersionMarkdownLink({ project: doc, history: historyLink })}`;
    const header = `${doc}/${relFile}${versionNote}${refNote} — lines ${off + 1}–${end} of ${total}:`;
    return { content: [{ type: 'text', text: `${header}${sourceRevision ? ` revision ${sourceRevision}` : ''}${linkNote}\n${displayBody}${capNote}${pageNote}` }],
      ...(withIdentity && { structuredContent: { project: doc, file: relFile, ...(args.version ? { version: historyVersion } : { sourceRevision }), startLine: off + 1, endLine: end, totalLines: total, hasMore: end < total || Boolean(capNote), content: body } }) };
  }

  async function runDeckRead(project, args, { info } = {}) {
    let resolved;
    try {
      resolved = await resolveDeckForRead(project, {
        deckFile: args?.deckFile,
        info,
        version: args?.version,
        ...(args?.pinRevision !== undefined ? { pinRevision: args.pinRevision } : {}),
      });
    } catch (e) {
      return { content: [{ type: 'text', text: e.message }], isError: true };
    }
    const selectionArgs = { range: args?.range, title: args?.title, slideId: args?.slideId, fragments: args?.fragments };
    const selection = resolveSelection(resolved.slides, selectionArgs);
    if (selection.error) {
      const extra = selection.candidates
        ? `\nCandidates:\n${selection.candidates.map(c => `- slide ${c.slideIndex}${c.title !== undefined ? ` ${JSON.stringify(c.title)}` : ''}${c.slideId !== undefined ? ` id "${c.slideId}"` : ''} (h${c.indexh}v${c.indexv})`).join('\n')}`
        : '';
      return { content: [{ type: 'text', text: `view: ${selection.error}${extra}` }], isError: true };
    }
    const wantedSlides = selection.slides.map(s => s.index + 1);
    const fullDeck = selection.slides.length === resolved.slides.length
      && selection.slides.every((slide, index) => slide.index === index)
      && selection.frames === null;
    // Artifact identity: served bytes + bridge + walk + runner + capture
    // opts. Any unknown refuses: reuse must never serve states it cannot pin.
    // The capture opts come from the request's resolution (default full, which
    // is byte-identical to captures from before the parameter existed).
    let captureOpts;
    try {
      captureOpts = resolveCaptureOpts(args?.resolution);
    } catch (e) {
      return { content: [{ type: 'text', text: `view: ${e.message}` }], isError: true };
    }
    const resolution = args?.resolution ?? 'full';
    const bridge = extractSlidesBridge(resolved.deckHtml);
    if (!bridge) {
      return { content: [{ type: 'text', text: `view: served deck "${resolved.deckFile}" carries no recognizable slides bridge; refusing unpinned capture.` }], isError: true };
    }
    const walkVersion = readWalkVersion(PROJECT_ROOT);
    if (walkVersion == null) {
      return { content: [{ type: 'text', text: 'view: walk source unreadable in this checkout; refusing unpinned capture.' }], isError: true };
    }
    const runnerSha = readRunnerSha(PROJECT_ROOT);
    if (runnerSha == null) {
      return { content: [{ type: 'text', text: 'view: runner source unreadable in this checkout; refusing unpinned capture.' }], isError: true };
    }
    const identity = {
      project,
      deckFile: resolved.deckFile,
      sourceFile: resolved.sourceFile,
      sourceRevision: resolved.sourceRevision,
      buildId: resolved.buildId,
      deckBytes: sha256Hex(resolved.deckHtml),
      bridgeSha: sha256Hex(bridge),
      walkVersion,
      runnerSha,
      capture: captureOpts,
    };
    // Freshness boundary before either path: untracked decks error upfront
    // here, never preparing endlessly nor reusing blindly as current.
    const unsupported = unsupportedIdentity(identity);
    if (unsupported) {
      return { content: [{ type: 'text', text: `view: cannot capture deck "${resolved.deckFile}" in project "${project}": ${unsupported}` }], isError: true };
    }
    // Marks drawn on the deck, laid over the captured slides. They are part of
    // what the pixels show, so they are part of the artifact's identity.
    let overlay = null;
    let annotationNote = null;
    if (args?.annotations !== undefined && args.annotations !== false) {
      let types;
      let records;
      try {
        types = annotationShapeTypes(args.annotations);
        records = await serverFetch(`/api/projects/${encodeURIComponent(project)}/shapes`);
      } catch (e) {
        return { content: [{ type: 'text', text: `view: ${e.message.startsWith('annotations') || e.message.startsWith('unknown annotation') ? e.message : `cannot read the canvas marks of "${project}" (${e.message})`}` }], isError: true };
      }
      const page = findDeckStripPage(Array.isArray(records) ? records : [], resolved.deckFile);
      const wantedIndexes = new Set(selection.slides.map(s => s.index));
      const bySlide = page
        ? deckAnnotationOverlays(records, { page, width: resolved.width, types, slides: resolved.slides })
        : new Map();
      const slidesWithMarks = [...bySlide].filter(([index]) => wantedIndexes.has(index)).sort((a, b) => a[0] - b[0]);
      overlay = {
        defs: OVERLAY_DEFS,
        slides: slidesWithMarks.map(([index, entry]) => {
          const slide = resolved.slides.find(s => s.index === index);
          return { index, id: slide?.id || null, h: slide?.indexh, v: slide?.indexv, svg: entry.svg };
        }),
      };
      identity.overlaySha = sha256Hex(JSON.stringify(overlay));
      annotationNote = !page
        ? `Annotations: none drawn; "${project}" has no presentation strip for ${resolved.deckFile} on its canvas.`
        : slidesWithMarks.length
          ? `Annotations drawn over the slides (marks on the canvas now, placed on their slides at this build): ${slidesWithMarks.map(([index, entry]) => `slide ${index + 1}: ${Object.entries(entry.kinds).map(([kind, n]) => `${n} ${kind}`).join(', ')}`).join('; ')}. Stroke widths are approximate.`
          : 'Annotations: none on the selected slides.';
    }
    let captureNote = null;
    const withAnnotationNote = r => {
      const rebuildNote = resolved.rebuiltMs
        ? `Version ${resolved.version} had no stored build, so the server rebuilt it for this call (${Math.round(resolved.rebuiltMs / 1000)} s).`
        : null;
      const notes = [rebuildNote, annotationNote, captureNote].filter(Boolean);
      return (notes.length && Array.isArray(r?.content) && !r.isError)
        ? { ...r, content: [{ type: 'text', text: notes.join('\n') }, ...r.content] }
        : r;
    };
    const recordPath = pointerRecordPath(CONFIG_DIR, getActiveEnvName());
    // Ready path: one manifest covering every requested (slide, frame),
    // served pinned to the artifact walked — never merged with live
    // overview metadata. Any gap falls through to preparation.
    // The runner and a viewer draw a slide the same since walk 14 (the
    // viewer's rasterizer carries the document's stylesheets and ground), so
    // either one's capture of the same bytes serves any call.
    const findReusable = record => findReusableCapture(record, identity);
    const reusable = findReusable(loadPointerRecord(recordPath));
    if (reusable) {
      try {
        const bySlide = new Map();
        for (const st of reusable.manifest.states) {
          if (!bySlide.has(st.slideIndex)) bySlide.set(st.slideIndex, []);
          bySlide.get(st.slideIndex).push(st);
        }
        const states = [];
        for (const slide of selection.slides) {
          const n = slide.index + 1;
          const have = (bySlide.get(n) || []).sort((a, b) => a.frame - b.frame);
          const total = have.length ? have[0].totalFrames : slide.frames;
          const want = selection.frames || Array.from({ length: total }, (_, i) => i + 1);
          const haveFrames = new Set(have.map(st => st.frame));
          if (!want.every(f => haveFrames.has(f))) {
            throw new Error(`slide ${n} is missing one or more requested reader frames`);
          }
          const wantSet = new Set(want);
          states.push(...have.filter(st => wantSet.has(st.frame)));
        }
        const t0 = Date.now();
        const bytesByKey = new Map();
        for (const st of states) {
          bytesByKey.set(`${st.slideIndex}:${st.frame}:${st.tabPane || ''}`, readDeckPngBytes(reusable, st));
        }
        const { content } = assembleDeckReadBlocks({
          states,
          manifest: { artifactId: reusable.artifactId, capturedAt: reusable.capturedAt, identity: reusable.identity },
          pngBytesFor: (st) => bytesByKey.get(`${st.slideIndex}:${st.frame}:${st.tabPane || ''}`),
          figureBytesFor: args.layoutOnly ? null : (_st, fig) => readDeckFigurePngBytes(reusable, fig),
        });
        process.stderr.write(`[mcp] view ready: ${project} slides ${wantedSlides.join(',')} (${states.length} states) in ${Date.now() - t0}ms\n`);
        return withAnnotationNote({ content, uploadCache: viewUploadCache(recordPath, reusable.artifactId),
          provenance: { artifactId: reusable.artifactId, identity: reusable.identity, selection, capturedAt: reusable.capturedAt } });
      } catch (e) {
        process.stderr.write(`[mcp] view reusable artifact unusable, preparing: ${e.message}\n`);
      }
    }
    // Miss path: restricted classes refuse (captures persist box-locally,
    // never to network storage).
    const refused = captureRefusal({ projectName: project, pageEntry: resolved.pageEntry });
    if (refused) return { content: [{ type: 'text', text: `view: ${refused}` }], isError: true };
    const startedAt = Date.now();
    const selectionSpec = wantedSlides.join(',');
    const fragmentsSpec = selection.frames ? selection.frames.join(',') : null;
    const preparation = (async () => {
      let tmpDir = null;
      try {
        const artifactsRoot = captureArtifactsRoot(CONFIG_DIR, getActiveEnvName());
        return await withDeckCaptureLock(artifactsRoot, async () => {
          const lockedReusable = findReusable(loadPointerRecord(recordPath));
          if (lockedReusable) {
            try {
              const bySlide = new Map();
              for (const st of lockedReusable.manifest.states) {
                if (!bySlide.has(st.slideIndex)) bySlide.set(st.slideIndex, []);
                bySlide.get(st.slideIndex).push(st);
              }
              const cachedStates = [];
              let allPresent = true;
              for (const slide of selection.slides) {
                const n = slide.index + 1;
                const have = (bySlide.get(n) || []).sort((a, b) => a.frame - b.frame);
                const total = have.length ? have[0].totalFrames : slide.frames;
                const want = selection.frames || Array.from({ length: total }, (_, i) => i + 1);
                const haveFrames = new Set(have.map(st => st.frame));
                if (!want.every(f => haveFrames.has(f))) {
                  allPresent = false;
                  break;
                }
                const wantSet = new Set(want);
                cachedStates.push(...have.filter(st => wantSet.has(st.frame)));
              }
              if (allPresent && cachedStates.length > 0) {
                const bytesByKey = new Map();
                for (const st of cachedStates) {
                  bytesByKey.set(`${st.slideIndex}:${st.frame}:${st.tabPane || ''}`, readDeckPngBytes(lockedReusable, st));
                }
                return withAnnotationNote({
                    ...assembleDeckReadBlocks({
                      states: cachedStates,
                      manifest: { artifactId: lockedReusable.artifactId, capturedAt: lockedReusable.capturedAt, identity: lockedReusable.identity },
                      pngBytesFor: (st) => bytesByKey.get(`${st.slideIndex}:${st.frame}:${st.tabPane || ''}`),
                      figureBytesFor: args.layoutOnly ? null : (_st, fig) => readDeckFigurePngBytes(lockedReusable, fig),
                    }),
                    uploadCache: viewUploadCache(recordPath, lockedReusable.artifactId),
                    provenance: { artifactId: lockedReusable.artifactId, identity: lockedReusable.identity, selection, capturedAt: lockedReusable.capturedAt },
                  });
              }
            } catch {
              // Fall through to fresh capture when cached bytes are unreadable
            }
          }
          tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-deck-capture-'));
        const explicitHuman = typeof args?.human === 'string' && args.human.trim() ? args.human.trim() : null;
        const callerAgentId = typeof args?.agentId === 'string' && args.agentId.trim() ? args.agentId.trim() : null;
        const metaByIndex = new Map(resolved.slides.map(s => [s.index + 1, s]));
        const slideMap = wantedSlides.map(slideIndex => {
          const slide = metaByIndex.get(slideIndex);
          return { slideIndex, indexh: slide.indexh, indexv: slide.indexv, id: slide.id };
        });

        let result = null;
        // The headless runner on this box: the fallback when no viewer can
        // take the capture.
        const runRunner = async () => {
          let localRunnerError = null;
          const deckHtmlPath = path.join(tmpDir, 'resolved-deck.html');
          fs.writeFileSync(deckHtmlPath, resolved.deckHtml);
          const overlayPath = overlay ? path.join(tmpDir, 'annotation-overlay.json') : null;
          if (overlayPath) fs.writeFileSync(overlayPath, JSON.stringify(overlay));
          const runnerArgs = [
            path.join(PROJECT_ROOT, 'cli', 'lib', 'deck-capture.mjs'),
            '--server', TLDA_SERVER,
            '--project', project,
            '--deck-file', identity.deckFile,
            '--deck-html', deckHtmlPath,
            ...(overlayPath ? ['--overlay', overlayPath] : []),
            ...(identity.sourceFile ? ['--source-file', identity.sourceFile] : []),
            '--deck-sha', identity.deckBytes,
            '--bridge-sha', identity.bridgeSha,
            '--walk-version', String(identity.walkVersion),
            '--source-revision', identity.sourceRevision,
            '--build-id', identity.buildId,
            '--slides', selectionSpec,
            ...(fragmentsSpec ? ['--fragments', fragmentsSpec] : []),
            '--viewport-w', String(identity.capture.viewportW),
            '--viewport-h', String(identity.capture.viewportH),
            '--dsf', String(identity.capture.dsf),
            '--out', tmpDir,
          ];
          try {
            await withDeckCaptureLock(artifactsRoot, () => new Promise((resolveRun, rejectRun) => {
              const startedAt = Date.now();
              const child = spawn(process.execPath, runnerArgs, { timeout: 600000 });
              let stderr = '';
              child.stderr.on('data', (d) => { stderr += d.toString(); });
              child.on('error', (e) => rejectRun(new Error(`capture spawn failed: ${e.message}`)));
              child.on('close', (code, signal) => {
                if (code === 0) resolveRun();
                else rejectRun(new Error(captureFailureMessage(code, stderr, { signal, elapsedMs: Date.now() - startedAt })));
              });
            }), { key: 'runner', slots: HEADLESS_CAPTURE_SLOTS, owner: { agent: process.env.FLEET_ID || null, project, slides: selectionSpec } });
            result = JSON.parse(fs.readFileSync(path.join(tmpDir, 'result.json'), 'utf8'));
          } catch (runnerErr) {
            localRunnerError = runnerErr;
          }
          if (localRunnerError) throw localRunnerError;
        };

        // The capture runs in a tiny iframe in a viewer's window. The viewer
        // is the named human, else the connected human this agent most
        // recently spoke to (the server's rule).
        const runViewer = async () => {
          try {
            const viewerResp = await serverFetch(`/api/projects/${encodeURIComponent(project)}/viewer-deck-capture`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                human: explicitHuman || null,
                agentId: callerAgentId,
                deckFile: identity.deckFile,
                slides: wantedSlides,
                frames: selection.frames || null,
                slideMap,
                viewportW: identity.capture.viewportW,
                viewportH: identity.capture.viewportH,
                dsf: identity.capture.dsf,
                version: resolved.version || null,
                overlay: overlay || null,
                timeoutMs: VIEWER_CAPTURE_WAIT_MS,
              }),
              // The server holds this request while the viewer's browser
              // walks the slides; the ordinary 10 s limit gave up on every
              // capture longer than that and redid it headless.
              timeoutMs: VIEWER_CAPTURE_WAIT_MS + 15_000,
            });
            if (viewerResp?.ok && Array.isArray(viewerResp.states) && viewerResp.states.length > 0) {
              const viewerWalkVersion = Number.isInteger(viewerResp.walkVersion)
                ? viewerResp.walkVersion
                : (Number.isInteger(viewerResp.walkSummary?.walkVersion) ? viewerResp.walkSummary.walkVersion : null);
              if (!explicitHuman && viewerWalkVersion !== identity.walkVersion) {
                throw new Error(`viewer reported walk version ${viewerWalkVersion ?? 'unknown'}, expected ${identity.walkVersion}`);
              }
              const sourceFileLabel = identity.sourceFile || '(raw html deck: no qmd source)';
              const renderedStates = [];
              for (const st of viewerResp.states) {
                if (!st.pngBase64) throw new Error(`viewer capture returned empty PNG for slide ${st.slideIndex} frame ${st.frame}`);
                const pngName = `slide-${st.slideIndex}-frame-${st.frame}${st.tabPane ? `-tab-${encodeURIComponent(st.tabPane)}` : ''}.png`;
                fs.writeFileSync(path.join(tmpDir, pngName), Buffer.from(st.pngBase64, 'base64'));
                const meta = metaByIndex.get(st.slideIndex);
                if (!meta) throw new Error(`walked slide ${st.slideIndex} is absent from served deck HTML`);
                const blocks = Array.isArray(st.sample?.blocks) ? st.sample.blocks : [];
                const text = renderedFrameText(blocks);
                const materializedFigures = materializeRawFigures(st.sample?.figures, {
                  slideIndex: st.slideIndex,
                  frame: st.frame,
                  tabPane: st.tabPane || null,
                  writePng: (relPath, buf) => {
                    const absOut = path.join(tmpDir, relPath);
                    fs.mkdirSync(path.dirname(absOut), { recursive: true });
                    fs.writeFileSync(absOut, buf);
                  },
                });
                const stateWalkVersion = Number.isInteger(st.walkVersion) ? st.walkVersion : viewerWalkVersion;
                renderedStates.push({
                  ...(stateWalkVersion != null ? { walkVersion: stateWalkVersion } : {}),
                  slideIndex: st.slideIndex,
                  indexh: st.indexh,
                  indexv: st.indexv,
                  slideId: st.slideId,
                  frame: st.frame,
                  ...(st.tabPane ? { tabPane: st.tabPane, tabLabel: st.tabLabel } : {}),
                  totalFrames: st.totalFrames,
                  fragmentResetElapsedMs: st.fragmentResetElapsedMs,
                  title: meta.title,
                  sourceFile: sourceFileLabel,
                  sourceLine: meta.sourceLine,
                  sourceLineIsHeading: meta.sourceLineIsHeading,
                  png: pngName,
                  box: st.slideBox,
                  clip: st.clip,
                  ground: st.ground || '#ffffff',
                  blocks,
                  text,
                  blockCount: blocks.length,
                  ...(materializedFigures.length > 0 ? { figures: materializedFigures } : {}),
                  figureCount: Math.max(
                    materializedFigures.length,
                    st.sample?.figureCount || 0,
                    Array.isArray(st.sample?.pictures) ? st.sample.pictures.length : 0,
                  ),
                  ...(overlay ? { marks: Array.isArray(st.marks) ? st.marks : [] } : {}),
                });
              }
              if (!viewerResp?.ok) throw new Error(viewerResp?.error || viewerResp?.reason || 'the viewer answered without a capture');
              result = {
                ok: true,
                identity: viewerWalkVersion === identity.walkVersion
                  ? identity
                  : { ...identity, walkVersion: viewerWalkVersion },
                assetBytes: {
                  digest: identity.deckBytes,
                  responses: 1,
                  bytes: Buffer.byteLength(resolved.deckHtml, 'utf8'),
                  scope: 'viewer-window-clone',
                },
                walkSummary: {
                  ...(viewerResp.walkSummary || {
                    slideCount: new Set(renderedStates.map(s => s.slideIndex)).size,
                    frameCount: renderedStates.length,
                    finishedAt: new Date().toISOString(),
                  }),
                  ...(viewerWalkVersion != null ? { walkVersion: viewerWalkVersion } : {}),
                },
                states: renderedStates,
              };
            }
          } catch (viewerErr) {
            throw new Error(`viewer deck capture${explicitHuman ? ` for human "${explicitHuman}"` : ''} failed: ${viewerErr.message || String(viewerErr)}`);
          }
          if (!result) throw new Error('the viewer returned no captured states');
        };

        // A viewer first; it draws canvas marks and past versions too. A named
        // human is a requirement: if that viewer fails, the capture fails.
        // Otherwise a viewer that cannot be used falls back to the runner, and
        // the completion says so.
        if (explicitHuman) {
          await runViewer();
        } else {
          try {
            await runViewer();
          } catch (viewerErr) {
            result = null;
            captureNote = `Drawn by the headless capture on this box: no viewer could take it (${viewerErr.message}).`;
            await runRunner();
          }
        }
        if (!result?.ok) throw new Error(result?.error || 'capture reported failure');
        if (identity.overlaySha) result.identity.overlaySha = identity.overlaySha;
        const artifactId = artifactIdFor(result.identity);
        const capturedAt = new Date().toISOString();
        // Box-local retention: move PNGs into the capped artifact dir.
        // Nothing is published to network storage.
        const pngDir = path.join(captureArtifactsRoot(CONFIG_DIR, getActiveEnvName()), artifactId);
        fs.mkdirSync(pngDir, { recursive: true });
        for (const st of result.states) {
          const pngFile = `${path.basename(st.png, '.png')}-${sha256Hex(fs.readFileSync(path.join(tmpDir, st.png)))}.png`;
          fs.renameSync(path.join(tmpDir, st.png), path.join(pngDir, pngFile));
          st.pngFile = pngFile;
          st.pngBytes = fs.statSync(path.join(pngDir, pngFile)).size;
          if (Array.isArray(st.figures) && st.figures.length > 0) {
            for (const fig of st.figures) {
              const srcFig = path.join(tmpDir, fig.relPath);
              const figSha = sha256Hex(fs.readFileSync(srcFig));
              const figFile = `${path.basename(fig.relPath, '.png')}-${figSha}.png`;
              fs.renameSync(srcFig, path.join(pngDir, figFile));
              fig.pngFile = figFile;
              fig.pngBytes = fs.statSync(path.join(pngDir, figFile)).size;
            }
          }
          st.capturedAt = capturedAt;
          delete st.png;
        }
        const record = await withCaptureRecordLock(recordPath, async () => {
        const record = loadPointerRecord(recordPath);
        record.captures = record.captures || {};
        // Same-key entries share one artifact identity (identity excludes
        // selection), so union prior states with the new capture: disjoint
        // ranges accumulate coverage instead of evicting each other. PNG
        // filenames include their content hash, so an overlapping capture
        // cannot overwrite earlier pixels under the same filename.
        const prior = record.captures[artifactId];
        let states = result.states;
        if (prior) {
          for (const st of prior.manifest?.states || []) st.capturedAt = st.capturedAt || prior.capturedAt;
          states = mergeCaptureStates(prior.manifest?.states, result.states);
        }
        const totalBytes = states.reduce((n, st) => n + stateStoredBytes(st), 0);
        record.captures[artifactId] = {
          identity: result.identity,
          artifactId,
          manifest: { states, walkSummary: result.walkSummary, assetBytes: result.assetBytes },
          pngDir,
          capturedAt,
          savedAt: capturedAt,
          bytes: totalBytes,
          viewUploads: prior?.viewUploads || {},
        };
        savePointerRecord(recordPath, record);
        return record;
        });
        const entry = record.captures[artifactId];
        return withAnnotationNote({ ...assembleDeckReadBlocks({ states: result.states,
          manifest: { artifactId, capturedAt, identity: result.identity },
          pngBytesFor: st => readDeckPngBytes(entry, st),
          figureBytesFor: args.layoutOnly ? null : (_st, fig) => readDeckFigurePngBytes(entry, fig) }),
          uploadCache: viewUploadCache(recordPath, artifactId),
          provenance: { artifactId, identity: result.identity, selection, capturedAt } });
        }, { key: artifactIdFor(identity).slice(0, 16), owner: { agent: process.env.FLEET_ID || null, project, slides: selectionSpec } });
      } finally {
        if (tmpDir) {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch (cleanupError) {
            process.stderr.write(`[mcp] deck capture cleanup failed: ${cleanupError.message}\n`);
          }
        }
      }
    })();
    return preparation;
  }

  async function runView(args) {
    const project = args?.project;
    if (!project) return { content: [{ type: 'text', text: 'view: `project` is required.' }], isError: true };
    if (args.pages !== undefined) return runPrintedPages(args);
    const deckStyle = ['range', 'title', 'slideId', 'fragments', 'resolution'].some(k => args?.[k] !== undefined);
    const chapterStyle = args?.lines !== undefined || args?.heading !== undefined;
    if (deckStyle && args?.state !== undefined) {
      return { content: [{ type: 'text', text: 'view: state is supported only for chapter lines/heading selections; deck requests cannot use chapter controls.' }], isError: true };
    }
    if (deckStyle && chapterStyle) {
      return { content: [{ type: 'text', text: 'view: pass either deck selectors (range/title/slideId, optional fragments/resolution) or a chapter selection (lines/heading), not both.' }], isError: true };
    }
    if (!deckStyle && !chapterStyle) {
      return { content: [{ type: 'text', text: 'view: select what to view — decks: exactly one of range, title or slideId (optional fragments, resolution); papers: pages ("3" or "1-3") for the printed pages, or outline: true for how long each section prints; chapters and other served HTML documents: exactly one of lines ("120" or "120-186") or heading (exact heading text).' }], isError: true };
    }
    let info;
    const metadataRequestId = correlateMetadataRequests && deckStyle ? randomUUID() : null;
    try {
      info = await serverFetch(`/api/projects/${project}?include=page-info`, metadataRequestId
        ? { headers: { 'X-Tlda-Request-Id': metadataRequestId } }
        : undefined);
    } catch (e) {
      const message = projectMetadataFailure('view', project, e);
      const requestIdText = metadataRequestId ? ` Request ID: ${metadataRequestId}.` : '';
      return { content: [{ type: 'text', text: `${message}${requestIdText}` }], isError: true };
    }
    const pageInfo = Array.isArray(info?.pageInfo) ? info.pageInfo : [];
    const withMetadataRequestId = result => metadataRequestId
      ? { ...result, provenance: { ...result.provenance, metadataRequestId } }
      : result;
    if (!info?.pages || info.pages === 0) {
      return withMetadataRequestId({ content: [{ type: 'text', text: `view: document "${project}" has no built pages (build status: ${info?.buildStatus || 'unknown'}).` }], isError: true });
    }
    const isDeckEntry = p => p?.variant === 'slides' || (typeof p?.file === 'string' && p.file.endsWith('.html') && Array.isArray(p?.slides));
    const deckEntries = pageInfo.filter(isDeckEntry);
    const htmlEntries = pageInfo.filter(p => typeof p?.file === 'string' && p.file.endsWith('.html') && !isDeckEntry(p));

    if (deckStyle) {
      if (!deckEntries.length) {
        const hint = htmlEntries.length ? '; it has served HTML pages — select those with lines or heading' : '';
        return withMetadataRequestId({ content: [{ type: 'text', text: `view: project "${project}" has no slides deck page${hint}.` }], isError: true });
      }
      const result = await runDeckRead(project, { ...args, deckFile: args?.file ?? args?.deckFile }, { info });
      return withMetadataRequestId(result);
    }

    // Chapter case.
    const normalized = normalizeViewSelection(args);
    if (normalized.error) return { content: [{ type: 'text', text: `view: ${normalized.error}` }], isError: true };
    const selection = normalized.selection;
    if (pageInfo.length === 1 && deckEntries.length === 1
        && (args.file === undefined || String(args.file).startsWith('_assets/'))) {
      let companion;
      try {
        companion = await serverFetch(deckDocPath(encodeURIComponent(project), READER_COMPANION_FILE));
      } catch (e) {
        if (e.status !== 404) {
          return { content: [{ type: 'text', text: `view: cannot resolve reader companion (${e.message}).` }], isError: true };
        }
      }
      if (companion !== undefined) {
        try { htmlEntries.push(readerCompanionPage(companion, deckEntries[0])); }
        catch (e) {
          return { content: [{ type: 'text', text: `view: ${e.message}.` }], isError: true };
        }
      }
    }
    let page;
    if (args?.file !== undefined) {
      const cleanFile = typeof args.file === 'string' ? args.file.replace(/^\.\//, '') : args.file;
      page = htmlEntries.find(p => p.file === cleanFile || p.file === args.file || p?.source?.file === cleanFile);
      if (!page && typeof cleanFile === 'string' && /\.(?:qmd|md|markdown|rmd|tex)$/i.test(cleanFile)) {
        const htmlCandidate = cleanFile.replace(/\.(?:qmd|md|markdown|rmd|tex)$/i, '.html');
        const htmlMatches = htmlEntries.filter(p => p.file === htmlCandidate || (!htmlCandidate.includes('/') && typeof p.file === 'string' && path.posix.basename(p.file) === htmlCandidate));
        if (htmlMatches.length === 1) page = htmlMatches[0];
      }
      // A separately declared Markdown root is a document of this project,
      // not a page of its main manuscript. Resolve it from the same computed
      // document list the app uses, without changing the manuscript's page list.
      if (!page) {
        let documents;
        try {
          ({ documents } = await serverFetch(`/api/projects/${encodeURIComponent(project)}/files`));
        } catch (e) {
          return { content: [{ type: 'text', text: `view: cannot resolve project document ${JSON.stringify(args.file)} (${e.message}).` }], isError: true };
        }
        const document = documents?.find(doc => doc.format === 'markdown' && (doc.outputFile === cleanFile || doc.sourceFile === cleanFile));
        if (document) page = { file: document.outputFile, source: { file: document.sourceFile } };
      }
      if (!page) {
        const listing = htmlEntries.length ? htmlEntries.map(p => JSON.stringify(p.file)).join(', ') : 'none';
        return { content: [{ type: 'text', text: `view: project "${project}" has no served HTML page ${JSON.stringify(args.file)} (HTML pages: ${listing}).` }], isError: true };
      }
    } else if (htmlEntries.length === 1) {
      page = htmlEntries[0];
    } else if (htmlEntries.length === 0) {
      const what = deckEntries.length ? 'its deck page uses deck selectors (range/title/slideId)' : 'paged (SVG/PDF) documents are not viewable yet';
      return { content: [{ type: 'text', text: `view: project "${project}" has no served HTML page for a chapter selection — ${what}.` }], isError: true };
    } else {
      return { content: [{ type: 'text', text: `view: project "${project}" holds ${htmlEntries.length} HTML pages; pass file to select one: ${htmlEntries.map(p => JSON.stringify(p.file)).join(', ')}.` }], isError: true };
    }
    let pageHtml;
    try {
      pageHtml = await serverFetch(deckDocPath(project, page.file));
    } catch (e) {
      return { content: [{ type: 'text', text: `view: cannot fetch served page "${page.file}" (${e.message}).` }], isError: true };
    }
    const pageSha = sha256Hex(pageHtml);
    const bridge = extractMeasurementBridge(pageHtml);
    if (!bridge) {
      return { content: [{ type: 'text', text: `view: served page "${page.file}" carries no measurement bridge (published static pages serve raw build output); it cannot be viewed.` }], isError: true };
    }
    const bridgeSha = sha256Hex(bridge);
    let viewRunnerSha;
    try {
      viewRunnerSha = sha256Hex(fs.readFileSync(path.join(PROJECT_ROOT, 'cli', 'lib', 'document-view-capture.mjs'), 'utf8'));
    } catch {
      return { content: [{ type: 'text', text: 'view: capture driver source unreadable in this checkout; refusing unpinned capture.' }], isError: true };
    }
    const identity = chapterViewIdentity({
      project,
      pageFile: page.file,
      sourceFile: page?.source?.file || null,
      sourceRevision: ((pinRenderedRevision || page.readerCompanion) ? page?.build?.sourceRevision : info?.sourceRevision) || 'unknown',
      buildId: page?.build?.buildId || 'unknown',
      pageSha,
      bridgeSha,
      runnerSha: viewRunnerSha,
      candidates: CHAPTER_CANDIDATES,
      selection,
      capture: { ...RESOLUTION_PRESETS.full },
    });
    const artifactId = chapterViewArtifactId(identity);
    if (pinRenderedRevision && (identity.sourceRevision === 'unknown' || identity.buildId === 'unknown')) {
      return { isError: true, content: [{ type: 'text', text: 'view: rendered page has no provable source revision/build identity.' }] };
    }
    const viewRecordPath = chapterViewRecordPath(CONFIG_DIR, getActiveEnvName());
    const viewArtifactsRoot = chapterViewArtifactsRoot(CONFIG_DIR, getActiveEnvName());
    const viewDir = path.join(viewArtifactsRoot, artifactId);
    const existing = Object.values(loadPointerRecord(viewRecordPath).captures || {})
      .find(entry => chapterViewIdMatches(entry.identity, identity));
    if (existing) {
      try {
        const stored = JSON.parse(fs.readFileSync(path.join(existing.pngDir, 'result.json'), 'utf8'));
        const mismatch = chapterCaptureMismatches(stored, identity);
        if (mismatch.length) throw new Error(`stored chapter capture identity mismatch: ${JSON.stringify(mismatch)}`);
        const selected = selectViewBlocks(stored.blocks, selection);
        if (selected.error) throw new Error(selected.error);
        const pngBytes = fs.readFileSync(path.join(existing.pngDir, stored.png));
        const text = assembleChapterViewText({
          project, pageFile: identity.pageFile, sourceFile: identity.sourceFile,
          sourceRevision: identity.sourceRevision, buildId: identity.buildId,
          artifactId, capturedAt: existing.capturedAt, selection, blocks: selected.blocks,
          controls: stored.controls, observedState: stored.observedState,
        });
        process.stderr.write(`[mcp] view ready: ${project} ${identity.pageFile} ${selection.describe} (${selected.blocks.length} blocks) from ${artifactId.slice(0, 12)}\n`);
        return { content: [
          { type: 'text', text },
          { type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' },
        ], uploadCache: viewUploadCache(viewRecordPath, artifactId),
          provenance: { artifactId, identity, selection, capturedAt: existing.capturedAt,
          controls: stored.controls, observedState: stored.observedState } };
      } catch (e) {
        process.stderr.write(`[mcp] view reusable chapter capture unusable, preparing: ${e.message}\n`);
      }
    }
    const selectionArgs = selection.heading !== undefined
      ? ['--heading', selection.heading]
      : ['--lines', `${selection.startLine}-${selection.endLine}`];
    return (async () => {
      let tmpDir = null;
      try {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-document-view-'));
        const runnerArgs = [
          path.join(PROJECT_ROOT, 'cli', 'lib', 'document-view-capture.mjs'),
          '--server', TLDA_SERVER,
          '--project', project,
          '--page-file', identity.pageFile,
          ...(identity.sourceFile ? ['--source-file', identity.sourceFile] : []),
          '--page-sha', identity.pageSha,
          '--source-revision', identity.sourceRevision,
          '--build-id', identity.buildId,
          ...selectionArgs,
          ...(selection.state ? ['--state', JSON.stringify(selection.state)] : []),
          '--candidates', identity.candidates,
          '--out', tmpDir,
        ];
        await new Promise((resolveRun, rejectRun) => {
          const child = spawn(process.execPath, runnerArgs, { timeout: 600000 });
          let stderr = '';
          child.stderr.on('data', (d) => { stderr += d.toString(); });
          child.on('error', (e) => rejectRun(new Error(`capture spawn failed: ${e.message}`)));
          child.on('close', (code) => {
            if (code === 0) resolveRun();
            else rejectRun(new Error(captureFailureMessage(code, stderr)));
          });
        });
        const result = JSON.parse(fs.readFileSync(path.join(tmpDir, 'result.json'), 'utf8'));
        if (!result?.ok) throw new Error(result?.error || 'capture reported failure');
        const mismatch = chapterCaptureMismatches(result, identity);
        if (mismatch.length) throw new Error(`chapter MCP/driver identity mismatch before artifact publication: ${JSON.stringify(mismatch)}. Refresh this caller's tlda MCP connection through its normal harness reconnect, then retry the same view request.`);
        fs.mkdirSync(viewDir, { recursive: true });
        for (const f of [result.png || 'capture.png', 'result.json']) {
          fs.renameSync(path.join(tmpDir, f), path.join(viewDir, f));
        }
        const capturedAt = new Date().toISOString();
        const record = loadPointerRecord(viewRecordPath);
        record.captures = record.captures || {};
        record.captures[artifactId] = {
          identity,
          artifactId,
          pngDir: viewDir,
          capturedAt,
          savedAt: capturedAt,
          bytes: fs.statSync(path.join(viewDir, result.png || 'capture.png')).size,
        };
        savePointerRecord(viewRecordPath, record);
        const selected = selectViewBlocks(result.blocks, selection);
        if (selected.error) throw new Error(selected.error);
        const pngBytes = fs.readFileSync(path.join(viewDir, result.png || 'capture.png'));
        const text = assembleChapterViewText({ project, pageFile: identity.pageFile,
          sourceFile: identity.sourceFile, sourceRevision: identity.sourceRevision,
          buildId: identity.buildId, artifactId, capturedAt, selection, blocks: selected.blocks,
          controls: result.controls, observedState: result.observedState });
        return { content: [{ type: 'text', text },
          { type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' }],
          uploadCache: viewUploadCache(viewRecordPath, artifactId),
          provenance: { artifactId, identity, selection, capturedAt,
            controls: result.controls, observedState: result.observedState } };
      } finally {
        if (tmpDir) {
          try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          } catch (cleanupError) {
            process.stderr.write(`[mcp] view capture cleanup failed: ${cleanupError.message}\n`);
          }
        }
      }
    })();
  }


  // A paper is measured on its printed pages (server/lib/printed-length.mjs).
  // The first ask after a save compiles the PDF, so it can take minutes.
  const isTexPaper = info => Array.isArray(info?.targets) && info.targets.length > 0 && !(info.pageInfo?.length);
  const printedPath = (project, suffix, file) => `/api/projects/${encodeURIComponent(project)}/printed${suffix}`
    + (file ? `?target=${encodeURIComponent(String(file).replace(/^\.\//, ''))}` : '');

  async function runPrintedOutline(project, args) {
    try {
      const report = await serverFetch(printedPath(project, '', args?.file), { timeoutMs: PRINTED_OUTLINE_WAIT_MS });
      return { content: [{ type: 'text', text: printedOutlineMarkdown(report) }] };
    } catch (e) {
      if (/^Request timed out/.test(e.message)) {
        return { content: [{ type: 'text', text: `view: tlda is still compiling the PDF of ${project} after ${PRINTED_OUTLINE_WAIT_MS / 1000} s. The compile keeps going; the same call again returns its length.` }] };
      }
      return { content: [{ type: 'text', text: `view: ${project} has no printed length to report: ${e.message}` }], isError: true };
    }
  }

  async function runWebPageLength(project, webPages, args) {
    const file = args?.file === undefined ? null : String(args.file).replace(/^\.\//, '');
    const page = file === null ? (webPages.length === 1 ? webPages[0] : null) : webPages.find(p => p.file === file || p.source?.file === file);
    if (!page) {
      const names = webPages.slice(0, 20).map(p => p.file).join(', ') + (webPages.length > 20 ? ` and ${webPages.length - 20} more` : '');
      return { content: [{ type: 'text', text: `view: ${file === null ? `${project} has ${webPages.length} web pages; name one with file` : `${project} has no web page ${JSON.stringify(file)}`}: ${names}.` }], isError: true };
    }
    try {
      const html = await serverFetch(deckDocPath(encodeURIComponent(project), page.file));
      return { content: [{ type: 'text', text: webPageLengthMarkdown({ project, file: page.file, length: webPageLength(String(html)) }) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `view: cannot read ${page.file} of ${project} (${e.message}).` }], isError: true };
    }
  }

  async function runPrintedPages(args) {
    const { project } = args;
    const wanted = parsePageSelection(args.pages);
    if (!wanted) return { content: [{ type: 'text', text: `view: pages must name up to ${MAX_PRINTED_PAGES} pages, like "3" or "1-3,5"; got ${JSON.stringify(args.pages)}.` }], isError: true };
    try {
      const report = await serverFetch(printedPath(project, '', args.file), { timeoutMs: PRINTED_TIMEOUT_MS });
      const content = [];
      for (const page of wanted) {
        const response = await serverFetch(printedPath(project, `/${page}.png`, report.target), { raw: true, timeoutMs: PRINTED_TIMEOUT_MS });
        if (!response.ok) throw new Error((await response.json().catch(() => null))?.error || `printed page ${page}: HTTP ${response.status}`);
        content.push({ type: 'text', text: `Printed page ${page} of ${report.printed?.pages ?? '?'}: ${project} (${report.target})` });
        content.push({ type: 'image', data: Buffer.from(await response.arrayBuffer()).toString('base64'), mimeType: 'image/png' });
      }
      return { content, provenance: { project, target: report.target, sourceRevision: report.sourceRevision, pdf: report.pdf, exportedAt: report.exportedAt } };
    } catch (e) {
      return { content: [{ type: 'text', text: `view: ${e.message}` }], isError: true };
    }
  }

  async function runDeckOutline(args) {
    const project = args?.project;
    if (!project) return { content: [{ type: 'text', text: 'view: `project` is required.' }], isError: true };
    const rawDepth = args?.depth === undefined ? 3 : args.depth;
    if (!Number.isInteger(rawDepth) || rawDepth < 1 || rawDepth > 5) {
      return { content: [{ type: 'text', text: `view: outline depth must be an integer 1..5; got ${JSON.stringify(args?.depth)}.` }], isError: true };
    }
    if (args?.version !== undefined && !/^[0-9a-f]{7,40}$/i.test(String(args.version))) {
      return { content: [{ type: 'text', text: `deck: version must be a recorded build hash, 7 to 40 hex characters; got ${JSON.stringify(args.version)}.` }], isError: true };
    }

    let info;
    try {
      info = await serverFetch(`/api/projects/${encodeURIComponent(project)}?include=page-info`);
    } catch (e) {
      return { content: [{ type: 'text', text: projectMetadataFailure('deck', project, e) }], isError: true };
    }

    if (isTexPaper(info)) return runPrintedOutline(project, args);
    const webPages = (info?.pageInfo || []).filter(page => page?.file?.endsWith('.html') && page.variant !== 'slides' && !Array.isArray(page.slides));
    if (webPages.length && webPages.length === info.pageInfo.length) {
      return runWebPageLength(project, webPages, args);
    }

    let entry;
    try {
      entry = selectEligibleDeckEntry(project, info, { deckFile: args?.file ?? args?.deckFile });
    } catch (e) {
      return { content: [{ type: 'text', text: e.message }], isError: true };
    }

    const sourceFile = entry?.source?.file
      || (Array.isArray(info?.documentRoots) ? info.documentRoots.map(r => typeof r === 'string' ? r : r?.path).find(p => typeof p === 'string' && /\.qmd$/i.test(p)) : null)
      || null;
    if (!sourceFile) {
      return { content: [{ type: 'text', text: `view: deck "${entry.file}" in project "${project}" has no associated source file.` }], isError: true };
    }
    const cleanSourceFile = String(sourceFile).replaceAll('\\', '/').replace(/^\.\/+/, '');
    if (path.posix.isAbsolute(cleanSourceFile) || cleanSourceFile.split('/').includes('..')) {
      return { content: [{ type: 'text', text: `view: deck source file must be project-relative: ${sourceFile}` }], isError: true };
    }

    let sourceText;
    let revisionLabel;
    let slides = Array.isArray(entry?.slides) ? entry.slides : [];
    try {
      if (args?.version !== undefined) {
        const snap = await serverFetch(`/api/projects/${encodeURIComponent(project)}/history/shadow/source?version=${encodeURIComponent(args.version)}&file=${encodeURIComponent(cleanSourceFile)}`);
        sourceText = snap?.content ?? '';
        revisionLabel = `version ${String(snap?.version || args.version).slice(0, 7).toLowerCase()}`;
        slides = [];
      } else {
        sourceText = await serverFetch(`/api/projects/${encodeURIComponent(project)}/source/${encodeURIComponent(cleanSourceFile)}`);
        revisionLabel = info?.sourceRevision || entry?.build?.sourceRevision || 'unknown';
      }
    } catch (e) {
      return { content: [{ type: 'text', text: `view: cannot read deck source "${cleanSourceFile}" in project "${project}" (${e.message}).` }], isError: true };
    }

    const outline = parseDeckOutline({ source: String(sourceText), slides, sourceFile: cleanSourceFile });
    // showIds gives the editable form: every line ends in the id of the
    // section, slide or beat it stands for, with no line-number suffixes.
    const showIds = args?.showIds === true;
    const markdown = formatDeckOutlineMarkdown(outline, { depth: rawDepth, editable: showIds });
    const counts = [
      `${outline.stats.sectionCount} section${outline.stats.sectionCount === 1 ? '' : 's'}`,
      `${outline.stats.slideCount} slide${outline.stats.slideCount === 1 ? '' : 's'}`,
      ...(outline.stats.librarySlideCount ? [`${outline.stats.librarySlideCount} library`] : []),
      ...(outline.stats.lockedSlideCount ? [`${outline.stats.lockedSlideCount} locked`] : []),
    ].join(', ');
    const header = `Deck outline: ${project} (${cleanSourceFile}) · revision ${revisionLabel} · depth ${rawDepth}/5 · ${counts}${showIds ? ' · ids' : ''}`;
    return { content: [{ type: 'text', text: `${header}\n\n${markdown}`.trimEnd() }] };
  }

  async function runLocalPreview(args) {
    if (pinRenderedRevision) {
      return {
        content: [{ type: 'text', text: 'view: local file path preview is unavailable on hosted MCP; use the local MCP or `tlda preview`.' }],
        isError: true,
      };
    }
    try {
      const hydrates = args?.hydratesMcpImages !== undefined
        ? Boolean(args.hydratesMcpImages)
        : harnessHydratesMcpImages();
      const result = await previewLocalArtifact(args?.path, {
        cwd: args?.cwd || process.env.PWD || process.cwd(),
        configDir: CONFIG_DIR,
        envName: getActiveEnvName(),
        hydratesMcpImages: hydrates,
        pages: args?.pages,
        dpi: args?.dpi,
        scaleTo: args?.scaleTo,
        background: args?.background,
        stage1Only: args?.stage1Only === true,
        includeSource: args?.includeSource === true,
        archivePath: args?.archive || null,
        outDir: args?.outDir || null,
      });
      return result.mcp;
    } catch (e) {
      return {
        content: [{ type: 'text', text: `view: ${e.message || String(e)}` }],
        isError: true,
      };
    }
  }

  return { readSource, resolveDeckForRead, runDeckOutline, runDeckRead, runLocalPreview, runView };
}
