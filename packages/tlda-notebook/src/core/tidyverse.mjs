// What `library(tidyverse)` attaches. The bundle itself does not load in the browser's R.
const TIDYVERSE = ['ggplot2', 'dplyr', 'tidyr', 'purrr', 'tibble', 'stringr']
// Not among the packages a course posts, so the rest must not fail without it.
const READR = 'if (requireNamespace("readr", quietly = TRUE)) library(readr)'
const ATTACH = `suppressPackageStartupMessages({ ${TIDYVERSE.map(name => `library(${name})`).join('; ')}; ${READR}; invisible(TRUE) })`
// A string or a comment that says it is passed over whole.
const LOADS_IT = /"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'|`[^`]*`|#[^\n]*|\b(?:library|require)(\(\s*(["']?)tidyverse\2\s*(?:,[^()\n]*)?\))/g

/** R code with that line written out, on the line it was on. */
export const spellOutTidyverse = code => String(code).replace(LOADS_IT, (found, loads) => loads ? ATTACH : found)
