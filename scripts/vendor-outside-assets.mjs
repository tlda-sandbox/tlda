#!/usr/bin/env node
/**
 * Make a built app work with no internet: put the fonts, icons and scripts it
 * loads from public CDNs inside the build, and point the build at them.
 *
 *   node scripts/vendor-outside-assets.mjs [dist]
 *
 * Run it once, online, after `vite build` and before precompressing.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const dist = resolve(process.argv[2] || 'dist')
const outside = join(dist, 'outside')
const files = readdirSync(dist, { recursive: true })
  .map(name => join(dist, name))
  .filter(path => /\.(?:html|js|mjs|css)$/.test(path) && !path.startsWith(outside) && statSync(path).isFile())
const texts = new Map(files.map(path => [path, readFileSync(path, 'utf8')]))
const all = [...texts.values()].join('\n')
const temporary = mkdtempSync(join(tmpdir(), 'outside-assets-'))

function unpack(spec) {
  const into = mkdtempSync(join(temporary, 'pack-'))
  const name = execFileSync('npm', ['pack', spec, '--silent', '--pack-destination', into], { encoding: 'utf8' }).trim().split('\n').at(-1)
  execFileSync('tar', ['xzf', join(into, name), '-C', into])
  return join(into, 'package')
}

try {
  // tldraw joins its version to the CDN's address when it runs, so the version
  // it asks for is the installed one; the app's own links spell theirs out.
  const installed = JSON.parse(readFileSync(new URL('../node_modules/@tldraw/utils/package.json', import.meta.url), 'utf8')).version
  const versions = new Set([installed, ...[...all.matchAll(/https:\/\/cdn\.tldraw\.com\/(\d+\.\d+\.\d+)/g)].map(match => match[1])])
  for (const version of versions) {
    cpSync(unpack(`@tldraw/assets@${version}`), join(outside, 'cdn.tldraw.com', version), { recursive: true })
  }
  // Whole links to a file. A library's link with a part filled in as it runs
  // is left alone, and so is what it loads.
  const links = new Set(all.match(/https:\/\/cdn\.jsdelivr\.net\/npm\/[\w@./-]+\.(?:js|css|woff2)(?=["'`)])/g))
  for (const link of links) {
    const target = join(outside, link.replace('https://', ''))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, execFileSync('curl', ['-fsSL', '--max-time', '60', link]))
  }
  let changed = 0
  for (const [path, text] of texts) {
    const next = [...links].reduce((whole, link) => whole.replaceAll(link, link.replace('https://', '/outside/')),
      text.replaceAll('https://cdn.tldraw.com', '/outside/cdn.tldraw.com'))
    if (next !== text) { writeFileSync(path, next); changed++ }
  }
  console.log(`${links.size} scripts; tldraw assets ${[...versions].join(', ')}; ${changed} files now load from /outside`)
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
