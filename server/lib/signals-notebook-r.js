import { imageBitmapToDataUrl } from '../../src/deckRSession'
import { signalsTableMarkdown } from './signals-result-table.mjs'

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

async function resultTable(table) {
  const headings = await (await table.get('headings')).toArray()
  const columns = await Promise.all((await (await table.get('columns')).toArray()).map(column => column.toArray()))
  const numeric = await (await table.get('numeric')).toArray()
  const dimensions = await (await table.get('dimensions')).toArray()
  const rows = columns[0].map((_, index) => columns.map(column => column[index]))
  return signalsTableMarkdown({ headings, rows, numeric, dimensions })
}

export function signalsNotebookR(setupByQuestion, { showTables = false } = {}) {
  let session
  const initialized = new Set()

  async function getSession() {
    const module = window._ojs?.ojsConnector?.mainModule
    if (!module) throw new Error('Quarto is still loading the R runtime. Try Run again.')
    const prelude = await module.value('webROjs')
    return prelude.ensureWebR()
  }

  return {
    async run(question, source, audio) {
      session ??= getSession().catch(error => {
        session = undefined
        throw error
      })
      const webR = await session
      const setup = setupByQuestion.get(question)
      if (setup && !initialized.has(question)) {
        await webR.evalRVoid(setup)
        initialized.add(question)
      }
      const shelter = await new webR.Shelter()
      try {
        const withAutoprint = !audio || source.trim().split('\n').at(-1).trim() !== 'playback'
        const captureTableOutput = showTables && withAutoprint
        const result = await shelter.captureR(captureTableOutput ? captureTables : source, {
          env: captureTableOutput ? { code: source, workspace: webR.objs.globalEnv } : undefined,
          withAutoprint: !captureTableOutput && withAutoprint,
          captureGraphics: { width: 504, height: 360 },
        })
        const output = (result.output || []).filter(item => item.type === 'stdout' || item.type === 'stderr')
          .map(item => ({
            output_type: 'stream', name: item.type,
            text: typeof item.data === 'string' ? item.data : JSON.stringify(item.data),
          }))
        for (const image of result.images || []) {
          const png = imageBitmapToDataUrl(image)
          if (!png?.startsWith('data:image/png;base64,')) continue
          output.push({ output_type: 'display_data', data: { 'image/png': png.split(',')[1] }, metadata: {} })
        }
        if (captureTableOutput) {
          for (const table of await result.result.toArray()) {
            output.push({ output_type: 'display_data', data: { 'text/markdown': await resultTable(table) }, metadata: {} })
          }
        }
        if (audio && !output.some(item => item.name === 'stderr')) {
          const values = await shelter.evalR('if (exists("playback") && exists("sample_rate")) c(as.double(sample_rate), as.double(playback)) else numeric()')
          const [sampleRate, ...samples] = await values.toArray()
          if (sampleRate !== undefined) {
            if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 ||
                !samples.length || !samples.every(Number.isFinite)) throw new Error('The R result is not a playable waveform.')
            audio(sampleRate, samples)
          }
        }
        return output
      } finally {
        await shelter.purge()
      }
    },
  }
}
