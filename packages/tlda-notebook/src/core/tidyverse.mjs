// What `library(tidyverse)` attaches. The bundle itself does not load in the browser's R.
const TIDYVERSE = ['ggplot2', 'dplyr', 'tidyr', 'readr', 'purrr', 'tibble', 'stringr']
const LOADS_IT = /\b(?:library|require)\(\s*(["']?)tidyverse\1\s*\)/g

/** R code with that line written out, on the line it was on. */
export const spellOutTidyverse = code => String(code).replace(LOADS_IT, `invisible(suppressPackageStartupMessages({ ${TIDYVERSE.map(name => `library(${name})`).join('; ')} }))`)
