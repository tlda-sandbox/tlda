import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { extractDeckRContext, resolveProjectDeckRContext } from './deck-r-context.mjs'

test('extractDeckRContext expands root-relative includes, stages CSV/source/list.files, filters chunks, and guards library()', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-deck-r-ctx-'))
  try {
    fs.mkdirSync(path.join(root, 'shared', 'pkg', 'R'), { recursive: true })
    fs.mkdirSync(path.join(root, 'decks', 'data'), { recursive: true })
    const runtimeDir = path.join(root, 'decks', 'lecture_files', 'libs', 'quarto-contrib', 'live-runtime')
    fs.mkdirSync(runtimeDir, { recursive: true })
    fs.writeFileSync(path.join(runtimeDir, 'bundle-shared.data.gz'), 'gz')
    fs.writeFileSync(path.join(runtimeDir, 'bundle-shared.js.metadata'), '{"gzip":true}')

    fs.writeFileSync(path.join(root, 'shared', 'helpers.R'), 'helper_fn <- function(x) x + 1\n')
    fs.writeFileSync(path.join(root, 'shared', 'pkg', 'R', 'alpha.R'), 'alpha_fn <- function() 42\n')
    fs.writeFileSync(path.join(root, 'shared', 'pkg', 'R', 'beta.r'), 'beta_fn <- function() 99\n')

    fs.writeFileSync(
      path.join(root, 'shared', 'common.qmd'),
      [
        '```{r}',
        '#| include: false',
        'library(tidyverse)',
        'library(scales)',
        'source("shared/helpers.R")',
        'for (f in sort(list.files("shared/pkg/R", pattern = "[.][Rr]$", full.names = TRUE))) source(f)',
        'groupa = "#F8766D"',
        'groupb = "#00BFC4"',
        '```',
      ].join('\n'),
    )
    fs.writeFileSync(
      path.join(root, 'decks', 'data', 'sample.csv'),
      'x,y\n1,10\n2,20\n',
    )
    fs.writeFileSync(
      path.join(root, 'decks', 'lecture.qmd'),
      [
        '{{< include shared/common.qmd >}}',
        '```{r}',
        '#| label: load-data',
        'df = read.csv("data/sample.csv")',
        '```',
        '```{webr}',
        '#| include: false',
        'webr_setup_val = 123',
        '```',
        '```{webr}',
        '#| label: interactive-exercise',
        'sim_draws = replicate(10000, mean(rnorm(10)))',
        '```',
        '```{r}',
        '#| fig-width: 7',
        '#| fig-height: 4',
        'p_slide = ggplot(df) + geom_point(aes(x=x, y=y))',
        'p_slide',
        '```',
        '```{r}',
        '#| eval: false',
        'broken_never_run = stop("should not be included")',
        '```',
        '```{r}',
        'ggplot(df) + geom_point(aes(x=x, y=y))',
        '```',
      ].join('\n'),
    )

    const ctx = await extractDeckRContext({
      sourceRoot: root,
      docFile: 'decks/lecture.html',
    })
    assert.equal(
      ctx.chunks.length,
      3,
      'kept shared setup chunk, data-loading {r} chunk, and include:false {webr} chunk while skipping fig-width {r}, interactive {webr}, eval:false, and pure plot chunks',
    )
    assert.equal(ctx.chunks[0].includes('groupa = "#F8766D"'), true)
    assert.equal(ctx.chunks[0].includes('library(tidyverse)'), false, 'rewrote library(tidyverse) for WebR')
    assert.equal(
      ctx.chunks[0].includes(
        'if (requireNamespace("scales", quietly = TRUE)) suppressPackageStartupMessages(library("scales", character.only = TRUE))',
      ),
      true,
      'rewrote library(scales) to requireNamespace guard',
    )
    assert.equal(ctx.chunks[1].includes('read.csv("data/sample.csv")'), true)
    assert.equal(ctx.chunks[2].includes('webr_setup_val = 123'), true)

    const filePaths = ctx.files.map(f => f.path).sort()
    assert.deepEqual(filePaths, [
      'data/sample.csv',
      'shared/helpers.R',
      'shared/pkg/R/alpha.R',
      'shared/pkg/R/beta.r',
    ])
    const sampleFile = ctx.files.find(f => f.path === 'data/sample.csv')
    assert.equal(Buffer.from(sampleFile.base64, 'base64').toString('utf8'), 'x,y\n1,10\n2,20\n')
    assert.deepEqual(ctx.sharedImage, {
      dataFile: 'bundle-shared.data.gz',
      metadataFile: 'bundle-shared.js.metadata',
    })

    const projCtx = await resolveProjectDeckRContext({
      projectDir: root,
      servedFile: 'decks/lecture.html',
    })
    assert.equal(projCtx.chunks.length, 3)
    assert.equal(projCtx.files.length, 4)
    assert.deepEqual(projCtx.sharedImage, {
      dataFile: 'bundle-shared.data.gz',
      metadataFile: 'bundle-shared.js.metadata',
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('extractDeckRContext excludes {r} and {webr} chunks inside .library, .staged, .unplaced, and hidden sections while preserving live chunks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-deck-r-parked-'))
  try {
    fs.mkdirSync(path.join(root, 'decks', 'data'), { recursive: true })
    fs.writeFileSync(path.join(root, 'decks', 'data', 'live.csv'), 'x\n1\n')
    fs.writeFileSync(path.join(root, 'decks', 'data', 'parked.csv'), 'x\n999\n')

    fs.writeFileSync(
      path.join(root, 'decks', 'lecture.qmd'),
      [
        '# Live Section',
        '',
        '## Live Setup',
        '```{r}',
        '#| label: live-setup',
        'live_df = read.csv("data/live.csv")',
        'live_val = 42',
        '```',
        '',
        '## Parked Single Slide {.library}',
        '```{r}',
        '#| label: parked-slide-r',
        'parked_slide_val = 999',
        'parked_df = read.csv("data/parked.csv")',
        '```',
        '```{webr}',
        '#| include: false',
        'parked_slide_webr = 998',
        '```',
        '',
        '## Staged Single Slide {.staged}',
        '```{r}',
        '#| label: staged-slide-r',
        'staged_slide_val = 777',
        '```',
        '',
        '## Live Again After Parked Slide',
        '```{r}',
        '#| label: live-after-parked-slide',
        'live_after_slide = 43',
        '```',
        '',
        '## Unplaced Slide {.unplaced}',
        '```{r}',
        '#| label: unplaced-slide-r',
        'unplaced_val = 666',
        '```',
        '',
        '## Hidden Slide {visibility="hidden"}',
        '```{r}',
        '#| label: hidden-slide-r',
        'hidden_val = 555',
        '```',
        '',
        '## Live With Parked Div',
        '```{r}',
        '#| label: live-before-div',
        'live_before_div = 44',
        '```',
        '::: {.library}',
        '```{r}',
        '#| label: parked-div-r',
        'parked_div_val = 444',
        '```',
        ':::',
        '::: {.staged}',
        '```{r}',
        '#| label: staged-div-r',
        'staged_div_val = 333',
        '```',
        ':::',
        '',
        '# Parked Shelf {.library}',
        '',
        '## Inherited Parked Child',
        '```{r}',
        '#| label: inherited-parked-r',
        'inherited_parked_val = 222',
        '```',
        '```{webr}',
        '#| context: setup',
        'inherited_parked_webr = 221',
        '```',
        '',
        '# Staged Shelf {.staged}',
        '',
        '## Inherited Staged Child',
        '```{r}',
        '#| label: inherited-staged-r',
        'inherited_staged_val = 111',
        '```',
        '',
        '# Final Live Section',
        '```{r}',
        '#| label: live-final',
        'live_final = 45',
        '```',
      ].join('\n'),
    )

    const ctx = await extractDeckRContext({
      sourceRoot: root,
      docFile: 'decks/lecture.html',
    })
    const combined = ctx.chunks.join('\n---\n')

    assert.equal(ctx.chunks.length, 4, `expected only 4 live chunks, got ${ctx.chunks.length}:\n${combined}`)
    assert.match(combined, /live_val = 42/)
    assert.match(combined, /live_after_slide = 43/)
    assert.match(combined, /live_before_div = 44/)
    assert.match(combined, /live_final = 45/)

    for (const leaked of [
      'parked_slide_val',
      'parked_slide_webr',
      'staged_slide_val',
      'unplaced_val',
      'hidden_val',
      'parked_div_val',
      'staged_div_val',
      'inherited_parked_val',
      'inherited_parked_webr',
      'inherited_staged_val',
    ]) {
      assert.equal(combined.includes(leaked), false, `parked chunk leaked into live R context: ${leaked}`)
    }
    assert.deepEqual(
      ctx.files.map(f => f.path),
      ['data/live.csv'],
      'data files referenced only by parked/staged chunks must not be staged',
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
