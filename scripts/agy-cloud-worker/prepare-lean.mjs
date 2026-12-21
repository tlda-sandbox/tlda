#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tldaFetch } from '../../shared/http-client.mjs'
import { acceptedLeanInputs, leanBuildPackage } from '../../shared/lean-source-inputs.mjs'

const libraryEntry = fileURLToPath(new URL('../../daemon/lean-inputs.py', import.meta.url))

function libraryPins(specifications) {
  const pins = new Map()
  for (const specification of specifications) {
    const match = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)=(.+)@([a-f0-9]{40})$/.exec(specification)
    if (!match) throw new Error('--library needs NAME=GIT_DIR@COMMIT with a full commit')
    const [, name, dir, commit] = match
    if (pins.has(name)) throw new Error(`More than one checkout was supplied for ${name}`)
    pins.set(name, { dir, commit })
  }
  return Object.fromEntries(pins)
}

export async function prepareAcceptedLean({ project, file, sourceRevision, libraries = [] }, {
  api, cwd = process.cwd(), library = process.env.TLDA_LEAN_LIBRARY || '',
}) {
  const pins = libraryPins(libraries)
  const files = await acceptedLeanInputs({ project, file, sourceRevision }, api)
  const { dir } = leanBuildPackage(file, files)
  for (const name of ['lake-manifest.json', 'lean-toolchain']) {
    if (!files.has(posix.join(dir, name))) throw new Error(`${project}@${sourceRevision} is missing ${posix.join(dir, name)}`)
  }
  const toolchain = files.get(posix.join(dir, 'lean-toolchain')).toString('utf8').trim()
  if (!toolchain) throw new Error(`${project}@${sourceRevision} has an empty ${posix.join(dir, 'lean-toolchain')}`)
  if (files.has(posix.join(dir, 'lakefile.lean'))) throw new Error(`${project}@${sourceRevision} has competing Lake configurations in ${dir}`)

  const stage = mkdtempSync(join(realpathSync(cwd), '.tlda-lean-'))
  try {
    const projectDir = join(stage, project)
    for (const [path, bytes] of files) {
      if (dir !== '.' && !path.startsWith(dir + '/')) continue
      if (path.includes('\\') || path.includes('\0') || path.split('/').some(part => ['', '.', '..', '.git', '.lake'].includes(part))) {
        throw new Error(`Invalid accepted Lean source path ${path}`)
      }
      const target = join(projectDir, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes, { flag: 'wx' })
    }
    const lake = join(projectDir, dir)
    const payload = { stage, project: projectDir, lake, library, pins }
    const pathDependencyRevisions = JSON.parse(execFileSync('python3', [libraryEntry, '--stage-libraries'], {
      input: JSON.stringify(payload), encoding: 'utf8',
      env: { HOME: process.env.HOME, PATH: process.env.PATH },
    }))
    return {
      state: 'prepared', project, file, sourceRevision, workspace: stage, lakeDirectory: lake,
      toolchain, pathDependencyRevisions,
    }
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const server = process.env.TLDA_FLEET_SERVER
  const request = JSON.parse(readFileSync(0, 'utf8'))
  prepareAcceptedLean(request, {
    api: (method, path) => tldaFetch(path, { method, server, token: null, timeoutMs: 60000 }),
  }).then(result => console.log(JSON.stringify(result)), error => {
    console.error(`tlda AGY Lean preparation: ${error.message}`)
    process.exitCode = 1
  })
}
