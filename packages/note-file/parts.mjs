// The parts every note file has: how the page looks, and the styles and fonts
// its math needs.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** Plain data, so that it can also be made once and sent along: `{ style, css, fonts }`. */
export async function buildNoteFileParts() {
  const katex = createRequire(import.meta.url).resolve('katex/dist/katex.min.css')
  const fonts = {}
  const css = readFileSync(katex, 'utf8').replace(/@font-face\{[^}]*\}/g, face => {
    const [, name] = /fonts\/([\w-]+)\.woff2/.exec(face)
    fonts[name] = face.replace(/src:[^;}]*/, `src:url(data:font/woff2;base64,${readFileSync(join(dirname(katex), `fonts/${name}.woff2`)).toString('base64')}) format("woff2")`)
    return ''
  })
  return { style: readFileSync(join(here, 'note.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s*\n\s*/g, ' ').trim(), css, fonts }
}
