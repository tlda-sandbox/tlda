import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { spellOutTidyverse } from '../packages/tlda-notebook/src/core/tidyverse.mjs'

test('library(tidyverse) loads its packages one by one in the browser, and no line moves', () => {
  for (const line of ['library(tidyverse)', 'library("tidyverse")', "require( 'tidyverse' )", 'library(tidyverse, quietly = TRUE)']) {
    const code = spellOutTidyverse(`x = 1 # it's a start\n${line}\nggplot()`)
    assert.match(code, /^x = 1 # it's a start\n.*library\(ggplot2\); library\(dplyr\).*\nggplot\(\)$/, line)
    assert.doesNotMatch(code, /tidyverse/)
  }
  for (const other of ['library(tidyr)', 'tidyverse_logo()', '"tidyverse"', 'print("library(tidyverse)")', "x = 'a \\' library(tidyverse)'", '# library(tidyverse)']) assert.equal(spellOutTidyverse(other), other)
})

test('what stands for it is R, and says that it loaded', t => {
  try { execFileSync('Rscript', ['--version'], { stdio: 'ignore' }) } catch { return t.skip('R is not here') }
  const code = `library = function(...) NULL; requireNamespace = function(...) FALSE\n${spellOutTidyverse('if (!require(tidyverse)) stop("no")\ncat("loaded", isTRUE(require(tidyverse)))')}`
  assert.equal(execFileSync('Rscript', ['-e', code], { encoding: 'utf8' }), 'loaded TRUE')
})
