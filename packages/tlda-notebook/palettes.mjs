#!/usr/bin/env node
// tlda's themes for a page that doesn't load tlda: the few colors a notebook
// uses, read from src/themes.css into the extension's stylesheet.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SHEET = join(here, '../../extensions/tlda-notebook/_extensions/tlda-notebook/tlda-notebook.css')
const USED = ['--tlda-canvas-background', '--text-bright', '--text-muted', '--accent', '--red', '--yellow']
const THEMES = [
  ['', 'light', 'body'], ['', 'dark', ':where(html[data-theme="dark"]) body'],
  ...['fog', 'warm', 'power'].flatMap(family => ['light', 'dark'].map(scheme => [family, scheme, `body.${family}-${scheme}-mode`])),
]

export function palettes(themes = readFileSync(join(here, '../../src/themes.css'), 'utf8')) {
  return THEMES.map(([family, scheme, selector]) => {
    const at = themes.indexOf(`\n${selector} {`), rule = at < 0 ? '' : themes.slice(at, themes.indexOf('\n}', at))
    const colors = USED.map(name => {
      const value = new RegExp(`\\n\\s*${name}:\\s*([^;]+);`).exec(rule)?.[1]
      if (!value) throw new Error(`src/themes.css has no ${name} under ${selector}.`)
      return `${name}: ${value};`
    })
    const where = `${family ? `[data-tlda-family="${family}"]` : ''}${scheme === 'dark' ? '[data-tlda-scheme="dark"]' : ''}`
    return `:root${where} { ${colors.join(' ')} }`
  }).join('\n')
}

const START = '/* palettes: made from src/themes.css by packages/tlda-notebook/palettes.mjs */\n', END = '/* end of palettes */'
/** The stylesheet with them in it. */
export function withPalettes(sheet = readFileSync(SHEET, 'utf8')) {
  const start = sheet.indexOf(START) + START.length, end = sheet.indexOf(END)
  return `${sheet.slice(0, start)}${palettes()}\n${sheet.slice(end)}`
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) writeFileSync(SHEET, withPalettes())
