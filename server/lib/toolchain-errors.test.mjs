import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

import { extractPdfArtifacts } from './build-pdf.mjs'
import { quartoBinary } from './build-quarto-root.mjs'
import { compileLaTeX } from './build-runner.mjs'
import { buildSvgPage } from './ensure.mjs'
import { isMissingCommandError, missingToolchainError } from '../../shared/toolchain-errors.mjs'

const execFileAsync = promisify(execFile)

test('PDF build without Poppler reports Poppler and install instructions instead of raw ENOENT', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-no-poppler-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pdfPath = join(dir, 'sample.pdf')
  writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n')

  await assert.rejects(
    () => extractPdfArtifacts({
      pdfPath,
      outDir: join(dir, 'out'),
      target: 'sample',
      project: { name: 'sample', title: 'Sample' },
      env: { PATH: '' },
    }),
    error => {
      assert.doesNotMatch(error.message, /^spawn pdfinfo ENOENT/)
      assert.match(error.message, /PDF \(\.pdf\) builds require Poppler/)
      assert.match(error.message, /"pdfinfo" was not found on PATH/)
      assert.match(error.message, /brew install poppler/)
      assert.match(error.message, /poppler-utils/)
      assert.equal(error.dependency, 'pdfinfo')
      return true
    },
  )
})

test('Quarto build without quarto reports Quarto and install instructions instead of shell command failure', async () => {
  await assert.rejects(
    () => quartoBinary({ candidates: [], env: { PATH: '/usr/bin:/bin' } }),
    error => {
      assert.doesNotMatch(error.message, /^Command failed:/)
      assert.match(error.message, /Quarto \(\.qmd\) builds require Quarto/)
      assert.match(error.message, /"quarto" was not found on PATH/)
      assert.match(error.message, /quarto\.org\/docs\/get-started/)
      assert.equal(error.dependency, 'quarto')
      return true
    },
  )
})

test('LaTeX build without pdflatex reports TeX Live / MacTeX instead of "DVI file not created"', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-no-tex-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const srcDir = join(dir, 'source')
  const buildDir = join(dir, 'build')
  const projDir = join(dir, 'proj')
  mkdirSync(srcDir, { recursive: true })
  mkdirSync(buildDir, { recursive: true })
  mkdirSync(projDir, { recursive: true })
  writeFileSync(join(srcDir, 'paper.tex'), '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')

  const logs = []
  await assert.rejects(
    () => compileLaTeX({
      name: 'no-tex-paper',
      srcDir,
      buildDir,
      projDir,
      texBase: 'paper',
      texDir: srcDir,
      texPath: join(srcDir, 'paper.tex'),
      addLog: line => logs.push(line),
      run: ([program, ...args], opts = {}) => execFileAsync(program, args, { ...opts, env: { ...opts.env, PATH: '/usr/bin:/bin' } }),
    }),
    error => {
      assert.notEqual(error.message, 'DVI file not created')
      assert.match(error.message, /LaTeX \(\.tex\) builds require a TeX distribution/)
      assert.match(error.message, /"pdflatex" was not found on PATH/)
      assert.match(error.message, /mactex-no-gui/)
      assert.match(error.message, /texlive-latex-base/)
      assert.equal(error.dependency, 'pdflatex')
      return true
    },
  )
})

test('LaTeX SVG page rendering without dvisvgm reports dvisvgm and install instructions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tlda-no-dvisvgm-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outDir = join(dir, 'out')
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'paper.dvi'), 'stub-dvi')

  const savedPath = process.env.PATH
  process.env.PATH = '/usr/bin:/bin'
  t.after(() => { process.env.PATH = savedPath })

  await assert.rejects(
    () => buildSvgPage({ name: `no-dvisvgm-${Date.now()}`, version: 'deadbee', texBase: 'paper', outDir, srcDir: null }, 1, 'paper-page-1.svg'),
    error => {
      assert.match(error.message, /LaTeX page rendering requires dvisvgm/)
      assert.match(error.message, /"dvisvgm" was not found on PATH/)
      assert.match(error.message, /mactex-no-gui/)
      assert.equal(error.dependency, 'dvisvgm')
      return true
    },
  )
})

test('isMissingCommandError does not misclassify normal TeX package-not-found compile errors', () => {
  const texErr = Object.assign(new Error('Command failed: pdflatex paper.tex'), {
    code: 1,
    stderr: "! LaTeX Error: File `nonexistent.sty' not found.\n",
  })
  assert.equal(isMissingCommandError(texErr, 'pdflatex'), false)
  assert.equal(isMissingCommandError({ code: 'ENOENT', message: 'spawn pdfinfo ENOENT' }, 'pdfinfo'), true)
  assert.equal(isMissingCommandError({ code: 127, stderr: 'sh: pdflatex: command not found\n' }, 'pdflatex'), true)
})

test('missing git-filter-repo reports install instructions without ENOENT so CLI retry does not spin forever', () => {
  const err = missingToolchainError('git-filter-repo', 'git-filter-repo')
  assert.match(err.message, /Project linking requires git-filter-repo/)
  assert.match(err.message, /brew install git-filter-repo/)
  assert.doesNotMatch(err.message, /ENOENT/i)
  assert.equal(err.dependency, 'git-filter-repo')
})
