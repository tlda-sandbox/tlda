import { execFileSync } from 'node:child_process'
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectHtmlArtifactPaths } from '../cli/lib/html-artifact-files.mjs'
import { resolveContainedPath } from '../server/lib/path-containment.mjs'

// A render can leave an answer plot or its data beside a student plot.
// Treat the final page as the list of resources to deliver.
export function homeworkAsset(path) {
  // Old solution renders also left scripts and styles beside their plots.
  return /^homework\/[^/]+[.-]solutions?_files\//i.test(path)
    || /^homework\/[^/]+_files\/figure-[^/]+\//i.test(path)
    || /^(?:homework|data)\/.*\.(?:csv|tsv|rds|rdata)$/i.test(path)
}

export function referencedHomeworkAssets(root, pages) {
  const { paths, missing } = collectHtmlArtifactPaths(root, { mainFiles: pages, followHtmlLinks: false })
  // On placement the files we intend to copy are still missing.
  return new Set([...paths, ...missing].filter(homeworkAsset))
}

// The full inventory path places the page before copying its companion
// directory. Resolve URLs after the course has renamed .handout_files.
export function copyHomeworkCompanions(root, page, source, output) {
  const keep = referencedHomeworkAssets(root, [page])
  const support = page.replace(/\.html$/i, '_files')
  cpSync(source, output, {
    recursive: true,
    filter(file) {
      const name = join(support, relative(source, file))
      return !homeworkAsset(name) || keep.has(name) || statSync(file).isDirectory()
    },
  })
}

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
  if (process.argv[2] === '--homework') copyHomeworkCompanions(...process.argv.slice(3))
  else {
    const [destination, page, render, checkout] = process.argv.slice(2)
    const images = placeMissingImages(destination, page, render, checkout)
    if (images.length) execFileSync('git', ['-C', destination, '--literal-pathspecs', 'add', '--', ...images])
  }
}
