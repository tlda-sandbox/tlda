// The parts every note file has: how the page looks, the fonts its math needs,
// and the renderer, packed, for when the words have been changed.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
/** Plain data, so that it can also be made once and sent along: `{ style, opener, maker, css, fonts }`. */
export async function buildNoteFileParts() {
  const bundle = async (entry, format) => (await build({ entryPoints: [join(here, entry)], bundle: true, write: false, minify: true, format, platform: 'browser', target: 'safari16', legalComments: 'none', charset: 'ascii' })).outputFiles[0].text
  const katex = createRequire(import.meta.url).resolve('katex/dist/katex.min.css')
  const fonts = {}
  const css = readFileSync(katex, 'utf8').replace(/@font-face\{[^}]*\}/g, face => {
    const [, name] = /fonts\/([\w-]+)\.woff2/.exec(face)
    fonts[name] = face.replace(/src:[^;}]*/, `src:url(data:font/woff2;base64,${readFileSync(join(dirname(katex), `fonts/${name}.woff2`)).toString('base64')}) format("woff2")`)
    return ''
  })
  const maker = deflateRawSync(await bundle('browser.mjs', 'iife'), { level: 9 }).toString('base64')
  // `</script` in the program would end it.
  const opener = (await bundle('opener.mjs', 'iife')).trim().replace(/<\/(?=script)/gi, '<\\/')
  return { style: readFileSync(join(here, 'note.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s*\n\s*/g, ' ').trim(), opener, maker, css, fonts }
}
