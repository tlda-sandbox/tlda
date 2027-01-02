// Both MCP surfaces ask for a companion in an accepted revision. A caller
// cannot supply a checkout, Lake command, dependency directory or SSH host.
export const leanBuildTool = {
  name: 'lean_build',
  description: 'Build a Lean companion with project, file and the full sourceRevision from ref. For a project of the Lean bot, file may be a package\'s lakefile.toml instead: that builds the whole package, saves no record, and says which files have a sorry, which were not built (skipped), and whether the sorry list is complete (sorries_complete). Omit sourceRevision to look up the accepted revision without starting a build. Read the result with project and the returned job. For a companion, the accepted state confirms the new record reached accepted source.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['project'],
    properties: {
      project: { type: 'string' }, file: { type: 'string' },
      sourceRevision: { type: 'string' }, job: { type: 'string' },
    },
  },
}

export const leanProjectName = name => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)

// A package's own configuration stands for the whole package.
export const isLeanPackageFile = file => /(?:^|\/)lakefile\.toml$/.test(file)

export function validateLeanBuild(args, { allowLookup = false, allowPackage = false } = {}) {
  if (!leanProjectName(args?.project)) throw new Error('lean_build requires an exact project name')
  const status = args.job !== undefined
  const keys = status ? ['project', 'job'] : ['project', 'file', 'sourceRevision']
  if (Object.keys(args).some(key => !keys.includes(key))) throw new Error(`lean_build accepts only ${keys.join(', ')}`)
  if (status) {
    if (typeof args.job !== 'string' || !/^(?:[a-f0-9-]{36}|[1-9]\d{0,15})$/.test(args.job)) throw new Error('Invalid Lean build job')
  } else {
    if (!(allowLookup && args.sourceRevision === undefined) &&
        (typeof args.sourceRevision !== 'string' || !/^[a-f0-9]{40}$/.test(args.sourceRevision))) throw new Error('Lean needs the full accepted sourceRevision')
    if (typeof args.file !== 'string' || !(args.file.endsWith('.lean') || (allowPackage && isLeanPackageFile(args.file))) || !args.file.split('/').every(leanProjectName)) {
      throw new Error('Lean needs a project-relative companion.lean path')
    }
  }
}
