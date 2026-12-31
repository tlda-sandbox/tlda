import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readDeckHeader } from '../../shared/qmd-deck-roots.mjs'
import { syncHwNotebookExtension } from '../../scripts/sync-hw-notebook-extension.mjs'

// Quarto copies the generated runtime into the page's own dependency tree.
// Supply it to the disposable render tree so the artifact can travel to Pages.
export function prepareQuartoNotebookFormat(projectDir, root) {
  const format = readDeckHeader(projectDir, root).explicitFormats
    .map(value => /^(?:([\w.-]+)\/)?hw-notebook-html$/.exec(value))
    .find(Boolean)
  if (!format) return null

  const projectPath = realpathSync(projectDir)
  const owner = format[1]
  let directory = dirname(resolve(projectPath, root))
  for (;;) {
    const scope = join(directory, '_extensions')
    const direct = join(scope, 'hw-notebook')
    const candidates = owner ? [join(scope, owner, 'hw-notebook'), direct] : [direct]
    if (!owner && existsSync(scope)) {
      for (const entry of readdirSync(scope, { withFileTypes: true })) {
        if (entry.isDirectory()) candidates.push(join(scope, entry.name, 'hw-notebook'))
      }
    }
    const extension = candidates.find(path => existsSync(join(path, 'hw-notebook.lua')))
    if (extension) {
      const assets = join(realpathSync(extension), 'assets')
      const actual = existsSync(assets) ? realpathSync(assets) : assets
      const inside = relative(projectPath, actual)
      if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
        throw new Error(`[quarto] ${root}: notebook runtime directory is outside the render tree`)
      }
      if (!existsSync(join(assets, 'classroom-notebook.js'))) {
        syncHwNotebookExtension({ targetDir: assets, replace: false })
      }
      return format[0]
    }
    if (directory === projectPath) return format[0]
    const parent = dirname(directory)
    if (parent === directory) return format[0]
    directory = parent
  }
}

export function assertQuartoNotebookScript(outputPath, root) {
  const html = readFileSync(outputPath, 'utf8')
  const scripts = html.matchAll(/<script\b[^>]*\ssrc\s*=\s*(["'])([^"']+)\1[^>]*>/gi)
  for (const [tag, , src] of scripts) {
    if (/\sdata-hw-notebook(?:[\s=>]|$)/i.test(tag) || /(?:^|\/)classroom-notebook\.js(?:[?#]|$)/.test(src)) return
  }
  throw new Error(`[quarto] ${root}: declared hw-notebook-html, but ${outputPath} contains no homework notebook runtime script`)
}
