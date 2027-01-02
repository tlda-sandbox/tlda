'use strict'
const fs = require('node:fs')
const path = require('node:path')

// What a homework is made of: its document, and every file beside it that the
// document, or a file it uses, names. A student may keep the document in
// Downloads or on the Desktop, so whatever else is in its folder stays there.
const READABLE = /\.(qmd|rmd|md|ya?ml|r|py|jl|lua|s?css|html?|js|tex)$/i
const YAML = /\.ya?ml$/i
const PROJECT_FILES = ['_quarto.yml', '_quarto.yaml', '_metadata.yml', '_metadata.yaml', '_brand.yml', '_extensions']

function decoded(target) {
  try { return decodeURIComponent(target) } catch { return target }
}

/** Everything in `text` that could name a file. Only names that exist count, so a stray quotation costs nothing. */
function namesIn(text, yaml) {
  const names = []
  const header = yaml ? text : text.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---/)?.[1] || ''
  for (const line of header.split(/\r?\n/)) {
    names.push(line.replace(/^\s*(?:-\s+)?(?:[\w-]+\s*:\s*)?/, '').replace(/^(["'])(.*)\1\s*$/, '$2').trim())
    names.push(...line.split(/[\s,[\]{}"']+/))
  }
  for (const match of text.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)) names.push(match[1] || match[2])
  for (const match of text.matchAll(/\]\(\s*<?([^)>\n]+?)>?(?:\s+["'][^)]*)?\)/g)) names.push(match[1], decoded(match[1]))
  for (const match of text.matchAll(/\{\{<\s*(?:include|embed)\s+([^\s>]+)/g)) names.push(match[1])
  return names.filter(Boolean)
}

function homeworkFiles(file) {
  const root = path.dirname(file)
  const stem = path.basename(file).replace(/\.qmd$/i, '')
  const files = {}
  const pending = []
  const add = full => {
    const relative = path.relative(root, full)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return
    const name = relative.split(path.sep).join('/')
    // Sync keeps the homework's whole history here; it is never part of a hand-in.
    if (name.split('/').includes('.git')) return
    // Quarto makes these again, and the server is sent the new ones.
    if (Object.hasOwn(files, name) || name === `${stem}.html` || name.startsWith(`${stem}_files/`) || /-submission\.zip$/i.test(name)) return
    files[name] = new Uint8Array(fs.readFileSync(full))
    if (READABLE.test(name)) pending.push(full)
  }
  const addFolder = folder => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === '__MACOSX' || entry.name === 'Thumbs.db') continue
      const full = path.join(folder, entry.name)
      if (entry.isDirectory()) addFolder(full)
      else if (entry.isFile()) add(full)
    }
  }
  const kind = full => {
    try { const stat = fs.statSync(full); return stat.isFile() ? 'file' : stat.isDirectory() ? 'folder' : null } catch { return null }
  }
  const inside = full => full !== root && full.startsWith(root + path.sep)
  const follow = (name, from, mayNameFolder) => {
    for (const base of new Set([path.dirname(from), root])) {
      const full = path.resolve(base, name.replace(/^\/+/, ''))
      if (!inside(full)) continue
      const found = kind(full)
      if (found === 'file') return add(full)
      if (!mayNameFolder) continue
      if (found === 'folder') return addFolder(full)
      // A name put together in code, such as paste0("data/week", 1, ".csv").
      const parent = path.dirname(full)
      if (/[/\\]/.test(name) && inside(parent) && kind(parent) === 'folder') return addFolder(parent)
    }
  }

  add(file)
  for (const name of [...PROJECT_FILES, `${path.basename(file)}.support`]) {
    const full = path.join(root, name)
    const found = kind(full)
    if (found === 'file') add(full)
    else if (found === 'folder') addFolder(full)
  }
  while (pending.length) {
    const from = pending.shift()
    const text = fs.readFileSync(from, 'utf8')
    const yaml = YAML.test(from)
    for (const name of namesIn(text, yaml)) follow(name, from, !yaml && /\.(qmd|rmd|r|py|jl)$/i.test(from))
  }

  // In a homework's own folder, a photo or PDF nothing shows was probably meant
  // to be handed in. Elsewhere, what is beside the document is nobody's business.
  const own = path.basename(root) === stem || kind(`${file}.support`) === 'folder'
  const notSent = own ? fs.readdirSync(root).filter(name => /\.(pdf|png|jpe?g|gif|webp|heic|heif|tiff?|bmp)$/i.test(name)
    && !name.startsWith('.') && !Object.hasOwn(files, name)) : []
  return { files, notSent }
}

module.exports = { homeworkFiles }
