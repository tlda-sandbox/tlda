export function resolveMintCwd({ cwd, project, checkoutBindingId, getProjectSourceDir }) {
  if (checkoutBindingId && cwd) throw new Error('A confirmed checkout cannot be overridden by a working directory.')
  if (cwd) return cwd
  if (!project) throw new Error('Mint requires cwd or project')

  const sourceDir = getProjectSourceDir?.(project, checkoutBindingId) ?? null
  if (!sourceDir) {
    throw new Error(`Project "${project}" has no local source directory on this daemon`)
  }
  return sourceDir
}
