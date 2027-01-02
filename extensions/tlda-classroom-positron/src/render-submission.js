'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile, spawn } = require('node:child_process')

/** Run a command to its end, or, when `signal` stops it, end it and the programs it started. */
function run(command, args, { signal, ...options }) {
  return new Promise((resolve, reject) => {
    const unix = process.platform !== 'win32'
    const child = execFile(command, args, { ...options, detached: unix }, (error, stdout, stderr) => {
      signal?.removeEventListener('abort', stop)
      if (error) reject(Object.assign(error, { stdout, stderr }))
      else resolve()
    })
    const stop = () => {
      if (!child.pid) return
      if (unix) { try { process.kill(-child.pid, 'SIGKILL') } catch { /* already over */ } }
      else spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    }
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
  })
}

/** Every file under `root`, which is the private folder a homework was built in. */
function collectFolder(root) {
  const files = {}
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name
      if (name === '.DS_Store' || name === '__MACOSX' || name === 'Thumbs.db' || name === '.quarto') continue
      const full = path.join(dir, name)
      const rel = prefix ? `${prefix}/${name}` : name
      if (entry.isDirectory()) walk(full, rel)
      else files[rel] = new Uint8Array(fs.readFileSync(full))
    }
  }
  walk(root, '')
  return files
}

// Render a private working copy: the student's source folder is not rewritten
// and an HTML file from an earlier preview can never stand in for this build.
async function renderSubmission({ file, files, quartoPath = 'quarto', args = [], env = {}, signal }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tlda-submission-'))
  const qmd = path.basename(file)
  const pagePath = qmd.replace(/\.qmd$/i, '.html')
  try {
    for (const [name, bytes] of Object.entries(files)) {
      const target = path.join(directory, name)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, bytes)
    }
    fs.rmSync(path.join(directory, pagePath), { force: true })
    try {
      await run(quartoPath, ['render', qmd, '--to', 'html', '--output', pagePath, '--output-dir', '.', ...args], {
        cwd: directory,
        env: { ...process.env, ...env },
        signal,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      })
    } catch (error) {
      const detail = [error.stderr, error.stdout].filter(Boolean).join('\n').trim() || error.message
      throw new Error(`The local Quarto build failed. Nothing was handed in.\n${detail}`)
    }
    if (!fs.existsSync(path.join(directory, pagePath))) {
      throw new Error(`Quarto exited without producing ${pagePath}. Nothing was handed in; an earlier preview was not used.`)
    }
    return { pagePath, files: collectFolder(directory) }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

module.exports = { renderSubmission, collectFolder }
