import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PDF_EXPORT_RECIPE_VERSION, buildPdfExport, currentCtx, isStale, stripHyperrefNewlabels } from '../server/lib/ensure.mjs'
import { extractSynctex } from '../server/lib/build-runner.mjs'
import { clearSynctexCache, loadSynctex } from '../server/lib/synctex-query.mjs'
import { publishBuildInstance } from '../server/lib/build-dispatch.mjs'
import {
  closeProjectStore,
  createProject,
  initProjectStore,
  outputDir,
  projectDir,
  sourceDir,
  sourceLifecycleStore,
  updateProject,
} from '../server/lib/project-store.mjs'
import { closeAllRooms, initSyncRooms } from '../server/lib/sync-rooms.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function makeSynctexGz(inputs, records) {
  const sp = n => Math.round(n * 65536)
  return gzipSync([
    'SyncTeX Version:1',
    ...inputs.map((p, idx) => `Input:${idx + 1}:${p}`),
    'Unit:1',
    'Magnification:1000',
    '{1',
    ...records.map(r => `x${r.inputId},${r.line}:${sp(r.x)},${sp(r.y)}`),
    '}',
    '',
  ].join('\n'))
}

test('stripHyperrefNewlabels converts 5-tuple PRETEX hyperref aux labels to 2-tuple for non-hyperref xr exports', () => {
  const cachedDviAux = [
    '\\relax',
    '\\providecommand\\hyper@newdestlabel[2]{}',
    '\\newlabel{sec:discrete_counter_surv_details}{{A}{1}{Discrete and Counterfactual Survival Analysis}{appendix.Alph1}{}}',
    '\\newlabel{subsec:sim-sensitivity-undersampling}{{E.3.3}{19}{Sensitivity to undersampling}{subsubsection.Alph5.3.3}{}}',
    '\\newlabel{subsec:sim-sensitivity-sigma}{{E.3.5}{20}{Sensitivity to $\\sigma $ and the {balancing} norm}{subsubsection.Alph5.3.5}{}}',
    '\\newlabel{eq:1}{{\\textup {(\\ignorespaces 1\\unskip \\@@italiccorr )}}{3}{Introduction}{equation.1.1}{}}',
    '\\newlabel{thm:already-two}{{1}{4}}[Theorem]',
    '',
  ].join('\n')

  // Counterfactual: raw cached aux contains the hyperref title and anchor groups that print in non-hyperref xr
  assert.match(cachedDviAux, /Sensitivity to undersampling/)
  assert.match(cachedDviAux, /subsubsection\.Alph5\.3\.3/)
  assert.match(cachedDviAux, /appendix\.Alph1/)

  const cleaned = stripHyperrefNewlabels(cachedDviAux)
  assert.doesNotMatch(cleaned, /Sensitivity to undersampling/)
  assert.doesNotMatch(cleaned, /subsubsection\.Alph5\.3\.3/)
  assert.doesNotMatch(cleaned, /appendix\.Alph1/)
  assert.match(cleaned, /\\newlabel\{sec:discrete_counter_surv_details\}\{\{A\}\{1\}\}/)
  assert.match(cleaned, /\\newlabel\{subsec:sim-sensitivity-undersampling\}\{\{E\.3\.3\}\{19\}\}/)
  assert.match(cleaned, /\\newlabel\{subsec:sim-sensitivity-sigma\}\{\{E\.3\.5\}\{20\}\}/)
  assert.match(cleaned, /\\newlabel\{eq:1\}\{\{\\textup \{\(\\ignorespaces 1\\unskip \\@@italiccorr \)\}\}\{3\}\}/)
  assert.match(cleaned, /\\newlabel\{thm:already-two\}\{\{1\}\{4\}\}\[Theorem\]/)
})

test('loadSynctex reads coherent synctex from outputDir when source mirror was refreshed, and carryLiveRenderMapsIntoStagedSource preserves source maps on source-only publish', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'tlda-synctex-output-coherence-'))
  const projects = join(root, 'projects')
  const bin = join(root, 'bin')
  const oldPath = process.env.PATH
  let server

  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    process.env.PATH = oldPath
    closeAllRooms()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })

  await initProjectStore(projects)
  initSyncRooms(projects)
  await createProject({
    name: 'coherence-fixture',
    documentRoots: [{ path: 'arXiv_v2.tex', format: 'svg' }],
  })
  await updateProject('coherence-fixture', {
    targets: [
      { texBase: 'arXiv_v2', mainFile: 'arXiv_v2.tex', pages: 1 },
      { texBase: 'response-letter', mainFile: 'reviews/response-letter.tex', pages: 1 },
    ],
  })

  const srcDir = sourceDir('coherence-fixture')
  const outDir = outputDir('coherence-fixture')
  mkdirSync(join(srcDir, 'reviews'), { recursive: true })
  mkdirSync(outDir, { recursive: true })

  const currentTex = '\\documentclass{article}\n\\begin{document}\nUpdated main text.\n\\end{document}\n'
  const currentBbl = '\\begin{thebibliography}{1}\n\\bibitem{cui2023} Cui et al. (2023) New.\n\\end{thebibliography}\n'
  writeFileSync(join(srcDir, 'arXiv_v2.tex'), currentTex)

  // Counterfactual first: neither sourceDir nor outputDir has synctex -> loadSynctex returns null
  clearSynctexCache('coherence-fixture')
  assert.equal(await loadSynctex('coherence-fixture', 'arXiv_v2'), null)

  // Populate synctex + bbl ONLY in outputDir (simulating a state where source/ had no mirror files)
  const synctexBytes = makeSynctexGz(
    [join(srcDir, 'arXiv_v2.tex'), join(outDir, 'arXiv_v2.bbl')],
    [
      { inputId: 1, line: 3, x: 100, y: 100 },
      { inputId: 2, line: 2, x: 100, y: 200 },
    ],
  )
  writeFileSync(join(outDir, 'arXiv_v2.dvi'), 'dvi-bytes')
  writeFileSync(join(outDir, 'arXiv_v2.synctex.gz'), synctexBytes)
  writeFileSync(join(outDir, 'arXiv_v2.bbl'), currentBbl)

  const loadedFromOut = await loadSynctex('coherence-fixture', 'arXiv_v2')
  assert.ok(loadedFromOut, 'loadSynctex must fall back to outputDir when source mirror lacks synctex.gz')
  assert.equal(loadedFromOut.synctexPath, join(outDir, 'arXiv_v2.synctex.gz'))

  // Verify extractSynctex publishes and removes output/<texBase>.bbl alongside output/<texBase>.synctex.gz
  const extractRoot = mkdtempSync(join(root, 'extract-synctex-'))
  const exSrc = join(extractRoot, 'source')
  const exBuild = join(extractRoot, 'build')
  const exOut = join(extractRoot, 'output')
  mkdirSync(exSrc, { recursive: true })
  mkdirSync(exBuild, { recursive: true })
  mkdirSync(exOut, { recursive: true })
  writeFileSync(join(exSrc, 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(exBuild, 'arXiv_v2.synctex.gz'), synctexBytes)
  writeFileSync(join(exBuild, 'arXiv_v2.bbl'), currentBbl)
  const fakeRun = async () => {
    writeFileSync(join(exBuild, 'lookup.json'), JSON.stringify({ meta: { version: 2 }, lines: { 3: { page: 1, x: 100, y: 100 } } }))
  }
  const exOkWithBbl = await extractSynctex({
    texBase: 'arXiv_v2', mainFile: 'arXiv_v2.tex',
    srcDir: exSrc, buildDir: exBuild, outDir: exOut,
    addLog: () => {}, run: fakeRun,
  })
  assert.equal(exOkWithBbl, true)
  assert.equal(readFileSync(join(exOut, 'arXiv_v2.bbl'), 'utf8'), currentBbl, 'extractSynctex must publish output/<texBase>.bbl')
  assert.ok(existsSync(join(exOut, 'arXiv_v2.synctex.gz')), 'extractSynctex must publish output/<texBase>.synctex.gz')

  // Now remove buildDir/<texBase>.bbl and rerun extractSynctex -> stale output/<texBase>.bbl is removed
  rmSync(join(exBuild, 'arXiv_v2.bbl'))
  const exOkWithoutBbl = await extractSynctex({
    texBase: 'arXiv_v2', mainFile: 'arXiv_v2.tex',
    srcDir: exSrc, buildDir: exBuild, outDir: exOut,
    addLog: () => {}, run: fakeRun,
  })
  assert.equal(exOkWithoutBbl, true)
  assert.equal(existsSync(join(exOut, 'arXiv_v2.bbl')), false, 'extractSynctex must remove stale output/<texBase>.bbl when target has no .bbl')

  // Verify PDF_EXPORT_RECIPE_VERSION staleness rule and buildPdfExport wiring (non-hyperref vs hyperref + Latin-1 byte preservation)
  await updateProject('coherence-fixture', {
    targets: [
      { texBase: 'arXiv_v2', mainFile: 'arXiv_v2.tex', pages: 1 },
      { texBase: 'supplement', mainFile: 'supplement.tex', pages: 1 },
      { texBase: 'response-letter', mainFile: 'reviews/response-letter.tex', pages: 1 },
    ],
  })
  writeFileSync(join(srcDir, 'supplement.tex'), currentTex)
  const cacheDir = join(projectDir('coherence-fixture'), 'build-cache')
  mkdirSync(cacheDir, { recursive: true })
  // Include a raw Latin-1 byte (0xe9 = é in ISO-8859-1, invalid standalone UTF-8) in companion supplement.aux
  const latin1CompanionAux = Buffer.concat([
    Buffer.from('\\relax\n\\providecommand\\hyper@newdestlabel[2]{}\n% Caf', 'latin1'),
    Buffer.from([0xe9]),
    Buffer.from('\n\\newlabel{subsec:sim-sensitivity-undersampling}{{E.3.3}{19}{Sensitivity to undersampling}{subsubsection.Alph5.3.3}{}}\n', 'latin1'),
  ])
  writeFileSync(join(cacheDir, 'supplement.aux'), latin1CompanionAux)
  writeFileSync(join(cacheDir, 'arXiv_v2.aux'), '\\relax\n\\providecommand\\hyper@newdestlabel[2]{}\n\\newlabel{sec:intro}{{1}{1}{Intro}{section.1}{}}\n')

  // Stub latexmk and pdflatex in bin/ to record the companion supplement.aux seen on each pass
  mkdirSync(bin, { recursive: true })
  process.env.PATH = `${bin}:${oldPath}`
  const latexmkBin = join(bin, 'latexmk')
  const pdflatexBin = join(bin, 'pdflatex')
  writeFileSync(latexmkBin, [
    '#!/usr/bin/env node',
    'const fs = require("fs"), path = require("path");',
    'const outArg = process.argv.find(a => a.startsWith("-output-directory="));',
    'const outDir = outArg.slice("-output-directory=".length);',
    'const texFile = process.argv[process.argv.length - 1];',
    'const texBase = path.basename(texFile, ".tex");',
    'const useHyperref = process.env.TEST_TARGET_HYPERREF === "1";',
    'if (process.env.PAR_GLOBAL_TEMP !== outDir) throw new Error("Biber needs an export-local cache");',
    'if (process.env.TEST_BIBER_FAILURE) {',
    '  fs.writeFileSync(path.join(outDir, texBase + ".bcf"), "control");',
    '  fs.writeFileSync(path.join(outDir, texBase + ".log"), "Package biblatex Warning: Please (re)run Biber on the file:");',
    '  fs.writeFileSync(path.join(outDir, texBase + ".pdf"), "%PDF-1.4 raw citation keys");',
    '  process.exit(12);',
    '}',
    'fs.writeFileSync(path.join(outDir, texBase + ".aux"), useHyperref ? "\\\\relax\\n\\\\providecommand\\\\hyper@newdestlabel[2]{}\\n" : "\\\\relax\\n");',
    'fs.copyFileSync(path.join(outDir, "supplement.aux"), path.join(outDir, "supplement-after-latexmk.aux"));',
    'fs.writeFileSync(path.join(outDir, texBase + ".pdf"), "%PDF-1.4 latexmk-pass\\n");',
  ].join('\n'))
  writeFileSync(pdflatexBin, [
    '#!/usr/bin/env node',
    'const fs = require("fs"), path = require("path");',
    'const outArg = process.argv.find(a => a.startsWith("-output-directory="));',
    'const outDir = outArg.slice("-output-directory=".length);',
    'const texBase = process.argv.find(a => a.startsWith("-jobname=")).slice("-jobname=".length);',
    'const suppBuf = fs.readFileSync(path.join(outDir, "supplement.aux"));',
    'fs.writeFileSync(path.join(outDir, texBase + ".pdf"), Buffer.concat([Buffer.from("%PDF-1.4 pdflatex-rerun\\n"), suppBuf]));',
  ].join('\n'))
  chmodSync(latexmkBin, 0o755)
  chmodSync(pdflatexBin, 0o755)

  const pdfCtx = currentCtx('coherence-fixture', 'arXiv_v2')
  const exportedPdfPath = join(outDir, 'arXiv_v2.pdf')
  writeFileSync(exportedPdfPath, '%PDF-1.4 pre-existing-contaminated\n')
  assert.equal(isStale(pdfCtx, 'arXiv_v2.pdf', []), true, 'PDF without .recipe.json must be stale')
  writeFileSync(`${exportedPdfPath}.recipe.json`, JSON.stringify({ version: PDF_EXPORT_RECIPE_VERSION - 1 }))
  assert.equal(isStale(pdfCtx, 'arXiv_v2.pdf', []), true, 'PDF with older recipe version must be stale')

  // Case A: Non-hyperref target (arXiv_v2) -> strips companion supplement.aux (preserving 0xe9 byte) and reruns pdflatex
  process.env.TEST_TARGET_HYPERREF = '0'
  await buildPdfExport(pdfCtx, 'arXiv_v2.pdf')
  assert.equal(isStale(pdfCtx, 'arXiv_v2.pdf', []), false, 'Exported PDF with current PDF_EXPORT_RECIPE_VERSION must not be stale')
  const exportedNonHyperBuf = readFileSync(exportedPdfPath)
  const exportedNonHyperLatin1 = exportedNonHyperBuf.toString('latin1')
  assert.match(exportedNonHyperLatin1, /^%PDF-1\.4 pdflatex-rerun\n/, 'Non-hyperref export must rerun pdflatex after stripping companion .aux')
  assert.match(exportedNonHyperLatin1, /\\newlabel\{subsec:sim-sensitivity-undersampling\}\{\{E\.3\.3\}\{19\}\}/)
  assert.doesNotMatch(exportedNonHyperLatin1, /Sensitivity to undersampling/)
  assert.ok(exportedNonHyperBuf.includes(Buffer.from([0xe9])), 'Latin-1 byte 0xe9 in companion .aux must be preserved without UTF-8 replacement')

  // Case B: Hyperref target -> keeps 5-tuple companion supplement.aux intact without stripping or rerunning pdflatex
  process.env.TEST_TARGET_HYPERREF = '1'
  await buildPdfExport(pdfCtx, 'arXiv_v2.pdf')
  delete process.env.TEST_TARGET_HYPERREF
  const exportedHyperLatin1 = readFileSync(exportedPdfPath, 'latin1')
  assert.match(exportedHyperLatin1, /^%PDF-1\.4 latexmk-pass\n/, 'Hyperref export must keep companion .aux untouched without extra rerun')

  process.env.TEST_BIBER_FAILURE = '1'
  try {
    await assert.rejects(buildPdfExport(pdfCtx, 'arXiv_v2.pdf'), /arXiv_v2.*Please \(re\)run Biber/)
    assert.equal(readFileSync(exportedPdfPath, 'latin1'), exportedHyperLatin1, 'failed bibliography leaves the previous PDF intact')
  } finally {
    delete process.env.TEST_BIBER_FAILURE
  }

  // Also verify carryLiveRenderMapsIntoStagedSource during ['source']-only publishBuildInstance
  const lifecycle = await sourceLifecycleStore('coherence-fixture')
  const gitRepo = await lifecycle.gitRepository()
  // Seed live source/ with generated maps as extractSynctex does
  writeFileSync(join(srcDir, 'arXiv_v2.synctex.gz'), synctexBytes)
  writeFileSync(join(srcDir, 'arXiv_v2.bbl'), currentBbl)
  writeFileSync(join(srcDir, 'reviews', 'response-letter.synctex.gz'), synctexBytes)

  // Commit a revision to the project's git repository and run a ['source']-only publication
  const work = mkdtempSync(join(root, 'git-work-'))
  git(work, ['init'])
  git(work, ['config', 'user.email', 'test@example.invalid'])
  git(work, ['config', 'user.name', 'test'])
  writeFileSync(join(work, 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(work, 'referee-index.md'), '# Updated index\n')
  git(work, ['add', '.'])
  git(work, ['commit', '-m', 'markdown-only update'])
  const rev = git(work, ['rev-parse', 'HEAD'])
  git(work, ['push', gitRepo.gitDir, `${rev}:refs/proposals/${rev}`])

  // Stage an instanceProject that has only git source files (no .synctex.gz or .bbl)
  const instanceProject = join(root, 'instance-project')
  mkdirSync(join(instanceProject, 'source', 'reviews'), { recursive: true })
  writeFileSync(join(instanceProject, 'source', 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(instanceProject, 'source', 'referee-index.md'), '# Updated index\n')
  writeFileSync(join(instanceProject, 'source', 'reviews', 'response-letter.tex'), currentTex)

  const pubResult = await publishBuildInstance('coherence-fixture', rev, 1, instanceProject, [], ['source'], {})
  assert.equal(pubResult.published, true)
  assert.ok(existsSync(join(srcDir, 'arXiv_v2.synctex.gz')), 'arXiv_v2.synctex.gz must survive source-only publish')
  assert.ok(existsSync(join(srcDir, 'arXiv_v2.bbl')), 'arXiv_v2.bbl must survive source-only publish')
  assert.ok(existsSync(join(srcDir, 'reviews', 'response-letter.synctex.gz')), 'nested response-letter.synctex.gz must survive source-only publish')
  assert.equal(readFileSync(join(srcDir, 'referee-index.md'), 'utf8'), '# Updated index\n')

  // Edge case: if reviews/ directory in old source becomes a plain file in the new revision
  // (removing response-letter.tex), publishBuildInstance must not throw or carry response-letter.synctex.gz;
  // and if supplement.bbl was git-tracked in the previous head and deleted in the new revision,
  // carryLiveRenderMapsIntoStagedSource must not copy it back.
  writeFileSync(join(srcDir, 'supplement.bbl'), currentBbl)
  writeFileSync(join(work, 'supplement.tex'), currentTex)
  writeFileSync(join(work, 'supplement.bbl'), currentBbl)
  git(work, ['add', '.'])
  git(work, ['commit', '-m', 'track supplement.bbl'])
  const revTrackedBbl = git(work, ['rev-parse', 'HEAD'])
  git(work, ['push', gitRepo.gitDir, `${revTrackedBbl}:refs/proposals/${revTrackedBbl}`])
  const instanceTrackedBbl = join(root, 'instance-tracked-bbl')
  mkdirSync(join(instanceTrackedBbl, 'source', 'reviews'), { recursive: true })
  writeFileSync(join(instanceTrackedBbl, 'source', 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(instanceTrackedBbl, 'source', 'supplement.tex'), currentTex)
  writeFileSync(join(instanceTrackedBbl, 'source', 'supplement.bbl'), currentBbl)
  writeFileSync(join(instanceTrackedBbl, 'source', 'reviews', 'response-letter.tex'), currentTex)
  const pubTrackedBbl = await publishBuildInstance('coherence-fixture', revTrackedBbl, 2, instanceTrackedBbl, [], ['source'], {})
  assert.equal(pubTrackedBbl.published, true)

  rmSync(join(work, 'referee-index.md'))
  rmSync(join(work, 'supplement.bbl'))
  writeFileSync(join(work, 'reviews'), 'now a plain file\n')
  git(work, ['add', '-A'])
  git(work, ['commit', '-m', 'reviews dir replaced with file and tracked supplement.bbl deleted'])
  const rev2 = git(work, ['rev-parse', 'HEAD'])
  git(work, ['push', gitRepo.gitDir, `${rev2}:refs/proposals/${rev2}`])

  const instanceProject2 = join(root, 'instance-project-2')
  mkdirSync(join(instanceProject2, 'source'), { recursive: true })
  writeFileSync(join(instanceProject2, 'source', 'arXiv_v2.tex'), currentTex)
  writeFileSync(join(instanceProject2, 'source', 'supplement.tex'), currentTex)
  writeFileSync(join(instanceProject2, 'source', 'reviews'), 'now a plain file\n')

  const pubResult2 = await publishBuildInstance('coherence-fixture', rev2, 3, instanceProject2, [], ['source'], {})
  assert.equal(pubResult2.published, true)
  assert.equal(readFileSync(join(srcDir, 'reviews'), 'utf8'), 'now a plain file\n')
  assert.ok(existsSync(join(srcDir, 'arXiv_v2.synctex.gz')))
  assert.equal(existsSync(join(srcDir, 'supplement.bbl')), false, 'git-tracked .bbl deleted in new revision must not be carried back')

  // Verify a non-LaTeX deck (format: 'html') source-only publish skips the carry completely
  await createProject({
    name: 'deck-fixture',
    documentRoots: [{ path: 'slides.qmd', format: 'html' }],
  })
  const deckSrcDir = sourceDir('deck-fixture')
  writeFileSync(join(deckSrcDir, 'slides.qmd'), '# Slides\n')
  writeFileSync(join(deckSrcDir, 'slides.synctex.gz'), synctexBytes)
  const deckLifecycle = await sourceLifecycleStore('deck-fixture')
  const deckGitRepo = await deckLifecycle.gitRepository()
  const deckWork = mkdtempSync(join(root, 'deck-work-'))
  git(deckWork, ['init'])
  git(deckWork, ['config', 'user.email', 'test@example.invalid'])
  git(deckWork, ['config', 'user.name', 'test'])
  writeFileSync(join(deckWork, 'slides.qmd'), '# Slides v2\n')
  git(deckWork, ['add', '.'])
  git(deckWork, ['commit', '-m', 'deck update'])
  const deckRev = git(deckWork, ['rev-parse', 'HEAD'])
  git(deckWork, ['push', deckGitRepo.gitDir, `${deckRev}:refs/proposals/${deckRev}`])

  const deckInstance = join(root, 'deck-instance')
  mkdirSync(join(deckInstance, 'source'), { recursive: true })
  writeFileSync(join(deckInstance, 'source', 'slides.qmd'), '# Slides v2\n')
  const deckPub = await publishBuildInstance('deck-fixture', deckRev, 1, deckInstance, [], ['source'], {})
  assert.equal(deckPub.published, true)
  assert.equal(existsSync(join(deckSrcDir, 'slides.synctex.gz')), false, 'HTML deck source-only publish must not run LaTeX map carry')
  assert.equal(readFileSync(join(deckSrcDir, 'slides.qmd'), 'utf8'), '# Slides v2\n')
})
