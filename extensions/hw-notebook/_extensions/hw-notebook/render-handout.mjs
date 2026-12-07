#!/usr/bin/env node
// Standalone pre-render student handout builder for the hw-notebook Quarto extension.
//
// Security invariant: solution blocks (`.callout-solution`, `.solution`, `#sol-*`,
// `.discussion`, `# hw-solution-only: begin/end`, authoring HTML comments) are
// stripped from the master `.qmd` and staged into a clean temporary directory
// BEFORE `quarto render` runs. Solution-only R/Python chunks never exist in the
// staged file and can never execute during knitr/Jupyter rendering.
//
// Zero external dependencies (Node >= 18).

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  collectStudentAssetRefs,
  findQuartoProjectRoot,
  readSiblingMetadata,
  resolveContainedParentAssets,
  stripHomeworkSolutions,
} from './strip-solutions.mjs'

const execFileAsync = promisify(execFile)
const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url))

const HTML_SOLUTION_LEAK_PATTERNS = [
  /\bcallout-solution\b/i,
  /\bsolution-header\b/i,
  /\bclass=["'][^"']*\bproof\s+solution\b/i,
  /\bid=["']sol-[^"']*["']/i,
]

const SOLUTION_PATH_RE = /(?:^|[/. _-])solutions?(?:[/. _-]|$)/i

function isContainedPath(rootDir, candidatePath) {
  const rel = relative(rootDir, candidatePath)
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep)
}

function mapHtmlFormatToTarget(qmdText, targetFormat) {
  const fmMatch = String(qmdText || '').match(/^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/)
  if (!fmMatch) return qmdText
  const [, open, body, close] = fmMatch
  const lines = body.split(/\r?\n/)
  let inFormat = false
  const out = lines.map(line => {
    if (/^format\s*:\s*$/.test(line)) {
      inFormat = true
      return line
    }
    if (inFormat) {
      if (line.trim() && !/^[ \t]+/.test(line)) {
        inFormat = false
      } else {
        const m = line.match(/^([ \t]+)html(\s*:.*)$/)
        if (m) return `${m[1]}${targetFormat}${m[2]}`
      }
    }
    return line
  })
  return `${open}${out.join('\n')}${close}${qmdText.slice(fmMatch[0].length)}`
}

function assertCleanStudentHtml(html, { requireEmbeddedQmd = true } = {}) {
  for (const pattern of HTML_SOLUTION_LEAK_PATTERNS) {
    if (pattern.test(html)) {
      throw new Error(`Fail-closed check failed: rendered student HTML matched forbidden solution marker ${pattern}.`)
    }
  }
  if (requireEmbeddedQmd && !/<script[^>]*type=["']application\/x-quarto-qmd["'][^>]*data-hw-notebook-source/i.test(html)) {
    throw new Error('Fail-closed check failed: rendered student HTML is missing the embedded student QMD source script.')
  }
}

async function copyIfExists(src, dest) {
  if (!existsSync(src)) return false
  await mkdir(dirname(dest), { recursive: true })
  const info = await stat(src)
  if (info.isDirectory()) {
    await cp(src, dest, { recursive: true })
  } else {
    await copyFile(src, dest)
  }
  return true
}

/**
 * Strip solutions from a master homework `.qmd`, stage ONLY the solution-free
 * student `.qmd` and its transitive referenced student assets into an isolated
 * temp dir, render with `quarto render --to hw-notebook-html`, verify
 * fail-closed checks, and write the resulting HTML, support files, student
 * `.qmd`, and staged solution-free asset bundle to `outputDir`.
 */
export async function renderStudentHomework({
  inputPath,
  outputDir,
  projectRoot = '',
  quartoBin = process.env.QUARTO_BIN || 'quarto',
  scriptUrl = '',
  pdfjsBase = '',
  runtimeAssetsDir = '',
  extensionDir = EXTENSION_DIR,
  keepTempOnError = false,
} = {}) {
  if (!inputPath) throw new Error('renderStudentHomework requires inputPath.')
  if (!outputDir) throw new Error('renderStudentHomework requires outputDir.')

  const absInput = resolve(inputPath)
  const absOutputDir = resolve(outputDir)
  const inputDir = dirname(absInput)
  const absProjectRoot = projectRoot ? resolve(projectRoot) : findQuartoProjectRoot(inputDir)
  const realProjectRoot = await realpath(absProjectRoot)
  const realMasterPath = await realpath(absInput)
  const qmdFilename = basename(absInput)
  const stem = basename(absInput, extname(absInput))
  const htmlFilename = `${stem}.html`

  const masterSource = await readFile(absInput, 'utf8')
  const siblingMetadata = readSiblingMetadata(absInput)
  const stripped = stripHomeworkSolutions(masterSource, { siblingMetadata })
  const parentResolved = resolveContainedParentAssets({
    qmdText: stripped.studentQmd,
    sourceDir: inputDir,
    projectRoot: absProjectRoot,
    masterPath: absInput,
  })
  const portableStudentQmd = parentResolved.qmdText

  const stagingDir = await mkdtemp(join(tmpdir(), 'hw-notebook-render-'))
  let succeeded = false
  try {
    // 1. Stage the hw-notebook extension inside the isolated temp directory.
    const stagedExtDir = join(stagingDir, '_extensions', 'hw-notebook')
    await mkdir(dirname(stagedExtDir), { recursive: true })
    await cp(extensionDir, stagedExtDir, { recursive: true })

    // If caller supplied a built runtime directory (e.g., dist/) and the
    // extension doesn't already contain synced assets, stage them for Quarto.
    if (runtimeAssetsDir && !scriptUrl) {
      const absRuntime = resolve(runtimeAssetsDir)
      const runtimeJs = join(absRuntime, 'classroom-notebook.js')
      if (existsSync(runtimeJs)) {
        await copyIfExists(runtimeJs, join(stagedExtDir, 'assets', 'classroom-notebook.js'))
        await copyIfExists(join(absRuntime, 'assets', 'pdfjs'), join(stagedExtDir, 'assets', 'pdfjs'))
      }
    }

    // 2. Stage ONLY the solution-free student QMD and its transitive student assets.
    // The render copy maps `format.html` -> `format.hw-notebook-html` so
    // `quarto render --to hw-notebook-html` applies portable HTML options
    // (`theme`, `include-in-header`, `html-math-method`, etc.) to the web
    // handout, while the embedded/emitted student QMD stays pure `format: html`.
    const stagedQmdPath = join(stagingDir, qmdFilename)
    const stagedRenderQmd = mapHtmlFormatToTarget(portableStudentQmd, 'hw-notebook-html')
    await writeFile(stagedQmdPath, stagedRenderQmd, 'utf8')
    const embeddedSourceFilename = '.hw-notebook-student-source.qmd'
    await writeFile(join(stagingDir, embeddedSourceFilename), portableStudentQmd, 'utf8')

    const copiedAssetsSet = new Set()
    for (const parentAsset of parentResolved.stagedAssets) {
      const destAsset = resolve(stagingDir, parentAsset.archiveRelPath)
      if (!isContainedPath(stagingDir, destAsset)) {
        throw new Error(`Staged asset path escapes staging directory: ${parentAsset.archiveRelPath}`)
      }
      await mkdir(dirname(destAsset), { recursive: true })
      await copyFile(parentAsset.realSrc, destAsset)
      copiedAssetsSet.add(parentAsset.archiveRelPath)
    }

    const pendingDocs = [{ sourceDir: inputDir, stagedRelDir: '', text: portableStudentQmd }]
    let needsMinimalQuartoProject = false

    while (pendingDocs.length > 0) {
      const current = pendingDocs.shift()
      for (const ref of collectStudentAssetRefs(current.text, { allowParentRelative: true })) {
        const isRootRelative = ref.startsWith('/')
        if (isRootRelative) needsMinimalQuartoProject = true
        const relOut = isRootRelative
          ? ref.replace(/^\/+/, '')
          : (current.stagedRelDir ? join(current.stagedRelDir, ref) : ref).replaceAll('\\', '/')

        if (relOut.split('/').includes('..')) {
          throw new Error(`Student dependency escapes project root: ${ref}`)
        }
        if (SOLUTION_PATH_RE.test(relOut)) {
          throw new Error(`Refusing to stage solution-named dependency in student bundle: ${ref}`)
        }
        if (copiedAssetsSet.has(relOut)) continue

        const srcAsset = isRootRelative
          ? resolve(absProjectRoot, relOut)
          : resolve(current.sourceDir, ref)
        if (!existsSync(srcAsset)) continue

        const realSrc = await realpath(srcAsset)
        if (!isContainedPath(realProjectRoot, realSrc) && realSrc !== realProjectRoot) {
          throw new Error(`Student dependency escapes project root: ${ref}`)
        }
        if (realSrc === realMasterPath) {
          throw new Error(`Refusing to stage authored master QMD as a student dependency: ${ref}`)
        }

        const info = await stat(realSrc)
        if (!info.isFile()) continue

        // Fail closed if a referenced markdown/qmd file carries solution blocks.
        if (/\.(?:qmd|md|rmd)$/i.test(relOut)) {
          const text = await readFile(realSrc, 'utf8')
          if (/^:{3,}\s*\{[^}]*(?:\.(?:callout-solution|solution)\b|#sol-)/m.test(text)) {
            throw new Error(`Refusing to stage dependency containing solution blocks: ${ref}`)
          }
          if (!relOut.startsWith('_extensions/')) {
            pendingDocs.push({
              sourceDir: dirname(srcAsset),
              stagedRelDir: dirname(relOut) === '.' ? '' : dirname(relOut),
              text,
            })
          }
        }

        const destAsset = resolve(stagingDir, relOut)
        if (!isContainedPath(stagingDir, destAsset)) {
          throw new Error(`Staged asset path escapes staging directory: ${relOut}`)
        }
        await mkdir(dirname(destAsset), { recursive: true })
        await copyFile(realSrc, destAsset)
        copiedAssetsSet.add(relOut)
      }
    }

    // Root-relative `{{< include /... >}}` requires a project root marker
    // (`_quarto.yml`) both during staging render AND when the student renders
    // the downloaded ZIP from an empty folder.
    if (needsMinimalQuartoProject && !copiedAssetsSet.has('_quarto.yml')) {
      const minimalProjectYaml = 'project:\n  type: default\n'
      await writeFile(join(stagingDir, '_quarto.yml'), minimalProjectYaml, 'utf8')
      copiedAssetsSet.add('_quarto.yml')
    }

    const copiedAssets = [...copiedAssetsSet].sort()
    const assetsManifestFilename = '.hw-notebook-assets-manifest.json'
    await writeFile(
      join(stagingDir, assetsManifestFilename),
      `${JSON.stringify(copiedAssets, null, 2)}\n`,
      'utf8',
    )

    // 3. Invoke Quarto on the stripped student QMD ONLY (master never seen by knitr).
    const args = [
      'render',
      qmdFilename,
      '--to',
      'hw-notebook-html',
      '-M',
      'withhold-solutions:true',
      '-M',
      `hw-notebook-student-qmd:${embeddedSourceFilename}`,
      '-M',
      `hw-notebook-assets-manifest:${assetsManifestFilename}`,
    ]
    if (scriptUrl) args.push('-M', `hw-notebook-script:${scriptUrl}`)
    if (pdfjsBase) args.push('-M', `hw-notebook-pdfjs-base:${pdfjsBase}`)

    const { stdout, stderr } = await execFileAsync(quartoBin, args, {
      cwd: stagingDir,
      env: { ...process.env },
      maxBuffer: 16 * 1024 * 1024,
    })

    // 4. Fail-closed verification on rendered HTML before publishing to outputDir.
    const stagedHtmlPath = join(stagingDir, htmlFilename)
    if (!existsSync(stagedHtmlPath)) {
      throw new Error(`Quarto render completed without creating ${htmlFilename}.\n${stderr || stdout}`)
    }
    const renderedHtml = await readFile(stagedHtmlPath, 'utf8')
    assertCleanStudentHtml(renderedHtml, { requireEmbeddedQmd: true })

    // 5. Write verified outputs and staged solution-free asset bundle to outputDir.
    await mkdir(absOutputDir, { recursive: true })
    const outHtmlPath = join(absOutputDir, htmlFilename)
    const outQmdPath = join(absOutputDir, qmdFilename)
    await writeFile(outHtmlPath, renderedHtml, 'utf8')
    await writeFile(outQmdPath, portableStudentQmd, 'utf8')

    const supportDirName = `${stem}_files`
    const stagedSupportDir = join(stagingDir, supportDirName)
    const outSupportDir = join(absOutputDir, supportDirName)
    if (existsSync(stagedSupportDir)) {
      await rm(outSupportDir, { recursive: true, force: true })
      await cp(stagedSupportDir, outSupportDir, { recursive: true })
    }

    for (const relRef of copiedAssets) {
      await copyIfExists(join(stagingDir, relRef), join(absOutputDir, relRef))
    }

    succeeded = true
    return {
      htmlPath: outHtmlPath,
      qmdPath: outQmdPath,
      supportDir: existsSync(outSupportDir) ? outSupportDir : null,
      studentQmd: portableStudentQmd,
      answerCount: stripped.answerCount,
      answerIds: stripped.answerIds,
      warnings: stripped.warnings,
      copiedAssets,
    }
  } finally {
    if (succeeded || !keepTempOnError) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {
        /* best-effort cleanup of ephemeral OS temp staging directory */
      })
    }
  }
}

function parseCliArgs(argv) {
  const opts = {
    inputPath: '',
    outputDir: '_output',
    projectRoot: '',
    quartoBin: process.env.QUARTO_BIN || 'quarto',
    scriptUrl: '',
    pdfjsBase: '',
    runtimeAssetsDir: '',
  }
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--output-dir' || arg === '-o') opts.outputDir = argv[++i] || ''
    else if (arg === '--project-root') opts.projectRoot = argv[++i] || ''
    else if (arg === '--script') opts.scriptUrl = argv[++i] || ''
    else if (arg === '--pdfjs-base') opts.pdfjsBase = argv[++i] || ''
    else if (arg === '--runtime-dir') opts.runtimeAssetsDir = argv[++i] || ''
    else if (arg === '--quarto') opts.quartoBin = argv[++i] || 'quarto'
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node render-handout.mjs <master.qmd> [--output-dir <dir>] [--project-root <dir>] [--script <url>] [--pdfjs-base <url>] [--runtime-dir <dir>]`)
      process.exit(0)
    } else if (!arg.startsWith('-')) {
      positional.push(arg)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  opts.inputPath = positional[0] || ''
  return opts
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2))
  const result = await renderStudentHomework(opts)
  console.log(`Rendered student homework handout: ${result.htmlPath} (${result.answerCount} answer boxes, ${result.copiedAssets.length} bundled assets)`)
  for (const warning of result.warnings) console.warn(`Warning: ${warning}`)
}
