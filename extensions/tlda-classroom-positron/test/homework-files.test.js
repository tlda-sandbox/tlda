const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { homeworkFiles } = require('../src/homework-files')
const { build, buildAsItIs, explainFailure } = require('../src/build-homework')
const { findQuarto } = require('../src/find-tools')

function folder(t, name, files) {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'homework-'))
  t.after(() => fs.rmSync(top, { recursive: true, force: true }))
  for (const [file, text] of Object.entries(files)) {
    const full = path.join(top, name, file)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, text)
  }
  return path.join(top, name, 'beds.qmd')
}
const DOCUMENT = `---
title: "Beds"
format:
  html:
    theme: [default, "class.scss"]
filters:
  - beds.lua
---
{{< include shared/setup.qmd >}}
::: {#ans-beds .callout-answer}
![](my%20plot.png) and <embed src="scan.pdf" type="application/pdf">
:::
\`\`\`{r}
x <- read.csv("data/beds.csv") # not ".git/config" or ".git"
y <- lapply(1:3, \\(i) read.csv(paste0("weeks/week", i, ".csv")))
\`\`\`
`
const USED = { 'beds.qmd': DOCUMENT, 'class.scss': '', 'beds.lua': '', 'shared/setup.qmd': '```{r}\nsource("shared/helpers.R")\n```\n', 'shared/helpers.R': 'z <- readRDS("data/z.rds")',
  'my plot.png': 'p', 'scan.pdf': 's', 'data/beds.csv': 'b', 'data/z.rds': 'z', 'weeks/week1.csv': '1', 'weeks/week2.csv': '2', 'beds.qmd.support/baseline.txt': 'b' }
const PRIVATE = { 'tax-return.pdf': 'x', 'diary.txt': 'x', 'data/other.csv': 'x', '.Renviron': 'KEY=x', '.git/config': 'x', 'other-course/essay.docx': 'x', 'beds.html': 'old', 'beds_files/a.js': 'old', 'beds-submission.zip': 'old' }

test('everything the homework uses is sent, and nothing else in its folder', t => {
  const { files } = homeworkFiles(folder(t, 'Downloads', { ...USED, ...PRIVATE }))
  assert.deepEqual(Object.keys(files).sort(), Object.keys(USED).sort())
})

test('a photo left out of the answers is named in the homework’s own folder, and never in Downloads', t => {
  assert.deepEqual(homeworkFiles(folder(t, 'beds', { 'beds.qmd': 'x', 'photo.JPG': 'x' })).notSent, ['photo.JPG'])
  assert.deepEqual(homeworkFiles(folder(t, 'Downloads', { 'beds.qmd': 'x', 'photo.JPG': 'x' })).notSent, [])
})

test('Positron’s own Quarto is found when no other is installed', t => {
  const name = process.platform === 'win32' ? 'quarto.exe' : 'quarto'
  const appRoot = path.dirname(folder(t, 'app', { [`quarto/bin/${name}`]: '' }))
  assert.equal(findQuarto({ appRoot }), path.join(appRoot, 'quarto', 'bin', name))
  assert.equal(findQuarto({ appRoot, configured: '/chosen/quarto' }), '/chosen/quarto')
})

test('a failed build is explained by what to do about it', () => {
  assert.match(explainFailure(new Error('Unable to locate an installed version of R.\nInstall R from')), /R isn’t installed.*cloud\.r-project\.org/)
  assert.match(explainFailure(new Error("! there is no package called 'gt'\n")), /install\.packages\(c\("gt"\)\)/)
  assert.match(explainFailure(new Error('there is no package called ‘gt’')), /install\.packages\(c\("gt"\)\)/)
  assert.match(explainFailure(new Error('ENOSPC: no space left on device, mkdtemp')), /disk is full/)
  assert.equal(explainFailure(new Error("The local Quarto build failed.\n\x1b[31mError:\x1b[39m\n! object 'y' not found\nBacktrace:\n")), "Error:\n! object 'y' not found")
})

test('homework that cannot be built is still a page, with the answer in its box and the failure on it', async t => {
  const file = folder(t, 'beds', { 'beds.qmd': 'Beds & rows\n\n::: {#ans-beds .callout-answer}\nSeven <b>\n:::\n' })
  const { files } = homeworkFiles(file)
  await assert.rejects(build({ file, files, quarto: null }), error => /Quarto isn’t installed/.test(explainFailure(error)))
  const built = await buildAsItIs({ file, files, quarto: null, why: 'Quarto <isn’t> here' })
  const page = Buffer.from(built.files[built.pagePath]).toString()
  assert.match(page, /<div id="ans-beds"[^>]*><pre>\s*Seven &lt;b&gt;/)
  assert.match(page, /didn’t build[\s\S]*Quarto &lt;isn’t&gt; here/)
  assert.match(page, /<meta name="tlda-classroom-build" content="failed">/)
})
