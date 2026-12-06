// Isomorphic helpers and pure-R FutureBackend / worker scripts for parallel
// `furrr::future_map_*()` execution across browser WebR workers.

export const DEFAULT_MAX_WEBR_WORKERS = 4

const FUTURE_USAGE_RE = /\b(?:furrr|future_map\w*|future_walk\w*|future_pmap\w*|future_imap\w*|future_lapply|future_sapply|future_vapply|future_apply|future_mapply|future_Map|future_replicate|future::|plan\s*\()/
const FURRR_USAGE_RE = /\b(?:furrr|future_map\w*|future_walk\w*|future_pmap\w*|future_imap\w*|furrr_options)\b/
const EXPLICIT_SEQUENTIAL_RE = /\bplan\s*\(\s*(?:future::)?(?:sequential|["']sequential["'])\b/
const EXPLICIT_PARALLEL_PLAN_RE = /\bplan\s*\(\s*(?:future::)?(?:multisession|multicore|tlda_webr_workers|["']multisession["']|["']multicore["'])\b/

function stripRComments(source) {
  return String(source || '').replace(/#[^\n]*/g, '')
}

/** True when an R chunk references `furrr`, `future`, or `plan(...)`. */
export function needsFutureParallel(source) {
  return FUTURE_USAGE_RE.test(stripRComments(source))
}

/** True when an R chunk specifically needs the `furrr` package installed. */
export function needsFurrrPackage(source) {
  return FURRR_USAGE_RE.test(stripRComments(source))
}

/** True when the student explicitly requests `plan(sequential)` in this chunk. */
export function explicitSequentialPlan(source) {
  return EXPLICIT_SEQUENTIAL_RE.test(stripRComments(source))
}

/** True when the student explicitly requests a parallel `plan(multisession)` / `plan(multicore)` in this chunk. */
export function explicitParallelPlan(source) {
  return EXPLICIT_PARALLEL_PLAN_RE.test(stripRComments(source))
}

/**
 * Determine how many browser WebR workers are safe and supported in this
 * browser environment, returning `{ max, reason }`.
 */
export function computeWorkerLimit({
  hardwareConcurrency = 1,
  crossOriginIsolated = false,
  hasWorker = false,
  hasSharedArrayBuffer = false,
  isPhone = false,
  maxWorkers = DEFAULT_MAX_WEBR_WORKERS,
} = {}) {
  if (isPhone) {
    return { max: 0, reason: 'phone layout keeps R sequential to preserve memory' }
  }
  if (!hasWorker) {
    return { max: 0, reason: 'Web Workers are not available in this browser' }
  }
  if (!crossOriginIsolated || !hasSharedArrayBuffer) {
    return { max: 0, reason: 'SharedArrayBuffer requires cross-origin isolation (COOP/COEP)' }
  }
  const cores = Math.max(1, Math.floor(Number(hardwareConcurrency) || 1))
  const cap = Math.max(1, Math.floor(Number(maxWorkers) || DEFAULT_MAX_WEBR_WORKERS))
  // Reserve one core for the main R session and browser UI.
  const available = Math.min(cap, cores - 1)
  if (available < 2) {
    return {
      max: 0,
      reason: `browser reports ${cores} CPU core(s), leaving fewer than 2 cores for parallel workers`,
    }
  }
  return { max: available, reason: '' }
}

/** Encode a Uint8Array to lowercase hex (fast, zero-dependency). */
export function bytesToHex(bytes) {
  const hex = new Array(bytes.length)
  for (let i = 0; i < bytes.length; i++) {
    hex[i] = bytes[i].toString(16).padStart(2, '0')
  }
  return hex.join('')
}

/** Decode a hex string to Uint8Array. */
export function hexToBytes(hex) {
  const clean = String(hex || '').trim()
  if (clean.length % 2 !== 0) throw new Error('Invalid hex payload length.')
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) {
    const byte = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
    if (!Number.isFinite(byte)) throw new Error('Invalid hex payload character.')
    out[i] = byte
  }
  return out
}

/**
 * Pure-R worker entry point installed into every background WebR worker once at
 * boot. Evaluates a serialized `future:::getFutureData(future)` payload via
 * `future:::evalFuture(data)` and writes the serialized `FutureResult` back.
 */
export const TLDA_WEBR_WORKER_INIT_R = `
.tlda_worker_run <- function(input, output) {
  raw_in <- readBin(input, "raw", n = file.info(input)$size)
  unlink(input)
  data <- unserialize(raw_in)
  pkgs <- unique(as.character(c(
    if (is.list(data)) data$packages,
    if (is.list(data) && is.list(data$future)) data$future$packages
  )))
  pkgs <- pkgs[!is.na(pkgs) & nzchar(pkgs)]
  if (length(pkgs)) {
    missing <- pkgs[!vapply(pkgs, requireNamespace, logical(1), quietly = TRUE)]
    if (length(missing)) webr::install(missing, quiet = TRUE)
  }
  res <- future:::evalFuture(data)
  writeBin(serialize(res, NULL), output)
  invisible(NULL)
}
`

/**
 * Pure-R `future::FutureBackend` implementation registered in the main WebR
 * session on first `furrr`/`future` use. Talks directly to
 * `globalThis.__tldaWebrPool` via `webr::eval_js(..., await = TRUE)` so
 * ordinary `furrr::future_map_*()` and `future::plan(multisession)` run in
 * parallel across browser WebR workers while keeping one persistent main R
 * session and clean sequential fallback.
 */
export const TLDA_WEBR_FUTURE_BACKEND_R = `
local({
  if (!is.null(getOption("tlda.webr_future"))) return(invisible(NULL))
  ns_future <- asNamespace("future")
  if (!exists("FutureBackend", envir = ns_future, inherits = FALSE)) {
    stop("Installed future package does not expose FutureBackend.")
  }

  env <- new.env(parent = globalenv())
  env$default_activated <- FALSE

  hex_lut <- integer(256L)
  hex_lut[49:58] <- 0:9
  hex_lut[66:71] <- 10:15
  hex_lut[98:103] <- 10:15

  to_hex <- function(raw_bytes) {
    paste(as.character(raw_bytes), collapse = "")
  }

  from_hex <- function(hex_str) {
    if (!nzchar(hex_str)) return(raw(0))
    codes <- as.integer(charToRaw(hex_str))
    vals <- hex_lut[codes + 1L]
    idx <- seq.int(1L, length(vals), by = 2L)
    as.raw(vals[idx] * 16L + vals[idx + 1L])
  }

  js <- function(code) {
    webr::eval_js(code, await = TRUE)
  }

  future_internal <- function(name) {
    get(name, envir = asNamespace("future"), mode = "function", inherits = FALSE)
  }

  registry <- function(backend, action, ...) {
    future_internal("FutureRegistry")(backend[["reg"]], action = action, ..., earlySignal = FALSE)
  }

  max_workers <- function() {
    val <- tryCatch(as.integer(js("globalThis.__tldaWebrPool ? globalThis.__tldaWebrPool.maxWorkers() : 0")),
                    error = function(e) 0L)
    if (length(val) != 1L || is.na(val)) 0L else val
  }

  TldaWebrWorkersFutureBackend <- function(workers = NULL, ...) {
    avail <- max_workers()
    if (avail < 2L) {
      return(future::SequentialFutureBackend(...))
    }
    requested <- if (is.null(workers)) avail else as.integer(workers)
    if (length(requested) != 1L || is.na(requested) || requested < 2L) {
      return(future::SequentialFutureBackend(...))
    }
    requested <- min(requested, avail)
    started <- tryCatch(
      as.integer(js(sprintf("globalThis.__tldaWebrPool.ensureStarted(%d)", requested))),
      error = function(e) {
        warning("Browser WebR workers could not start (", conditionMessage(e), "); falling back to sequential.", call. = FALSE)
        0L
      }
    )
    if (length(started) != 1L || is.na(started) || started < 2L) {
      return(future::SequentialFutureBackend(...))
    }
    core <- future::FutureBackend(..., reg = "workers-tlda-webr", workers = started)
    core[["futureClasses"]] <- c("TldaWebrWorkersFuture", "MultiprocessFuture", core[["futureClasses"]])
    structure(core, class = c("TldaWebrWorkersFutureBackend", "MultiprocessFutureBackend",
                              "FutureBackend", class(core)))
  }

  tlda_webr_workers <- function(..., workers = NULL, envir = parent.frame()) {
    stop("tlda_webr_workers() must be passed to future::plan(), not called directly.", call. = FALSE)
  }
  class(tlda_webr_workers) <- c("tlda_webr_workers", "multiprocess", "future", "function")
  attr(tlda_webr_workers, "init") <- TRUE
  attr(tlda_webr_workers, "factory") <- TldaWebrWorkersFutureBackend

  launch_future <- function(backend, future, ...) {
    repeat {
      running <- registry(backend, "list")
      if (length(running) < backend[["workers"]]) break
      ids <- vapply(running, function(f) as.integer(f[[".tlda_task_id"]]), integer(1))
      js(sprintf("globalThis.__tldaWebrPool.waitAny([%s])", paste(ids, collapse = ",")))
      registry(backend, "collect-first")
    }
    future[["backend"]] <- backend
    future[["workers"]] <- backend[["workers"]]
    data <- future_internal("getFutureData")(future)
    future[["state"]] <- "submitted"
    hex_in <- to_hex(serialize(data, NULL))
    task_id <- as.integer(js(sprintf('globalThis.__tldaWebrPool.submitHex("%s")', hex_in)))
    future[[".tlda_task_id"]] <- task_id
    future[["state"]] <- "running"
    registry(backend, "add", future = future)
    invisible(future)
  }

  resolved_future <- function(x, ...) {
    if (NextMethod()) return(TRUE)
    state <- x[["state"]]
    if (state %in% c("finished", "interrupted")) return(TRUE)
    if (state == "created") {
      future::run(x)
      return(FALSE)
    }
    identical(js(sprintf("globalThis.__tldaWebrPool.state(%d)", as.integer(x[[".tlda_task_id"]]))), "done")
  }

  result_future <- function(future, ...) {
    state <- future[["state"]]
    if (state == "finished") return(future[["result"]])
    if (state == "interrupted") stop(future[["result"]])
    task_id <- as.integer(future[[".tlda_task_id"]])
    reply <- js(sprintf("globalThis.__tldaWebrPool.collect(%d)", task_id))
    js(sprintf("globalThis.__tldaWebrPool.release(%d)", task_id))
    registry(future[["backend"]], "remove", future = future)
    if (is.character(reply) && length(reply) == 1L && startsWith(reply, "R:")) {
      val <- unserialize(from_hex(substring(reply, 3L)))
      future[["result"]] <- val
      future[["state"]] <- "finished"
      return(val)
    }
    msg <- if (is.character(reply) && length(reply) == 1L && nchar(reply) > 2L) substring(reply, 3L) else "unknown worker error"
    if (is.character(reply) && length(reply) == 1L && startsWith(reply, "C:")) {
      future[["state"]] <- "interrupted"
      err <- future::FutureInterruptError(paste0("the future was canceled on its webR worker: ", msg), future = future)
      future[["result"]] <- err
      stop(err)
    }
    stop(future::FutureError(paste0("a webR worker failed to evaluate the future: ", msg), future = future))
  }

  nbr_of_workers <- function(evaluator) {
    as.integer(evaluator[["workers"]])
  }

  nbr_of_free_workers <- function(evaluator, background = FALSE, ...) {
    as.integer(evaluator[["workers"]]) - length(registry(evaluator, "list"))
  }

  interrupt_future <- function(backend, future, ...) {
    task_id <- future[[".tlda_task_id"]]
    if (!is.null(task_id) && !is.na(task_id)) {
      try(js(sprintf("globalThis.__tldaWebrPool.cancel(%d)", as.integer(task_id))), silent = TRUE)
    }
    future[["state"]] <- "interrupted"
    future
  }

  stop_workers <- function(backend, ...) {
    for (f in registry(backend, "list")) {
      task_id <- f[[".tlda_task_id"]]
      if (!is.null(task_id) && !is.na(task_id)) {
        try(js(sprintf("globalThis.__tldaWebrPool.cancel(%d)", as.integer(task_id))), silent = TRUE)
      }
    }
    registry(backend, "reset")
    backend
  }

  registerS3method("launchFuture", "TldaWebrWorkersFutureBackend", launch_future, envir = ns_future)
  registerS3method("resolved", "TldaWebrWorkersFuture", resolved_future, envir = ns_future)
  registerS3method("result", "TldaWebrWorkersFuture", result_future, envir = ns_future)
  registerS3method("nbrOfWorkers", "TldaWebrWorkersFutureBackend", nbr_of_workers, envir = ns_future)
  registerS3method("nbrOfFreeWorkers", "TldaWebrWorkersFutureBackend", nbr_of_free_workers, envir = ns_future)
  registerS3method("interruptFuture", "TldaWebrWorkersFutureBackend", interrupt_future, envir = ns_future)
  registerS3method("stopWorkers", "TldaWebrWorkersFutureBackend", stop_workers, envir = ns_future)

  # Map ordinary portable plan(multisession) / plan(multicore) calls onto browser
  # WebR workers (or sequential fallback) so student .qmd files need zero
  # browser-only boilerplate and work identically in Positron.
  install_plan_shim <- function() {
    shim_name <- "tlda:webr-parallel"
    if (shim_name %in% search()) detach(shim_name, character.only = TRUE)
    shim <- new.env(parent = emptyenv())
    shim$tlda_webr_workers <- tlda_webr_workers
    shim$multisession <- tlda_webr_workers
    shim$multicore <- tlda_webr_workers
    attach(shim, pos = 2L, name = shim_name, warn.conflicts = FALSE)
  }

  setHook(packageEvent("future", "attach"), function(...) install_plan_shim(), action = "append")
  install_plan_shim()

  env$webr_workers <- tlda_webr_workers
  env$install_plan_shim <- install_plan_shim
  env$max_workers <- max_workers
  options(tlda.webr_future = env)
})
`
