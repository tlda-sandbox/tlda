import { execFile } from 'child_process'
import { promisify } from 'util'
import { shouldPromptSweepAgent } from '../agent-runtime/status-classifier.mjs'
import { classifyPaneBlockReason } from '../shared/silent-agent-diagnosis.mjs'
import { exactTmuxWindowTarget } from '../shared/tmux-target.mjs'
import { captureTmuxPanes } from './tmux-pane-batch.mjs'

const execFileP = promisify(execFile)

const MEMORY_PATH_RE = /\.claude\/projects\/[^/]+\/memory\//
const RADIO_PROMPT_RE = /[❯>]\s*1\.\s*Yes/
const YN_PROMPT_RE = /Allow this (?:command|action)\?\s*\(y\/n\)/i
const CODEX_MCP_PROMPT_RE = /Allow the tlda MCP server to run tool ["']?([^"'?\n]+?)["']?\?/
const CODEX_UPDATE_CONTINUE_RE = /Update available!?[\s\S]{0,400}?Press enter to continue/i
const CHOICE_OR_PERMISSION_RE = /\b(?:allow|permission|choose|choice|pick|select|yes|no|y\/n)\b/i

export function stripAnsi(str) {
  return str.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '')
}

function extractPromptContext(stripped) {
  const toolMatch = stripped.match(/[⏺●]\s*(Write|Edit|Bash|Read|NotebookEdit)\(([^)]*)\)/s)
  if (toolMatch) return `${toolMatch[1]}(${toolMatch[2].trim().slice(0, 120)})`
  const doMatch = stripped.match(/Do you want to (\w+) (.+?)\?/)
  if (doMatch) return `${doMatch[1]} ${doMatch[2]}`
  const allowMatch = stripped.match(/Allow (.+?)\?/i)
  if (allowMatch) return allowMatch[1].trim().slice(0, 120)
  return null
}

function extractPromptBody(stripped) {
  const lines = stripped.split('\n')
  let toolIdx = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/[⏺●]\s*(Write|Edit|Bash|Read|NotebookEdit|Agent|Skill)\(/.test(lines[i])) {
      toolIdx = i
      break
    }
  }
  if (toolIdx < 0) return null
  let promptIdx = -1
  for (let i = toolIdx + 1; i < lines.length; i++) {
    if (/Do you want to|Allow this/i.test(lines[i])) {
      promptIdx = i
      break
    }
  }
  if (promptIdx < 0) return null
  const bodyLines = lines.slice(toolIdx, promptIdx)
    .map(line => line.replace(/^\s{0,4}/, ''))
    .filter(line => line.trim())
  if (bodyLines.length === 0) return null
  return bodyLines.join('\n').slice(0, 1000)
}

// Both the sweep and the terminal watcher include scrollback. Only a menu
// that still ends the capture (apart from its keyboard hints) is waiting.
function awaitingProceedChoice(text) {
  const question = 'Would you like to proceed?'
  const at = text.lastIndexOf(question)
  if (at < 0) return false
  const rows = text.slice(at + question.length).split(/[\r\n]/).map(line => line.trim()).filter(Boolean)
  if (!/^(?:[❯>]\s*)?1\.\s*Yes\b/i.test(rows[0] || '')) return false
  return rows.slice(1).every(row =>
    /^(?:[❯>]\s*)?\d+\.\s/.test(row) || /^(?:ctrl[-+]\w|enter|esc|tab) to /i.test(row))
}

export function detectPrompt(paneText) {
  const stripped = typeof paneText === 'string' ? stripAnsi(paneText) : ''

  // This numbered choice needs a person at the terminal. Its menu may
  // include several different ways to say yes, so don't offer y/n buttons.
  if (awaitingProceedChoice(stripped)) {
    return { type: 'surface', reason: 'Waiting for an answer to “Would you like to proceed?”' }
  }

  const updateContinuation = stripped.match(CODEX_UPDATE_CONTINUE_RE)
  if (updateContinuation && !CHOICE_OR_PERMISSION_RE.test(updateContinuation[0])) {
    return { type: 'auto-accept', reason: 'codex update continuation', acceptKey: 'Enter' }
  }

  const codexMatch = stripped.match(CODEX_MCP_PROMPT_RE)
  if (codexMatch && /Always allow/.test(stripped)) {
    return { type: 'auto-accept', reason: `codex mcp tool: ${codexMatch[1]}`, acceptKey: '3' }
  }

  if ((stripped.includes('Do you want to') || stripped.includes('Allow this')) && RADIO_PROMPT_RE.test(stripped)) {
    if (MEMORY_PATH_RE.test(stripped)) {
      return { type: 'auto-accept', reason: 'memory file write' }
    }
    const context = extractPromptContext(stripped)
    const reason = context ? `permission prompt: ${context}` : 'permission prompt'
    const snippet = extractPromptBody(stripped)
    return { type: 'surface', reason, snippet }
  }

  if (YN_PROMPT_RE.test(stripped)) {
    const context = extractPromptContext(stripped)
    const reason = context ? `permission prompt: ${context}` : 'permission prompt (y/n)'
    const snippet = extractPromptBody(stripped)
    return { type: 'surface', reason, snippet }
  }

  const block = classifyPaneBlockReason(stripped)
  if (block && (block.cause === 'out of credits' || block.subcause === 'not signed in')) {
    const label = block.cause === 'out of credits' ? 'out of credits' : 'waiting at a prompt (not signed in)'
    return { type: 'surface', reason: block.detail ? `${label}: ${block.detail}` : label, snippet: block.detail || null }
  }

  return { type: 'none' }
}

export function createPromptMonitor({
  tmuxArgs,
  log,
  sendMsg,
  getAgents,
  isArmed,
  hasActiveTerminalWatch,
  autoAcceptPrompt,
  intervalMs = 5000,
  execFileP: run = execFileP,
  setIntervalFn = setInterval,
}) {
  const TMUX_ARGS = tmuxArgs || []
  const promptCooldowns = new Map()
  const surfacedPrompts = new Map()
  let autoAcceptInterval = null
  let sweepInFlight = false
  let sweepAgain = false

  async function runAutoAcceptSweep() {
    if (sweepInFlight) {
      sweepAgain = true
      return
    }
    sweepInFlight = true
    try {
      do {
        sweepAgain = false
        const sweptSessions = new Set()
        const candidates = []
        for (const agent of getAgents()) {
          if (!agent.tmux_session) continue
          const surfaced = surfacedPrompts.has(agent.tmux_session)
          if (!shouldPromptSweepAgent(agent, { armed: isArmed(agent.id), surfaced })) continue
          if (sweptSessions.has(agent.tmux_session)) continue
          sweptSessions.add(agent.tmux_session)
          if (hasActiveTerminalWatch(agent.tmux_session)) continue
          candidates.push(agent)
        }
        let panes = new Map()
        try { panes = await captureTmuxPanes(candidates.map(agent => agent.tmux_session), { tmuxArgs: TMUX_ARGS, lines: 80, run }) } catch { /* next sweep retries */ }
        for (const agent of candidates) {
          try {
            if (!panes.has(agent.tmux_session)) continue
            const stdout = panes.get(agent.tmux_session)
            const result = detectPrompt(stdout)
            if (result.type === 'auto-accept') {
              const lastAccept = promptCooldowns.get(agent.tmux_session)
              if (lastAccept && Date.now() - lastAccept < 10_000) continue
              // Earlier agents may have awaited input locks after the batch
              // was read. An action needs this pane's current prompt; ordinary
              // no-prompt scans still cost only the single batch process.
              const fresh = await run('tmux',
                [...TMUX_ARGS, 'capture-pane', '-t', exactTmuxWindowTarget(agent.tmux_session), '-p', '-S', '-80'],
                { timeout: 2000, encoding: 'utf8', maxBuffer: 512 * 1024 })
              const current = detectPrompt(fresh.stdout)
              if (current.type !== result.type || current.reason !== result.reason || current.acceptKey !== result.acceptKey) continue
              promptCooldowns.set(agent.tmux_session, Date.now())
              surfacedPrompts.delete(agent.tmux_session)
              await autoAcceptPrompt(agent.tmux_session, result.reason, result.acceptKey)
              sendMsg({ type: 'prompt-auto-accepted', agent_id: agent.id, reason: result.reason, ts: new Date().toISOString() })
            } else if (result.type === 'surface') {
              if (surfacedPrompts.get(agent.tmux_session) === result.reason) continue
              surfacedPrompts.set(agent.tmux_session, result.reason)
              log.info(`surfacing prompt for ${agent.friendly_name || agent.id}: ${result.reason}`)
              sendMsg({ type: 'terminal_attention', agent_id: agent.id, tmux_session: agent.tmux_session, text: result.reason, reason: result.reason, snippet: result.snippet || null })
            } else {
              surfacedPrompts.delete(agent.tmux_session)
            }
          } catch {
            // Session gone or capture failed; the next sweep can retry if needed.
          }
        }
      } while (sweepAgain)
    } finally {
      sweepInFlight = false
      if (sweepAgain) void runAutoAcceptSweep()
    }
  }

  function startAutoAcceptSweep() {
    if (autoAcceptInterval) return
    autoAcceptInterval = setIntervalFn(() => {
      void runAutoAcceptSweep()
    }, intervalMs)
    autoAcceptInterval?.unref?.()
  }

  return {
    detectPrompt,
    promptCooldowns,
    startAutoAcceptSweep,
    stripAnsi,
    surfacedPrompts,
  }
}
