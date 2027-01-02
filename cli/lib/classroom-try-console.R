# Runs a homework's chunks one at a time in the Console's way: in an R that is
# wherever it is, not beside the homework as Preview's is, with the editor able
# to say which document is open. Prints each chunk that stops.
args <- commandArgs(TRUE)
document <- args[1]; script <- tempfile(fileext = ".R")
invisible(knitr::purl(document, script, documentation = 1, quiet = TRUE, encoding = "UTF-8"))
if (requireNamespace("rstudioapi", quietly = TRUE)) {
  open <- function(...) list(id = "open", path = document, contents = readLines(document, warn = FALSE), selection = list())
  shown <- list(isAvailable = function(...) TRUE, documentPath = function(...) document,
    getActiveDocumentContext = open, getSourceEditorContext = open)
  for (name in names(shown)) if (exists(name, asNamespace("rstudioapi"))) utils::assignInNamespace(name, shown[[name]], "rstudioapi")
}
interactive <- function() TRUE
grDevices::pdf(NULL)
lines <- readLines(script, warn = FALSE, encoding = "UTF-8")
starts <- grep("^## ----", lines)
stopped <- 0
for (i in seq_along(starts)) {
  header <- lines[starts[i]]
  code <- lines[seq(starts[i], c(starts, length(lines) + 1)[i + 1] - 1)]
  if (grepl("error *= *TRUE|purl *= *FALSE", header)) next
  problem <- tryCatch({
    utils::capture.output(suppressWarnings(suppressMessages(
      for (piece in parse(text = code, keep.source = FALSE)) { shown <- withVisible(eval(piece, globalenv())); if (shown$visible) print(shown$value) }
    )))
    NULL
  }, error = function(e) conditionMessage(e))
  if (!is.null(problem)) {
    stopped <- stopped + 1
    label <- sub("^#\\| *label: *", "", grep("^#\\| *label:", code, value = TRUE))[1]
    first <- grep("^\\s*(#.*)?$", code, value = TRUE, invert = TRUE)[1]
    cat("STOPPED chunk ", i, " (", if (is.na(label)) substr(first, 1, 60) else label, "): ", gsub("\\s+", " ", problem), "\n", sep = "")
  }
}
cat("RAN", length(starts), "\n")
