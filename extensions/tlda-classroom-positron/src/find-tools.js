'use strict'
const fs = require('node:fs')
const path = require('node:path')

// An editor opened from the Dock or the Start menu does not always see what a
// terminal sees, so Quarto and R are also looked for where they are installed.
const windows = process.platform === 'win32'
const executable = name => windows ? `${name}.exe` : name
const isFile = file => { try { return fs.statSync(file).isFile() } catch { return false } }
const onPath = name => (process.env.PATH || '').split(path.delimiter).filter(Boolean).map(folder => path.join(folder, executable(name))).find(isFile)

/** The Quarto to build with: the one chosen in settings, the one Positron brings, or an installed one. Null when there is none. */
function findQuarto({ configured, appRoot }) {
  if (configured) return configured
  const bundled = appRoot && path.join(appRoot, 'quarto', 'bin', executable('quarto'))
  if (bundled && isFile(bundled)) return bundled
  const installed = windows
    ? [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Quarto', 'bin', 'quarto.exe'),
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Quarto', 'bin', 'quarto.exe')]
    : ['/usr/local/bin/quarto', '/opt/homebrew/bin/quarto', '/Applications/quarto/bin/quarto', '/opt/quarto/bin/quarto']
  return onPath('quarto') || installed.filter(Boolean).find(isFile) || null
}

/** What Quarto needs set to find R, or nothing when it will find R itself. */
function rEnvironment() {
  if (process.env.QUARTO_R || onPath('Rscript')) return {}
  let folders = ['/usr/local/bin', '/opt/homebrew/bin', '/Library/Frameworks/R.framework/Resources/bin']
  if (windows) {
    const versions = [process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'R'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'R')]
    folders = versions.filter(Boolean).flatMap(root => {
      try { return fs.readdirSync(root).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(name => path.join(root, name, 'bin')) } catch { return [] }
    })
  }
  const found = folders.find(folder => isFile(path.join(folder, executable('Rscript'))))
  return found ? { QUARTO_R: found } : {}
}

module.exports = { findQuarto, rEnvironment }
