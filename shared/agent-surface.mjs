import fs from 'node:fs'
import path from 'node:path'

// The guidance surface (class, math, app, guidance, ops, …) an agent's harness
// config was generated for. Generated harness directories live at
// ~/.tlda/configs[-team]/<surface>/<harness>/ and carry a .guidance-manifest.json
// naming the surface; the path pattern is the fallback when the marker is absent.
// Returns null when no surface can be established.
export const SURFACE_PATH_PATTERN = /\.tlda\/configs[^/]*\/([^/]+)\//

export function surfaceFromPath(value) {
  const m = String(value || '').replace(/\\/g, '/').match(SURFACE_PATH_PATTERN)
  return m ? m[1] : null
}

export function resolveAgentSurface(env = process.env, { readFile = file => fs.readFileSync(file, 'utf8') } = {}) {
  const dirs = [env.TLDA_AGENT_CONFIG_DIR, env.CLAUDE_CONFIG_DIR, env.CODEX_HOME].filter(Boolean)
  for (const dir of dirs) {
    try {
      const surface = JSON.parse(readFile(path.join(dir, '.guidance-manifest.json')))?.surface
      if (typeof surface === 'string' && surface) return surface
    } catch { /* no readable marker here — try the next directory, then the path */ }
  }
  for (const dir of dirs) {
    const surface = surfaceFromPath(dir.endsWith('/') ? dir : dir + '/')
    if (surface) return surface
  }
  return null
}

/**
 * Resolve the guidance surface owning a target file or directory by walking up
 * parent directories for a project-local `.tlda-daemon.yaml` declaring
 * `agentConfigDir`. Returns null when no project override declares one.
 */
export function resolveSurfaceForPath(
  targetPath,
  { readFile = file => fs.readFileSync(file, 'utf8'), maxDepth = 12 } = {},
) {
  const raw = String(targetPath || '').trim()
  if (!raw || !path.isAbsolute(raw)) return null
  let dir = path.resolve(raw)
  try {
    if (fs.statSync(dir, { throwIfNoEntry: false })?.isFile()) dir = path.dirname(dir)
  } catch { /* if file does not exist yet, start from its parent directory */
    dir = path.dirname(dir)
  }
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) dir = path.dirname(dir)
  for (let depth = 0; depth < maxDepth; depth++) {
    const yamlPath = path.join(dir, '.tlda-daemon.yaml')
    let text = null
    try { text = readFile(yamlPath) } catch { /* not present at this level */ }
    if (typeof text === 'string') {
      const match = text.match(/^\s*agentConfigDir\s*:\s*["']?([^"'\r\n#]+?)["']?\s*(?:#.*)?$/m)
      if (match?.[1]) {
        const configDir = match[1].trim()
        const fromManifest = resolveAgentSurface({ TLDA_AGENT_CONFIG_DIR: configDir }, { readFile })
        if (fromManifest) return fromManifest
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}
