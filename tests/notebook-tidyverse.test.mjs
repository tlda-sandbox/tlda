import assert from 'node:assert/strict'
import test from 'node:test'
import { spellOutTidyverse } from '../packages/tlda-notebook/src/core/tidyverse.mjs'

test('library(tidyverse) loads its packages one by one in the browser, and no line moves', () => {
  for (const line of ['library(tidyverse)', 'library("tidyverse")', "require( 'tidyverse' )"]) {
    const code = spellOutTidyverse(`x = 1\n${line}\nggplot()`)
    assert.match(code, /^x = 1\n.*library\(ggplot2\); library\(dplyr\).*\nggplot\(\)$/, line)
    assert.doesNotMatch(code, /tidyverse/)
  }
  for (const other of ['library(tidyr)', 'tidyverse_logo()', '"tidyverse"']) assert.equal(spellOutTidyverse(other), other)
})
