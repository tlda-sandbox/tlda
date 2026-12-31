import { imageBitmapToDataUrl, mountSharedPackageImage, WEBR_CDN_BASE_URL } from '../../deckRSession'
import { classroomTableMarkdown } from '../../../server/lib/classroom-result-table.mjs'
import {
  explicitParallelPlan,
  explicitSequentialPlan,
  needsFurrrPackage,
  needsFutureParallel,
  TLDA_WEBR_FUTURE_BACKEND_R,
} from '../../../server/lib/classroom-webr-parallel.mjs'
import { ClassroomWebRWorkerPool, mountResourcesInWebR } from './classroom-webr-workers'

const captureTables = `local({
  tables <- list()
  for (expression in parse(text = code)) {
    result <- withVisible(eval(expression, envir = workspace))
    if (!result$visible) next
    value <- result$value
    table <- NULL
    if (is.data.frame(value) && ncol(value)) {
      table <- tryCatch({
        preview <- value[seq_len(min(nrow(value), 60L)), seq_len(min(ncol(value), 16L)), drop = FALSE]
        columns <- lapply(preview, function(column) substr(format(column, trim = TRUE), 1L, 90L))
        if (!all(lengths(columns) == nrow(preview))) stop("Unsupported table column")
        list(headings = names(value)[seq_along(preview)], columns = columns,
          numeric = vapply(preview, is.numeric, logical(1)), dimensions = dim(value))
      }, error = function(error) NULL)
    }
    if (is.null(table)) print(value) else tables[[length(tables) + 1L]] <- table
  }
  tables
})`

const captureTablesAndSvg = `local({
  svg_dir <- tempfile("tlda_svg_")
  dir.create(svg_dir, recursive = TRUE)
  old_dev <- getOption("device")
  options(device = function(...) grDevices::svg(filename = file.path(svg_dir, "plot-%03d.svg"), width = 7, height = 5, onefile = FALSE))
  on.exit({
    while (length(dev.list()) > 0L) try(dev.off(), silent = TRUE)
    options(device = old_dev)
    unlink(svg_dir, recursive = TRUE)
  }, add = TRUE)
  tables <- list()
  for (expression in parse(text = code)) {
    result <- withVisible(eval(expression, envir = workspace))
    if (!result$visible) next
    value <- result$value
    table <- NULL
    if (is.data.frame(value) && ncol(value)) {
      table <- tryCatch({
        preview <- value[seq_len(min(nrow(value), 60L)), seq_len(min(ncol(value), 16L)), drop = FALSE]
        columns <- lapply(preview, function(column) substr(format(column, trim = TRUE), 1L, 90L))
        if (!all(lengths(columns) == nrow(preview))) stop("Unsupported table column")
        list(headings = names(value)[seq_along(preview)], columns = columns,
          numeric = vapply(preview, is.numeric, logical(1)), dimensions = dim(value))
      }, error = function(error) NULL)
    }
    if (is.null(table)) print(value) else tables[[length(tables) + 1L]] <- table
  }
  while (length(dev.list()) > 0L) try(dev.off(), silent = TRUE)
  files <- sort(list.files(svg_dir, pattern = "\\\\.svg$", full.names = TRUE))
  svgs <- lapply(files, function(f) paste(readLines(f, warn = FALSE), collapse = "\\n"))
  list(tables = tables, svgs = svgs)
})`

async function resultTable(table) {
  const headings = await (await table.get('headings')).toArray()
  const columns = await Promise.all((await (await table.get('columns')).toArray()).map(column => column.toArray()))
  const numeric = await (await table.get('numeric')).toArray()
  const dimensions = await (await table.get('dimensions')).toArray()
  const rows = columns[0].map((_, index) => columns.map(column => column[index]))
  return classroomTableMarkdown({ headings, rows, numeric, dimensions })
}

export function classroomNotebookR(setupByQuestion, {
  showTables = true,
  isPhone = false,
  getPreamble = () => [],
  getPackages = () => [],
  noteFiles = () => {},
  getSharedImage = () => null,
  standalone = false,
  getResources = () => [],
  onWorkerChange = null,
} = {}) {
  let session
  let activeWebR = null
  let packagesReady = false
  let preambleRun = 0
  const mounted = new Set()
  let hasCairo = null
  let futureBackendRegistered = false
  let defaultParallelActivated = false
  const installedPackages = new Set()
  const initialized = new Set()

  const workerPool = new ClassroomWebRWorkerPool({
    baseUrl: WEBR_CDN_BASE_URL,
    isPhone,
    getResources,
    getPackages: () => ['future', 'furrr'],
    onChange: onWorkerChange,
  })
  globalThis.__tldaWebrPool = workerPool
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', () => workerPool.close())
  }

  async function ensureFutureSupport(webR, source) {
    if (!needsFutureParallel(source)) return
    const needed = ['future']
    if (needsFurrrPackage(source)) needed.push('furrr')
    const missing = []
    for (const pkg of needed) {
      if (installedPackages.has(pkg)) continue
      const present = await webR.evalRBoolean(`requireNamespace(${JSON.stringify(pkg)}, quietly = TRUE)`).catch(() => false)
      if (present) installedPackages.add(pkg)
      else missing.push(pkg)
    }
    if (missing.length) {
      await webR.installPackages(missing, { quiet: true })
      for (const pkg of missing) installedPackages.add(pkg)
    }
    if (!futureBackendRegistered) {
      await webR.evalRVoid(TLDA_WEBR_FUTURE_BACKEND_R)
      futureBackendRegistered = true
    }
    if (!defaultParallelActivated) {
      defaultParallelActivated = true
      if (!explicitSequentialPlan(source) && !explicitParallelPlan(source) && workerPool.maxWorkers() >= 2) {
        await webR.evalRVoid(`
          local({
            f_env <- getOption("tlda.webr_future")
            if (!is.null(f_env) && inherits(future::plan(), "sequential") && !isTRUE(f_env$default_activated)) {
              f_env$default_activated <- TRUE
              future::plan(f_env$webr_workers)
            }
          })
        `)
      }
    }
  }

  /** Put the files this code names where it looks for them, and the files those name. */
  async function mountFilesFor(webR, source) {
    noteFiles(source)
    for (;;) {
      const fresh = (await workerPool.fetchResources()).filter(([path]) => !mounted.has(path))
      if (!fresh.length) return
      await mountResourcesInWebR(webR, fresh)
      for (const [path, bytes] of fresh) {
        mounted.add(path)
        if (/\.r$/i.test(path)) noteFiles(new TextDecoder().decode(bytes))
      }
    }
  }

  async function getSession() {
    const hasWebRData = Boolean(document.querySelector('script[type="webr-data"]'))
    const hasLiveRuntime = Boolean(document.querySelector('script[src$="/live-runtime.js"]'))
    const module = window._ojs?.ojsConnector?.mainModule
    if (module) {
      try {
        const prelude = await module.value('webROjs')
        return prelude.ensureWebR()
      } catch (error) {
        // A book built with the Quarto Live extension can ship `live-runtime.js`
        // on `{r}`-only pages that have no `webr-data` block; only fall back to
        // standalone WebR when `webROjs` is genuinely absent.
        if (error?.message !== 'webROjs is not defined' || hasWebRData) throw error
      }
    } else if (hasWebRData || (hasLiveRuntime && document.querySelector('script[type^="webr-"][type$="-contents"]'))) {
      throw new Error('Quarto is still loading the R runtime. Try Run again.')
    }
    const url = new URL('webr.mjs', WEBR_CDN_BASE_URL).href
    const { WebR } = await import(/* @vite-ignore */ url)
    const webR = new WebR({ baseUrl: WEBR_CDN_BASE_URL })
    try {
      await webR.init()
      return webR
    } catch (error) {
      webR.close?.()
      throw error
    }
  }

  return {
    workerPool,
    canInterrupt() {
      return Boolean(globalThis.crossOriginIsolated && typeof SharedArrayBuffer === 'function')
    },
    interrupt() {
      workerPool.cancelAll()
      try { activeWebR?.interrupt?.() } catch { /* main WebR may already be idle or closed */ }
    },
    closeWorkers() {
      workerPool.close()
    },
    async run(question, source, audio) {
      session ??= getSession().catch(error => {
        session = undefined
        throw error
      })
      const webR = await session
      activeWebR = webR
      const warnings = []

      if (!packagesReady) {
        const image = getSharedImage()
        if (image) {
          const runtime = document.querySelector('script[src$="/live-runtime.js"]')
          await mountSharedPackageImage(webR, runtime?.src, image, true)
        }
        // A course that posts its R packages has chosen them; otherwise get what the homework attaches.
        if (!image) {
          const missing = []
          for (const name of getPackages()) {
            if (!await webR.evalRBoolean(`requireNamespace(${JSON.stringify(name)}, quietly = TRUE)`)) missing.push(name)
          }
          if (missing.length) {
            await webR.installPackages(missing, { quiet: true })
              .catch(error => warnings.push(`Setup note: could not install ${missing.join(', ')}. ${error.message}`))
          }
        }
        packagesReady = true
      }
      // The document's own code, down to this question.
      const preamble = getPreamble(question)
      for (; preambleRun < preamble.length; preambleRun++) {
        const chunk = preamble[preambleRun]
        if (!chunk?.trim()) continue
        await mountFilesFor(webR, chunk)
        try {
          await webR.evalRVoid(chunk)
        } catch (error) {
          if (standalone) throw new Error(`Notebook setup failed. ${error.message}`)
          warnings.push(`Setup note: ${error.message}`)
        }
      }
      await mountFilesFor(webR, source)

      const setup = setupByQuestion.get(question)
      if (setup && !initialized.has(question)) {
        await webR.evalRVoid(setup)
        initialized.add(question)
      }

      if (hasCairo === null) {
        hasCairo = await webR.evalRBoolean('isTRUE(capabilities("cairo"))').catch(() => false)
      }

      await ensureFutureSupport(webR, source)

      const shelter = await new webR.Shelter()
      try {
        const lastLine = source.trim().split('\n').at(-1)?.trim() || ''
        const withAutoprint = !(audio && lastLine === 'playback')
        const captureTableOutput = showTables && withAutoprint
        const captureSvg = captureTableOutput && hasCairo
        const rCode = captureSvg ? captureTablesAndSvg : captureTableOutput ? captureTables : source
        const result = await shelter.captureR(rCode, {
          env: captureTableOutput ? { code: source, workspace: webR.objs.globalEnv } : webR.objs.globalEnv,
          withAutoprint: !captureTableOutput && withAutoprint,
          captureGraphics: captureSvg ? false : { width: 504, height: 360 },
        }).catch(error => {
          // What failed above this answer is usually why it fails here.
          throw warnings.length ? new Error([...warnings, error.message].join('\n')) : error
        })
        const output = (result.output || [])
          .filter(item => item.type === 'stdout' || item.type === 'stderr')
          .map(item => ({
            output_type: 'stream',
            name: item.type,
            text: typeof item.data === 'string' ? item.data : JSON.stringify(item.data),
          }))
        for (const image of result.images || []) {
          const png = imageBitmapToDataUrl(image)
          if (!png?.startsWith('data:image/png;base64,')) continue
          output.push({ output_type: 'display_data', data: { 'image/png': png.split(',')[1] }, metadata: {} })
        }
        if (captureSvg) {
          const svgs = await (await result.result.get('svgs')).toArray()
          for (const svgItem of svgs) {
            const svgText = await svgItem.toString()
            if (svgText?.includes('<svg')) {
              output.push({ output_type: 'display_data', data: { 'image/svg+xml': svgText }, metadata: {} })
            }
          }
          const tables = await (await result.result.get('tables')).toArray()
          for (const table of tables) {
            output.push({ output_type: 'display_data', data: { 'text/markdown': await resultTable(table) }, metadata: {} })
          }
        } else if (captureTableOutput) {
          for (const table of await result.result.toArray()) {
            output.push({ output_type: 'display_data', data: { 'text/markdown': await resultTable(table) }, metadata: {} })
          }
        }
        if (audio && !output.some(item => item.name === 'stderr')) {
          const values = await shelter.evalR('if (exists("playback") && exists("sample_rate")) c(as.double(sample_rate), as.double(playback)) else numeric()')
          const [sampleRate, ...samples] = await values.toArray()
          if (sampleRate !== undefined) {
            if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 ||
                !samples.length || !samples.every(Number.isFinite)) {
              throw new Error('The R result is not a playable waveform.')
            }
            audio(sampleRate, samples)
          }
        }
        if (warnings.length && output.some(item => item.name === 'stderr')) {
          output.unshift({ output_type: 'stream', name: 'stderr', text: warnings.join('\n') })
        }
        return output
      } finally {
        await shelter.purge()
      }
    },
  }
}
