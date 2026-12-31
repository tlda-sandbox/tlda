'use strict'
const path = require('node:path')
const { renderSubmission } = require('./render-submission')

const COLOUR = /\x1b\[[0-9;]*m/g
const NO_QUARTO = 'Quarto isn’t installed on this computer. Install it from https://quarto.org/docs/get-started/'

/** Why a build failed, in words that say what to do about it. */
function explainFailure(error) {
  const text = String(error?.message || error).replace(COLOUR, '')
  if (error?.code === 'ENOSPC' || /no space left on device|not enough space on the disk/i.test(text)) return 'This computer’s disk is full. Delete something you don’t need.'
  if (/spawn .*quarto.* ENOENT/i.test(text)) return NO_QUARTO
  if (/Unable to locate an installed version of R/i.test(text)) return 'R isn’t installed on this computer. Install it from https://cloud.r-project.org/'
  const packages = new Set([...text.matchAll(/there is no package called .(.+?)['’]/g)].map(match => match[1]))
  for (const name of ['knitr', 'rmarkdown']) if (new RegExp(`The ${name} package is not available`, 'i').test(text)) packages.add('knitr').add('rmarkdown')
  if (packages.size) return `R is missing a package. Run this in the Console: install.packages(c(${[...packages].map(name => `"${name}"`).join(', ')}))`
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const from = lines.findIndex(line => /^(Error\b|ERROR\b|!)/.test(line))
  const said = (from < 0 ? lines.slice(-8) : lines.slice(from)).filter(line => !/^(WARN: Error encountered|Execution halted|Backtrace:)/.test(line))
  return said.slice(0, 6).join('\n').slice(0, 600) || 'Quarto stopped without saying why.'
}

const escaped = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The document's own text, each answer still in its box, for when Quarto cannot make a page at all. */
function plainPage(source, title) {
  const out = []
  let box = false
  for (const line of source.split(/\r?\n/)) {
    const open = !box && line.match(/^:::+\s*\{[^}]*#(ans-[A-Za-z0-9_-]+)[^}]*\}/)
    if (open) { out.push(`</pre><div id="${open[1]}" class="callout callout-answer"><pre>`); box = true }
    else if (box && /^:::+\s*$/.test(line)) { out.push('</pre></div><pre>'); box = false }
    else out.push(escaped(line))
  }
  if (box) out.push('</pre></div><pre>')
  return `<!doctype html>\n<html><head><meta charset="utf-8"><title>${escaped(title)}</title><style>pre{white-space:pre-wrap}</style></head><body><pre>${out.join('\n')}</pre></body></html>`
}

/** Say on the page itself, to the student and the grader alike, that it did not build. The server reads the meta tag. */
function markNotBuilt(html, why) {
  const note = `<div role="note" style="margin:1em;padding:1em;border:2px solid #b45309"><strong>This homework didn’t build on the student’s computer.</strong> It is shown as it was handed in.<pre style="white-space:pre-wrap">${escaped(why)}</pre></div>`
  const meta = '<meta name="tlda-classroom-build" content="failed">'
  const headed = /<head\b[^>]*>/i.test(html) ? html.replace(/<head\b[^>]*>/i, tag => tag + meta) : meta + html
  return /<body\b[^>]*>/i.test(headed) ? headed.replace(/<body\b[^>]*>/i, tag => tag + note) : note + headed
}

/** Build the homework as Preview does. Throws when it does not build. */
function build({ quarto, ...rest }) {
  if (!quarto) return Promise.reject(new Error(NO_QUARTO))
  return renderSubmission({ ...rest, quartoPath: quarto })
}

/**
 * The page for a homework that does not build: with R's errors shown where they
 * happen, or else with its code shown and not run, or else its plain text.
 */
async function buildAsItIs({ file, files, quarto, env, signal, stopped = false, why }) {
  const name = path.basename(file)
  const source = Buffer.from(files[name]).toString('utf8')
  let built = null
  // Code the student had to stop would never end this time either.
  const attempts = stopped ? [] : [{ args: ['-M', 'error:true'], signal }]
  attempts.push({ args: ['-M', 'engine:markdown'] })
  for (const attempt of quarto ? attempts : []) {
    try { built = await renderSubmission({ file, files, quartoPath: quarto, env, ...attempt }); break }
    catch { /* The next way asks less of the document. */ }
  }
  if (!built) {
    const pagePath = name.replace(/\.qmd$/i, '.html')
    built = { pagePath, files: { ...files, [pagePath]: Buffer.from(plainPage(source, name)) } }
  }
  const page = markNotBuilt(Buffer.from(built.files[built.pagePath]).toString('utf8'), why)
  return { pagePath: built.pagePath, files: { ...built.files, [built.pagePath]: new Uint8Array(Buffer.from(page)) } }
}

module.exports = { build, buildAsItIs, explainFailure, markNotBuilt, plainPage }
