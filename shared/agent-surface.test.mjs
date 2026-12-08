import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { resolveAgentSurface, resolveSurfaceForPath, surfaceFromPath } from './agent-surface.mjs'

const root = mkdtempSync(path.join(tmpdir(), 'agent-surface-'))
after(() => rmSync(root, { recursive: true, force: true }))

test('the .guidance-manifest.json surface wins over the path', () => {
  const dir = path.join(root, '.tlda', 'configs', 'math', 'codex')
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, '.guidance-manifest.json'), JSON.stringify({ schema: 1, surface: 'class', harness: 'codex' }))
  assert.equal(resolveAgentSurface({ CODEX_HOME: dir }), 'class')
})

test('without a marker, the configs path names the surface', () => {
  assert.equal(resolveAgentSurface({ TLDA_AGENT_CONFIG_DIR: path.join(root, 'nope', '.tlda', 'configs', 'app', 'agy') }), 'app')
  assert.equal(resolveAgentSurface({ CLAUDE_CONFIG_DIR: '/home/x/.tlda/configs-team/staff-manager/claude' }), 'staff-manager')
  assert.equal(surfaceFromPath('/home/x/.tlda/configs/guidance/claude/'), 'guidance')
})

test('no config dir, or one outside the generated tree, gives no surface', () => {
  assert.equal(resolveAgentSurface({}), null)
  assert.equal(resolveAgentSurface({ CLAUDE_CONFIG_DIR: '/home/x/.claude' }), null)
})

test('resolveSurfaceForPath walks up to .tlda-daemon.yaml and maps agentConfigDir to surface', () => {
  const paperDir = path.join(root, 'projects', 'my-paper')
  const nestedDir = path.join(paperDir, 'sections', 'draft')
  mkdirSync(nestedDir, { recursive: true })
  const configDir = path.join(root, '.tlda', 'configs', 'math', 'claude')
  mkdirSync(configDir, { recursive: true })
  writeFileSync(path.join(configDir, '.guidance-manifest.json'), JSON.stringify({ schema: 1, surface: 'math', harness: 'claude' }))
  writeFileSync(path.join(paperDir, '.tlda-daemon.yaml'), `agentConfigDir: "${configDir}"\n`)

  assert.equal(resolveSurfaceForPath(path.join(nestedDir, 'intro.tex')), 'math')
  assert.equal(resolveSurfaceForPath(paperDir), 'math')
  assert.equal(resolveSurfaceForPath(path.join(root, 'outside', 'notes.md')), null)
})
