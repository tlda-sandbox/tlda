# What a chunk made is used again until something it is made from changes: its
# own code, a file it names, or an earlier chunk that made something it uses.
# Each chunk's key is worked out from the document alone, so that it comes out
# the same on another computer and in somebody's copy.
local({
  parsed <- function(code) tryCatch(parse(text = code, keep.source = FALSE), error = function(e) expression())
  files <- function(code) {
    named <- unlist(regmatches(code, gregexpr("\"[^\"\n]+\"|'[^'\n]+'", code)))
    named <- unique(substr(named, 2, nchar(named) - 1))
    named[file.exists(named) & !dir.exists(named)]
  }
  scripts <- function(code) grep("\\.[rR]$", files(code), value = TRUE)
  makes <- function(code) unique(c(codetools::findLocalsList(as.list(parsed(code))),
    unlist(lapply(scripts(code), function(file) makes(readLines(file, warn = FALSE))))))
  uses <- function(code) unique(c(all.names(parsed(code)),
    unlist(lapply(scripts(code), function(file) uses(readLines(file, warn = FALSE))))))
  keys <- NULL
  work_out <- function() {
    chunks <- knitr::knit_code$get()
    # Not its name and the like: those are knitr's to look at.
    chunks <- lapply(chunks, function(code) grep("^\\s*#\\|", code, value = TRUE, invert = TRUE))
    made <- lapply(chunks, makes)
    keys <<- list()
    for (i in seq_along(chunks)) {
      from <- which(vapply(made[seq_len(i - 1)], function(names) any(names %in% uses(chunks[[i]])), TRUE))
      keys[[names(chunks)[i]]] <<- unname(c(tools::md5sum(files(chunks[[i]])), unlist(keys[from]), chunks[[i]]))
      keys[[i]] <<- digest(keys[[i]])
    }
  }
  digest <- function(text) {
    file <- tempfile(); on.exit(unlink(file))
    writeLines(enc2utf8(text), file, useBytes = TRUE)
    unname(tools::md5sum(file))
  }
  setHook(packageEvent("knitr", "onLoad"), function(...) {
    knitr::opts_hooks$set(cache = function(options) {
      if (isTRUE(options$cache > 0)) {
        if (is.null(keys)) work_out()
        options$cache.extra <- c(options$cache.extra, keys[[options$label]])
      }
      options
    })
  })
})
