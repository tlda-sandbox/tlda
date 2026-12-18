import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveAgentSurface } from '../../shared/agent-surface.mjs'

// ---- MCP-boundary education gate ----
//
// Only report and delegate consult qualifications. Chat text is never sent
// to the education endpoint and a chat cannot hold a dismissal.
export const GATED_MCP_TOOLS = {
  report: { tool: 'tlda/report' },
  delegate: { tool: 'tlda/delegate' },
}

export const GATED_MCP_TOOL_NORMS = new Set(
  Object.values(GATED_MCP_TOOLS).map(spec => spec.tool),
)

// Normalize direct and namespaced MCP tool calls for the native hook.
export function normalizeMcpToolName(toolName) {
  const raw = String(toolName || '').trim()
  if (!raw) return ''
  if (raw.startsWith('mcp__')) {
    const rest = raw.slice('mcp__'.length)
    const idx = rest.indexOf('__')
    if (idx > 0) return `${rest.slice(0, idx)}/${rest.slice(idx + 2)}`
  }
  if (raw.startsWith('mcp_tlda_')) {
    return `tlda/${raw.slice('mcp_tlda_'.length)}`
  }
  return raw
}

export function mcpEducationToolName(toolName, toolInput = {}) {
  const base = String(toolName || '').split('/').pop()
  const args = toolInput?.toolCall?.args && typeof toolInput.toolCall.args === 'object'
    ? { ...toolInput.toolCall.args, ...toolInput }
    : (toolInput || {})
  if (base === 'call_mcp_tool' && String(args.ServerName || '') === 'tlda') {
    return `tlda/${String(args.ToolName || '').trim()}`
  }
  return normalizeMcpToolName(toolName)
}

// First line of a block on a tool whose call would otherwise have sent
// something, so the block cannot be mistaken for a warning on a sent call.
export const NOT_SENT_LINES = {
  delegate: '⛔ DELEGATION NOT SENT — your delegate() call did NOT delegate anything. Clear the required skill(s) below and call delegate() again immediately.',
}

export function createEducationGate({
  server,
  authHeaders = {},
  harnessFromEnv,
  sharedSkillsDir,
  env = process.env,
  fetchImpl = (...a) => globalThis.fetch(...a),
  stderr = process.stderr,
  homedir = os.homedir,
}) {
  async function checkOwedSkills(toolNorm) {
    const agentId = env.FLEET_ID
    if (!agentId || !server) return []
    try {
      const qs = new URLSearchParams({ tool: toolNorm })
      const surface = resolveAgentSurface(env)
      if (surface) qs.set('surface', surface)
      const res = await fetchImpl(`${server}/api/education/check/${encodeURIComponent(agentId)}?${qs}`, { headers: authHeaders, signal: AbortSignal.timeout(3000) })
      if (!res.ok) { stderr.write(`[education-gate] check returned ${res.status} for ${toolNorm} — failing open\n`); return [] }
      const j = await res.json()
      if (Array.isArray(j?.skills) && j.skills.length) return j.skills
      if (j?.skill) return [j.skill]
      return []
    } catch (e) {
      stderr.write(`[education-gate] check unreachable for ${toolNorm} (${e.message}) — failing open\n`)
      return []
    }
  }

  function skillCandidates(harness, skill) {
    const nativeDir = harness.skillsDir.startsWith('~/')
      ? path.join(homedir(), harness.skillsDir.slice(2))
      : path.resolve(harness.skillsDir)
    return [
      env.TLDA_AGENT_CONFIG_DIR && path.join(env.TLDA_AGENT_CONFIG_DIR, 'skills', skill, 'SKILL.md'),
      path.join(nativeDir, skill, 'SKILL.md'),
      sharedSkillsDir && path.join(sharedSkillsDir, skill, 'SKILL.md'),
    ].filter(Boolean)
  }

  function readableFile(file) {
    try { return fs.statSync(file).isFile() && (fs.accessSync(file, fs.constants.R_OK), true) } catch { return false }
  }

  async function gate(name) {
    const harness = harnessFromEnv(env)
    if (!harness.educationGate) return null          // claude has its own hook; never double-gate
    const spec = GATED_MCP_TOOLS[name]
    if (!spec) return null
    let owed = await checkOwedSkills(spec.tool)
    const isGoose = harness.kind === 'goose'
    const files = new Map()
    if (!isGoose) {
      owed = owed.filter(skill => {
        const candidates = skillCandidates(harness, skill)
        const found = candidates.find(readableFile)
        if (found) { files.set(skill, found); return true }
        stderr.write(`[education-gate] ${name}: required skill ${skill} has no readable SKILL.md at ${candidates.join(', ')} — failing open for it\n`)
        return false
      })
    }
    if (!owed.length) return null
    const list = owed.map(s => `\`${s}\``).join(', ')
    const dismissArg = owed.map(s => `"${s}"`).join(', ')
    const satisfyLines = isGoose
      ? [
          `• Load each named skill with Goose Summon.`,
          `  Example: ask Summon to load ${owed.map(s => `"${s}"`).join(', ')}.`,
        ]
      : [
          '• Read each entire skill file using your native file-reading tools:',
          ...owed.map(skill => `  ${skill}: \`${files.get(skill)}\``),
        ]
    const dismissLines = [
      `• Or, if it genuinely does not apply to what you are doing, decline it —`,
      `  Use the tlda \`dismiss\` tool with \`skills: [${dismissArg}]\` and a nonempty \`reason\` explaining why.`,
      `  The dismissal and reason are recorded and shown to Skip.`,
    ]
    const text = [
      ...(NOT_SENT_LINES[name] ? [NOT_SENT_LINES[name], ``] : []),
      `⚠️ Before \`${name}\`, you must clear ${owed.length} required skill(s): ${list}.`,
      ``,
      `Do ONE of these for each, then call \`${name}\` again:`,
      ...satisfyLines,
      ...dismissLines,
      ``,
      `The block lifts once every required skill is loaded/read or dismissed.`,
    ].join('\n')
    return { content: [{ type: 'text', text }], isError: true }
  }

  return { gate, checkOwedSkills }
}
