import { posix } from 'node:path'
import { isLeanPackageFile, validateLeanBuild } from './lean-build.mjs'
import { lakePackage } from './tex-deps.mjs'

export const isLeanInput = path => path.endsWith('.lean') || /(?:^|\/)(?:lakefile\.toml|lake-manifest\.json|lean-toolchain)$/.test(path)

export async function acceptedLeanInputs({ project, file, sourceRevision }, api) {
  validateLeanBuild({ project, file, sourceRevision }, { allowPackage: true })
  const base = '/api/projects/' + project
  const check = revision => {
    if (revision !== sourceRevision) throw new Error(`${project} expected ${sourceRevision}, received ${revision}`)
  }
  const head = await api('GET', base + '/source-files')
  check(head.sourceRevision)
  const files = new Map()
  const paths = head.files.filter(isLeanInput)
  // Keep the encoded path list inside the HTTP request line limit.
  for (let i = 0; i < paths.length;) {
    const batch = []
    let length = 0
    while (i < paths.length) {
      const size = encodeURIComponent(JSON.stringify(paths[i])).length + 3
      if (batch.length && length + size > 7000) break
      batch.push(paths[i++])
      length += size
    }
    const result = await api('GET', base + '/source-batch?paths=' + encodeURIComponent(JSON.stringify(batch)))
    check(result.revision)
    for (const path of batch) {
      const value = result.files[path]
      if (typeof value !== 'string') throw new Error(`Missing ${path} at ${sourceRevision}`)
      files.set(path, Buffer.from(value, 'base64'))
    }
  }
  return files
}

// The check record names the file relative to its Lake package. A module
// can live deeper still, under a library's srcDir within that package.
export function leanBuildPackage(file, files) {
  if (!files.has(file) || !(file.endsWith('.lean') || isLeanPackageFile(file)) || posix.isAbsolute(file)) throw new Error('Missing Lean companion')
  const pkg = lakePackage(file, {
    exists: path => files.has(path),
    read: path => files.get(path).toString('utf8'),
  })
  if (!pkg || !pkg.config.endsWith('.toml')) throw new Error(`No Lake package for ${file}`)
  return pkg
}
