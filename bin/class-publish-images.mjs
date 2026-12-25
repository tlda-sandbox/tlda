import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectHtmlArtifactPaths } from '../cli/lib/html-artifact-files.mjs'
import { resolveContainedPath } from '../server/lib/path-containment.mjs'

// The course publisher places the page and its _files first. Images outside
// that directory still resolve relative to the published page. For a reading
// view, the entire book-relative tree starts one level lower, in readers/.
export function placeMissingImages(destination, page, render, checkout) {
  const placed = resolveContainedPath(destination, page)
  if (!existsSync(placed)) throw new Error(`No published page at ${placed} to collect images from`)
  const { missing } = collectHtmlArtifactPaths(destination, { mainFiles: [page], renderDependenciesOnly: true })
  const images = missing.filter(file => /\.(?:apng|avif|bmp|gif|jpe?g|png|svg|webp)$/i.test(file))
  for (const file of images) {
    const emitted = resolveContainedPath(checkout, resolve(render, file))
    const source = existsSync(emitted) ? emitted : resolveContainedPath(checkout, file)
    if (!existsSync(source)) throw new Error(`${page} needs ${file}, absent from both ${render} and ${checkout}`)
    const target = resolveContainedPath(destination, file)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(source, target, constants.COPYFILE_EXCL)
  }
  return images
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [destination, page, render, checkout] = process.argv.slice(2)
  const images = placeMissingImages(destination, page, render, checkout)
  if (images.length) execFileSync('git', ['-C', destination, '--literal-pathspecs', 'add', '--', ...images])
}
