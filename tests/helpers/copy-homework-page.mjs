// Copies one homework from a class site, with everything its page loads and the
// ZIP students download, into a folder a private class server can publish from.
//
//   node tests/helpers/copy-homework-page.mjs <site> <homework name> <folder>
//   node tests/helpers/copy-homework-page.mjs https://skipstats.now/pic-test homework-conditioning /tmp/homework
import fs from 'node:fs'
import path from 'node:path'

const [site, name, folder] = process.argv.slice(2)
const page = `static/book/homework/${name}.html`, got = new Map()
const copy = (at, needed = false) => {
  if (!got.has(at)) got.set(at, (async () => {
    const response = await fetch(`${site.replace(/\/$/, '')}/${at}`)
    if (!response.ok) { if (needed) throw new Error(`${at} answered ${response.status}`); console.log(`not there: ${at}`); return null }
    const bytes = Buffer.from(await response.arrayBuffer()), file = path.join(folder, at)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, bytes)
    return bytes.toString('utf8')
  })())
  return got.get(at)
}
const beside = (at, reference) => path.posix.normalize(path.posix.join(path.posix.dirname(at), decodeURIComponent(reference.split(/[?#]/)[0])))
const local = reference => reference && !/^(?:[a-z][a-z0-9+.-]*:|\/|#)/i.test(reference)

const html = await copy(page, true)
await Promise.all([copy(`static/book/homework/handouts/${name}-handout.zip`, true), copy('manifest.json', true),
  ...[...html.matchAll(/<(?:script|img|link)\b[^>]*?\s(?:src|href)="([^"]+)"/g)].map(match => match[1]).filter(reference => local(reference) && !/\.html(?:[?#]|$)/.test(reference)).map(async reference => {
    const at = beside(page, reference), text = await copy(at)
    if (text && at.endsWith('.css')) await Promise.all([...text.matchAll(/url\(["']?([^)"']+)/g)].map(match => match[1]).filter(local).map(inside => copy(beside(at, inside))))
  })])
// R's packages, beside the script that runs it.
const [, packages, details] = /"sharedImage":\{"dataFile":"([^"]+)","metadataFile":"([^"]+)"/.exec(html) || []
const runtime = /src="([^"]+\/live-runtime\.js)"/.exec(html)?.[1]
if (packages && runtime) await Promise.all([packages, details].map(file => copy(beside(beside(page, runtime), file), true)))
console.log(`${got.size} files of ${name} in ${folder}`)
