'use strict'
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

// Work a student has submitted that is not in yet: exactly what they had when
// they pressed Submit, kept by the editor until the class server has it. One
// for each homework, so pressing Submit again replaces it with the newer work.
const digest = value => createHash('sha256').update(value).digest('hex')

function waitingHandIns(folder) {
  const place = ({ server, assignmentId }) => path.join(folder, digest(JSON.stringify([server, assignmentId])))
  return {
    keep(work) {
      const { archiveBytes, source, ...about } = work
      const at = place(about)
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
      fs.writeFileSync(`${at}.zip`, archiveBytes, { mode: 0o600 })
      // Written last and whole: without it the ZIP is not a hand-in.
      fs.writeFileSync(`${at}.tmp`, JSON.stringify({ ...about, sourceSha256: digest(source) }), { mode: 0o600 })
      fs.renameSync(`${at}.tmp`, `${at}.json`)
    },
    forget(work) {
      for (const kind of ['json', 'zip']) fs.rmSync(`${place(work)}.${kind}`, { force: true })
    },
    all() {
      let names
      try { names = fs.readdirSync(folder).filter(name => name.endsWith('.json')) } catch { return [] }
      return names.flatMap(name => {
        try {
          const about = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'))
          let changed = false
          try { changed = digest(fs.readFileSync(about.file, 'utf8')) !== about.sourceSha256 } catch { /* moved or renamed */ }
          return [{ ...about, changed, archiveBytes: fs.readFileSync(path.join(folder, name.replace(/json$/, 'zip'))) }]
        } catch { return [] }
      })
    },
  }
}

module.exports = { waitingHandIns }
