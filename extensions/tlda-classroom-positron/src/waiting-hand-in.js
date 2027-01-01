'use strict'
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

// Work a student has submitted that is not in yet: exactly what they had when
// they pressed Submit, kept by the editor until the class server has it. One
// for each homework, the newest. Each version is known by its contents, and is
// forgotten only by those: an older one that has just arrived says nothing
// about a newer one.
// A file that doesn't say which homework it is has only itself to go by.
const whichHomework = ({ server, assignmentId, file }) => JSON.stringify([server, assignmentId, ...(assignmentId === 'unnamed' ? [file] : [])])
const digest = value => createHash('sha256').update(value).digest('hex')

function waitingHandIns(folder) {
  const place = work => path.join(folder, digest(whichHomework(work)))
  const zip = (at, sha256) => `${at}.${sha256}.zip`
  const remove = file => fs.rmSync(file, { force: true })
  /** What is kept at one place, or null. */
  const read = at => {
    try {
      const about = JSON.parse(fs.readFileSync(`${at}.json`, 'utf8'))
      let changed = false
      try { changed = digest(fs.readFileSync(about.file, 'utf8')) !== about.sourceSha256 } catch { /* moved or renamed */ }
      return { ...about, changed, archiveBytes: fs.readFileSync(zip(at, about.sha256)) }
    } catch { return null }
  }
  return {
    keep(work) {
      const { archiveBytes, source, ...about } = work
      const at = place(about), sha256 = digest(archiveBytes)
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
      fs.writeFileSync(zip(at, sha256), archiveBytes, { mode: 0o600 })
      // Written last and whole: without it the ZIP is not a hand-in.
      fs.writeFileSync(`${at}.tmp`, JSON.stringify({ ...about, sha256, sourceSha256: digest(source) }), { mode: 0o600 })
      fs.renameSync(`${at}.tmp`, `${at}.json`)
      for (const name of fs.readdirSync(folder)) {
        const full = path.join(folder, name)
        if (full.startsWith(`${at}.`) && name.endsWith('.zip') && full !== zip(at, sha256)) remove(full)
      }
    },
    /** The newest version of this homework that is not in yet, or null. */
    newest: work => read(place(work)),
    /** This very version is in, or is not wanted. A newer one stays. */
    forget(work) {
      const at = place(work), sha256 = digest(work.archiveBytes), kept = read(at)
      if (kept && kept.sha256 !== sha256) return
      remove(`${at}.json`)
      remove(zip(at, sha256))
    },
    all() {
      let names
      try { names = fs.readdirSync(folder).filter(name => name.endsWith('.json')) } catch { return [] }
      return names.map(name => read(path.join(folder, name.slice(0, -5)))).filter(Boolean)
    },
  }
}

module.exports = { waitingHandIns, whichHomework }
