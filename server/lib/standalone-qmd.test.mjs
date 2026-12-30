import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, readFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BASELINE_STANDALONE_QUARTO_YML,
  isQmdFile,
  parseQmdFrontmatter,
  prepareStandaloneQmdForMarkdown,
} from './standalone-qmd.mjs'
import { renderMarkdownHover, readMarkdownHover } from './markdown-hover-preview.mjs'
import { compileQuartoRoot } from './build-quarto-root.mjs'

test('parseQmdFrontmatter extracts YAML metadata and leaves body intact', () => {
  const src = `---
title: "Variance Bounds"
subtitle: "Quick working note"
author:
  - Skip
  - Agent
date: 2026-12-08
---

## Claim

Let $\\hat{\\theta}$ be the estimator.
`
  const { meta, body } = parseQmdFrontmatter(src)
  assert.equal(meta.title, 'Variance Bounds')
  assert.equal(meta.subtitle, 'Quick working note')
  assert.deepEqual(meta.author, ['Skip', 'Agent'])
  assert.match(body, /^[\r\n]*## Claim/)
})

test('parseQmdFrontmatter tolerates malformed YAML without throwing', () => {
  const src = `---\ntitle: [unterminated\n---\n\nBody text.\n`
  const { meta, body } = parseQmdFrontmatter(src)
  assert.deepEqual(meta, {})
  assert.match(body, /Body text\./)
})

test('prepareStandaloneQmdForMarkdown normalizes chunk fences, callouts, and YAML header', () => {
  const src = `---
title: "Note on Blocking"
subtitle: "Finite-sample check"
author: "Stat Agent"
date: "2026-12-08"
---

::: {.callout-note title="Main takeaway"}
Blocking reduces variance when $\\rho > 0$.
:::

::: {.callout-warning}
## Caveat
Check degrees of freedom.
:::

\`\`\`{r check-block, echo=TRUE}
mean(c(1, 2, 3))
\`\`\`
`
  const prepared = prepareStandaloneQmdForMarkdown(src, '/tmp/blocking.qmd')
  assert.equal(prepared.title, 'Note on Blocking')
  assert.match(prepared.markdown, /^# Note on Blocking/)
  assert.match(prepared.markdown, /tlda-qmd-subtitle.*Finite-sample check/)
  assert.match(prepared.markdown, /tlda-qmd-meta.*Stat Agent · 2026-12-08/)
  assert.match(prepared.markdown, /tlda-qmd-callout-note/)
  assert.match(prepared.markdown, /Main takeaway/)
  assert.match(prepared.markdown, /tlda-qmd-callout-warning/)
  assert.match(prepared.markdown, /Caveat/)
  assert.match(prepared.markdown, /```r\nmean\(c\(1, 2, 3\)\)\n```/)
})

test('prepareStandaloneQmdForMarkdown does not duplicate H1 if body already starts with one', () => {
  const src = `---\ntitle: "Duplicate"\n---\n\n# Existing Heading\n\nBody.\n`
  const prepared = prepareStandaloneQmdForMarkdown(src, 'dup.qmd')
  assert.equal((prepared.markdown.match(/^# /gm) || []).length, 1)
  assert.match(prepared.markdown, /^# Existing Heading/)
})

test('renderMarkdownHover and readMarkdownHover render .qmd with KaTeX, callouts, and standalone CSS', async () => {
  assert.equal(isQmdFile('notes/idea.qmd'), true)
  assert.equal(isQmdFile('notes/idea.QMD'), true)
  assert.equal(isQmdFile('notes/idea.md'), false)

  const dir = await mkdtemp(join(tmpdir(), 'standalone-qmd-hover-'))
  try {
    const file = join(dir, 'agent-note.qmd')
    await writeFile(file, `---
title: "Agent Derivation"
author: "Helper"
---

::: {.callout-tip}
For $n \\ge 2$, $\\mathbb{E}[\\bar{X}] = \\mu$.
:::

\`\`\`{python}
x = 1 + 2
\`\`\`
`)
    const html = await readMarkdownHover(file)
    assert.match(html, /<h1[^>]*>Agent Derivation/)
    assert.match(html, /tlda-qmd-callout-tip/)
    assert.match(html, /tlda-qmd-meta/)
    assert.match(html, /katex/)
    assert.match(html, /\.tlda-qmd-callout/)
    assert.doesNotMatch(html, /prefers-color-scheme:\s*dark/)
    assert.throws(() => renderMarkdownHover('hi', 'script.py'), /Markdown or Quarto/)
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('compileQuartoRoot injects baseline _quarto.yml for standalone .qmd and cleans it up', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'standalone-qmd-root-'))
  try {
    const qmdPath = join(dir, 'note.qmd')
    await writeFile(qmdPath, '---\ntitle: "Standalone"\n---\n\nHello.\n')

    let seenQuartoYml = null
    const result = await compileQuartoRoot({
      projectDir: dir,
      root: 'note.qmd',
      log: () => {},
      execQuarto: async (_bin, _args, { cwd }) => {
        seenQuartoYml = await readFile(join(cwd, '_quarto.yml'), 'utf8')
        await writeFile(join(cwd, 'note.html'), '<!doctype html><html><body>Hello</body></html>')
        return { stdout: '', stderr: 'Output created: note.html\n' }
      },
    })
    assert.equal(result.outputPath, join(dir, 'note.html'))
    assert.equal(seenQuartoYml, BASELINE_STANDALONE_QUARTO_YML)
    assert.match(seenQuartoYml, /callout-appearance:\s*simple/)
    assert.match(seenQuartoYml, /callout-icon:\s*false/)
    assert.match(seenQuartoYml, /highlight-style:\s*haddock/)
    assert.match(seenQuartoYml, /html-math-method:\s*katex/)
    // Ephemeral _quarto.yml must be cleaned up after compilation
    await assert.rejects(access(join(dir, '_quarto.yml')))
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('compileQuartoRoot preserves existing _quarto.yml without overwriting or deleting it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'standalone-qmd-existing-'))
  try {
    const existingYml = 'project:\n  type: book\n'
    await writeFile(join(dir, '_quarto.yml'), existingYml)
    await writeFile(join(dir, 'chapter.qmd'), '# Chapter\n')

    let seenQuartoYml = null
    const result = await compileQuartoRoot({
      projectDir: dir,
      root: 'chapter.qmd',
      log: () => {},
      execQuarto: async (_bin, _args, { cwd }) => {
        seenQuartoYml = await readFile(join(cwd, '_quarto.yml'), 'utf8')
        await writeFile(join(cwd, 'chapter.html'), '<!doctype html><html><body>Chapter</body></html>')
        return { stdout: '', stderr: 'Output created: chapter.html\n' }
      },
    })
    assert.equal(result.outputPath, join(dir, 'chapter.html'))
    assert.equal(seenQuartoYml, existingYml)
    assert.equal(await readFile(join(dir, '_quarto.yml'), 'utf8'), existingYml)
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('compileQuartoRoot skips baseline _quarto.yml when a standalone .qmd declares a custom format extension', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'standalone-qmd-custom-format-'))
  try {
    await writeFile(join(dir, 'analysis.qmd'), '---\ntitle: "Notebook"\nformat: tlda-notebook-html\n---\n\nHello.\n')

    let hadQuartoYml = false
    const result = await compileQuartoRoot({
      projectDir: dir,
      root: 'analysis.qmd',
      log: () => {},
      execQuarto: async (_bin, _args, { cwd }) => {
        try {
          await access(join(cwd, '_quarto.yml'))
          hadQuartoYml = true
        } catch { /* expected absent when custom format extension owns defaults */ }
        await writeFile(join(cwd, 'analysis.html'), '<!doctype html><html><body>Hello</body></html>')
        return { stdout: '', stderr: 'Output created: analysis.html\n' }
      },
    })
    assert.equal(result.outputPath, join(dir, 'analysis.html'))
    assert.equal(hadQuartoYml, false)
  } finally {
    await rm(dir, { recursive: true })
  }
})
