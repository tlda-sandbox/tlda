import { validateLeanBuild } from '../../shared/lean-build.mjs'

// A timeout may mean a build is running. Never retry on a different machine.
export function createLeanBuildRequest({ bindingsFor, repository, send }) {
  return async function request(args, requester) {
    validateLeanBuild(args, { allowLookup: true })
    const { project, file, sourceRevision } = args
    function dispatch(operation, params) {
      const bindings = bindingsFor(project)
      if (bindings.length !== 1) throw new Error(`${project} has ${bindings.length} linked checkouts. Lean requires one unambiguous build location.`)
      const { daemonKey, bindingId } = bindings[0]
      return send(daemonKey, operation, { ...params, bindingId, requester })
    }
    if (args.job) return dispatch('lean-build-status', args)
    const git = await repository(project)
    const current = await git.head(project)
    if (!current) throw new Error(`${project} has no accepted revision`)
    if (sourceRevision !== undefined && current !== sourceRevision) throw new Error(`${project} is at ${current}, requested ${sourceRevision}`)
    const inputs = (await git.readManifest(current)).filter(entry =>
      entry.path.endsWith('.lean') || /(?:^|\/)(?:lakefile\.toml|lake-manifest\.json|lean-toolchain)$/.test(entry.path))
    if (!inputs.some(entry => entry.path === file)) throw new Error(`${file} is absent from ${project}@${current}`)
    if (sourceRevision === undefined) return { state: 'source', project, file, sourceRevision: current }
    return dispatch('lean-build', { ...args, inputs })
  }
}
