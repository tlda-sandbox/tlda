import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'

import { PDF_EXPORT_RECIPE_VERSION, buildPdfExport, currentCtx, ensure, isStale } from '../server/lib/ensure.mjs'
import {
  collectReachableExternalDocuments,
  extractMissingXrAuxSpecsFromLog,
  planCompanionXrTargets,
  resolveCompanionTargetForAuxSpec,
  stripTexComments,
} from '../server/lib/tex-xr-deps.mjs'
import {
  closeProjectStore,
  createProject,
  initProjectStore,
  outputDir,
  projectDir,
  sourceDir,
  updateProject,
} from '../server/lib/project-store.mjs'
import { closeAllRooms, initSyncRooms } from '../server/lib/sync-rooms.mjs'

function hasTexToolchain() {
  for (const [tool, flag] of [['pdflatex', '--version'], ['latexmk', '-v']]) {
    try {
      execFileSync(tool, [flag], { stdio: 'ignore', env: { ...process.env, FLEET_ID: '' } })
    } catch {
      return false
    }
  }
  return true
}

/**
 * Extract visible text from a compiled PDF. Prefers `pdftotext` when installed
 * and falls back to decompressing FlateDecode PDF content streams via node:zlib.
 */
function extractPdfText(pdfPath) {
  try {
    return execFileSync('pdftotext', [pdfPath, '-'], {
      encoding: 'utf8',
      env: { ...process.env, FLEET_ID: '' },
    })
  } catch {
    const latin1 = readFileSync(pdfPath, 'latin1')
    const chunks = []
    const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g
    let match
    while ((match = streamRe.exec(latin1))) {
      let body = match[1]
      try {
        body = inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1')
      } catch { /* uncompressed stream */ }
      for (const token of body.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)) {
        chunks.push(token[1])
      }
    }
    return chunks.join(' ')
  }
}

function listFilesRecursive(dir, prefix = '') {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...listFilesRecursive(join(dir, entry.name), rel))
    else out.push(rel)
  }
  return out.sort()
}

test('buildPdfExport resolves transitive \\input + \\externaldocument xr refs when build-cache is absent and invalidates recipe v5', async t => {
  if (!hasTexToolchain()) {
    t.skip('pdflatex / latexmk unavailable')
    return
  }

  const root = mkdtempSync(join(realpathSync(tmpdir()), 'tlda-pdf-export-xr-aux-'))
  const projects = join(root, 'projects')

  t.after(async () => {
    closeAllRooms()
    await closeProjectStore()
    rmSync(root, { recursive: true, force: true })
  })

  await initProjectStore(projects)
  initSyncRooms(projects)

  // ── 1. Exact balancing-hazards pattern: wrapper arXiv_v2.tex -> \input{paper_body}
  //       with non-hyperref \usepackage{xr}\externaldocument{supplement}, mutual
  //       supplement -> arXiv_v2 xr ref, commented-out ghost externaldocument,
  //       real figure PDF in figures/, and build-cache/ completely ABSENT.
  await createProject({
    name: 'hazards-xr-cold',
    documentRoots: [
      { path: 'arXiv_v2.tex', format: 'svg' },
      { path: 'supplement.tex', format: 'svg' },
    ],
  })
  await updateProject('hazards-xr-cold', {
    targets: [
      { texBase: 'arXiv_v2', mainFile: 'arXiv_v2.tex', pages: 1 },
      { texBase: 'supplement', mainFile: 'supplement.tex', pages: 1 },
    ],
  })

  const src = sourceDir('hazards-xr-cold')
  const out = outputDir('hazards-xr-cold')
  mkdirSync(join(src, 'sections'), { recursive: true })
  mkdirSync(join(src, 'appendix'), { recursive: true })
  mkdirSync(join(src, 'figures'), { recursive: true })
  mkdirSync(out, { recursive: true })

  // Build a tiny real figure PDF so supplement's \includegraphics exercises figure TEXINPUTS cleanly.
  const figTmp = mkdtempSync(join(root, 'fig-'))
  writeFileSync(
    join(figTmp, 'plot.tex'),
    '\\documentclass[border=2pt]{standalone}\n\\begin{document}\nSurvivalCurvePlot\n\\end{document}\n',
  )
  execFileSync('pdflatex', ['-interaction=nonstopmode', 'plot.tex'], {
    cwd: figTmp,
    stdio: 'ignore',
    env: { ...process.env, FLEET_ID: '' },
  })
  writeFileSync(join(src, 'figures', 'plot.pdf'), readFileSync(join(figTmp, 'plot.pdf')))

  writeFileSync(join(src, 'arXiv_v2.tex'), [
    '% Wrapper matching balancing-hazards/arXiv_v2.tex',
    '\\newif\\ifarxiv',
    '%\\arxivtrue',
    '\\input{paper_body}',
    '',
  ].join('\n'))

  writeFileSync(join(src, 'paper_body.tex'), [
    '\\documentclass{article}',
    '\\usepackage{graphicx}',
    '% Commented-out externaldocument must be ignored:',
    '% \\externaldocument{broken_ghost}',
    '\\ifarxiv\\usepackage{hyperref}\\else',
    '  \\usepackage{xr}',
    '  \\begingroup',
    '    \\def\\bibcite#1#2{}%',
    '    \\externaldocument{supplement}',
    '  \\endgroup',
    '\\fi',
    '\\newcommand{\\Appref}[1]{Appendix~\\ref{#1}}',
    '\\begin{document}',
    '\\section{Main Results}\\label{sec:main}',
    '\\input{sections/body}',
    '\\end{document}',
    '',
  ].join('\n'))

  writeFileSync(join(src, 'sections', 'body.tex'), [
    'Proofs appear in \\Appref{app:e}, implementation in Section~\\ref{sec:tmle},',
    'and pseudocode in Figure~\\ref{alg:test}.',
    '',
  ].join('\n'))

  writeFileSync(join(src, 'broken_ghost.tex'), '\\documentclass{article}\\begin{document}\\undefinedGhostMacro\\end{document}\n')

  writeFileSync(join(src, 'supplement.tex'), [
    '\\documentclass{article}',
    '\\usepackage{graphicx}',
    '\\usepackage{xr-hyper}',
    '\\begingroup',
    '  \\def\\bibcite#1#2{}%',
    '  \\externaldocument{arXiv_v2}',
    '\\endgroup',
    '\\begin{document}',
    '\\appendix',
    '\\input{appendix/proofs}',
    '\\end{document}',
    '',
  ].join('\n'))

  writeFileSync(join(src, 'appendix', 'proofs.tex'), [
    '\\section{Asymptotic Proofs}\\label{app:e}',
    'See Main Section~\\ref{sec:main} in the primary manuscript.',
    '\\section{Empirical Details}',
    '\\subsection{Implementation}',
    '\\subsubsection{TMLE Variants}\\label{sec:tmle}',
    '\\begin{figure}[h]',
    '\\centering\\includegraphics[width=1.5in]{figures/plot}',
    '\\caption{Balancing survival algorithm.}\\label{alg:test}',
    '\\end{figure}',
    '',
  ].join('\n'))

  const sourceSnapshotBefore = listFilesRecursive(src)
  assert.equal(existsSync(join(projectDir('hazards-xr-cold'), 'build-cache')), false, 'precondition: build-cache/ is absent')

  const arxivCtx = currentCtx('hazards-xr-cold', 'arXiv_v2')
  const arxivPdfPath = join(out, 'arXiv_v2.pdf')
  await buildPdfExport(arxivCtx, 'arXiv_v2.pdf')
  assert.deepEqual(listFilesRecursive(src), sourceSnapshotBefore, 'buildPdfExport must never write into ctx.srcDir')

  const arxivText = extractPdfText(arxivPdfPath).replace(/\s+/g, ' ')
  assert.doesNotMatch(arxivText, /\?\?/, `arXiv_v2.pdf must have zero unresolved ?? refs; got:\n${arxivText}`)
  assert.match(arxivText, /Appendix A/, `Expected Appendix A in:\n${arxivText}`)
  assert.match(arxivText, /Section B\.1\.1/, `Expected Section B.1.1 in:\n${arxivText}`)
  assert.match(arxivText, /Figure 1/, `Expected Figure 1 in:\n${arxivText}`)

  // Verify recipe v5 invalidation: a pre-existing broken v5 PDF is detected as stale and rebuilt by ensure().
  assert.ok(PDF_EXPORT_RECIPE_VERSION >= 6, `Expected PDF_EXPORT_RECIPE_VERSION >= 6, got ${PDF_EXPORT_RECIPE_VERSION}`)
  writeFileSync(arxivPdfPath, '%PDF-1.4 stale-broken-v5-export-with-??\n')
  writeFileSync(`${arxivPdfPath}.recipe.json`, JSON.stringify({ version: 5 }))
  assert.equal(isStale(arxivCtx, 'arXiv_v2.pdf', []), true, 'Cached recipe v5 PDF must be invalidated as stale')
  await ensure(arxivCtx, 'arXiv_v2.pdf')
  assert.equal(isStale(arxivCtx, 'arXiv_v2.pdf', []), false)
  assert.doesNotMatch(extractPdfText(arxivPdfPath), /\?\?/)

  // Mutual reverse direction (`supplement.pdf` referencing `arXiv_v2`'s \label{sec:main}) with build-cache/ STILL absent:
  assert.equal(existsSync(join(projectDir('hazards-xr-cold'), 'build-cache')), false)
  const suppCtx = currentCtx('hazards-xr-cold', 'supplement')
  await buildPdfExport(suppCtx, 'supplement.pdf')
  const suppText = extractPdfText(join(out, 'supplement.pdf')).replace(/\s+/g, ' ')
  assert.doesNotMatch(suppText, /\?\?/, `supplement.pdf must resolve mutual arXiv_v2 ref; got:\n${suppText}`)
  assert.match(suppText, /Main Section 1/, `Expected Main Section 1 in:\n${suppText}`)

  // ── 2. Hyperref companion + non-hyperref main target (with build-cache/ absent)
  //       plus partial build-cache/ (has main.aux only, missing supplement.aux).
  writeFileSync(join(src, 'supplement.tex'), [
    '\\documentclass{article}',
    '\\usepackage{graphicx}',
    '\\usepackage{hyperref}',
    '\\begin{document}',
    '\\appendix',
    '\\input{appendix/proofs}',
    '\\end{document}',
    '',
  ].join('\n'))

  // Seed a partial build-cache/ that ONLY has arXiv_v2.aux (missing supplement.aux):
  const cacheDir = join(projectDir('hazards-xr-cold'), 'build-cache')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, 'arXiv_v2.aux'), '\\relax\n')

  await buildPdfExport(arxivCtx, 'arXiv_v2.pdf')
  const hyperStrippedText = extractPdfText(arxivPdfPath).replace(/\s+/g, ' ')
  assert.doesNotMatch(hyperStrippedText, /\?\?/, `Non-hyperref main with hyperref supplement must resolve refs:\n${hyperStrippedText}`)
  assert.match(hyperStrippedText, /Appendix A/)
  assert.match(hyperStrippedText, /Section B\.1\.1/)
  assert.doesNotMatch(hyperStrippedText, /Asymptotic Proofs|TMLE Variants|appendix\.A|subsubsection\./,
    `5-tuple hyperref title/anchor groups must not leak into non-hyperref PDF:\n${hyperStrippedText}`)

  // ── 3. Warm build-cache/ present with valid companion supplement.aux continues to work cleanly:
  writeFileSync(
    join(cacheDir, 'supplement.aux'),
    [
      '\\relax',
      '\\providecommand\\hyper@newdestlabel[2]{}',
      '\\newlabel{app:e}{{C}{9}{Cached Appendix Title}{appendix.C}{}}',
      '\\newlabel{sec:tmle}{{D.2.4}{14}{Cached TMLE Title}{subsubsection.D.2.4}{}}',
      '\\newlabel{alg:test}{{7}{21}{Cached Alg Title}{figure.7}{}}',
      '',
    ].join('\n'),
  )
  await buildPdfExport(arxivCtx, 'arXiv_v2.pdf')
  const warmCacheText = extractPdfText(arxivPdfPath).replace(/\s+/g, ' ')
  assert.doesNotMatch(warmCacheText, /\?\?/)
  assert.match(warmCacheText, /Appendix C/)
  assert.match(warmCacheText, /Section D\.2\.4/)
  assert.match(warmCacheText, /Figure 7/)
  assert.doesNotMatch(warmCacheText, /Cached Appendix Title|appendix\.C/)
  assert.deepEqual(listFilesRecursive(src), sourceSnapshotBefore, 'ctx.srcDir remains completely untouched')

  // ── 4. Conditional \ifarxiv safety: if supplement.tex fails to compile and build-cache/
  //       is absent, arxiv-combined.tex (\arxivtrue, which skips \externaldocument{supplement})
  //       still exports cleanly, whereas arXiv_v2.tex (which executes \externaldocument{supplement})
  //       refuses to cache an incomplete ?? PDF.
  rmSync(cacheDir, { recursive: true, force: true })
  writeFileSync(join(src, 'arxiv-combined.tex'), [
    '\\newif\\ifarxiv',
    '\\arxivtrue',
    '\\input{paper_body}',
    '',
  ].join('\n'))
  await updateProject('hazards-xr-cold', {
    targets: [
      { texBase: 'arXiv_v2', mainFile: 'arXiv_v2.tex', pages: 1 },
      { texBase: 'supplement', mainFile: 'supplement.tex', pages: 1 },
      { texBase: 'arxiv-combined', mainFile: 'arxiv-combined.tex', pages: 1 },
    ],
  })
  // Replace supplement.tex with a broken file that aborts before \begin{document} (producing no .aux):
  writeFileSync(join(src, 'supplement.tex'), '\\nonexistentDocumentClassAbortImmediately\n')

  const combinedCtx = currentCtx('hazards-xr-cold', 'arxiv-combined')
  await buildPdfExport(combinedCtx, 'arxiv-combined.pdf')
  assert.ok(existsSync(join(out, 'arxiv-combined.pdf')), 'arxiv-combined.pdf must succeed when \\ifarxiv skips xr')

  const previousGoodArxivBytes = readFileSync(arxivPdfPath)
  await assert.rejects(
    buildPdfExport(arxivCtx, 'arXiv_v2.pdf'),
    /Incomplete cross-document references for hazards-xr-cold\/arXiv_v2\.pdf \(missing supplement\.aux\)/,
  )
  assert.ok(readFileSync(arxivPdfPath).equals(previousGoodArxivBytes), 'Refused export must not overwrite previous good PDF')
})

test('tex-xr-deps handles TeX comment escapes, primitive \\input, 2-hop chains, mutual cycles, and path containment', () => {
  assert.equal(
    stripTexComments('100\\% valid \\\\ % stripped after line-break\n% full comment\nkeep'),
    '100\\% valid \\\\ \n\nkeep',
  )

  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'tlda-xr-deps-unit-'))
  try {
    mkdirSync(join(dir, 'sub'), { recursive: true })
    writeFileSync(join(dir, 'main.tex'), [
      '% \\externaldocument{commented_out}',
      '\\input body_wrapper',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'body_wrapper.tex'), [
      'Literal 50\\% here % \\externaldocument{inline_commented}',
      '\\externaldocument[S-][nocite]{supp_a}',
      '\\input{sub/more}',
      '\\input{main}', // input cycle guard
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'sub', 'more.tex'), [
      '\\externalcitedocument{../outside_attempt}',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'supp_a.tex'), [
      '\\externaldocument{main}',
      '\\externaldocument{supp_b}',
      '',
    ].join('\n'))
    writeFileSync(join(dir, 'supp_b.tex'), '\\documentclass{article}\\begin{document}Leaf\\end{document}\n')

    const specs = collectReachableExternalDocuments(dir, 'main.tex')
    assert.deepEqual(specs, ['supp_a', '../outside_attempt'])

    const plan = planCompanionXrTargets({
      srcDir: dir,
      rootTexBase: 'main',
      rootMainFile: 'main.tex',
      projectTargets: [
        { texBase: 'main', mainFile: 'main.tex' },
        { texBase: 'supp_a', mainFile: 'supp_a.tex' },
        { texBase: 'supp_b', mainFile: 'supp_b.tex' },
      ],
    })
    // Leaf `supp_b` must come BEFORE `supp_a`, `main` itself excluded despite mutual cycle, and `../outside_attempt` rejected:
    assert.deepEqual(
      plan.map(p => p.texBase),
      ['supp_b', 'supp_a'],
    )

    // 79-column wrapped TeX log parsing for active xr / xr-hyper (both raw ^^J and (xr) prefix) / zref-xr warnings:
    const wrappedLog = [
      'Package xr Warning: ',
      'No file supplement.aux',
      'LABELS NOT IMPORTED.',
      'Package xr Warning: ',
      '(xr)                No file sub/very_long_directory_name_that_wraps_at_col_79_s',
      'upp_a.aux',
      '(xr)                LABELS NOT IMPORTED.',
      ' on input line 14.',
      "Package zref-xr Warning: File `supp_b.aux' not found or empty,",
      '(zref-xr)                labels not imported on input line 20.',
    ].join('\n')
    assert.deepEqual(extractMissingXrAuxSpecsFromLog(wrappedLog), [
      'supplement.aux',
      'sub/very_long_directory_name_that_wraps_at_col_79_supp_a.aux',
      'supp_b.aux',
    ])
    const resolvedComp = resolveCompanionTargetForAuxSpec({
      srcDir: dir,
      rootTexBase: 'main',
      rootMainFile: 'main.tex',
      auxSpec: 'supp_a.aux',
      projectTargets: [
        { texBase: 'main', mainFile: 'main.tex' },
        { texBase: 'supp_a', mainFile: 'supp_a.tex' },
      ],
    })
    assert.equal(resolvedComp?.texBase, 'supp_a')
    assert.equal(
      resolveCompanionTargetForAuxSpec({
        srcDir: dir,
        rootTexBase: 'main',
        rootMainFile: 'main.tex',
        auxSpec: '../outside.aux',
      }),
      null,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
