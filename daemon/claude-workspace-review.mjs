import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { claudePaneIdentityFormat, claudeWorkspaceTrustDialog } from '../agent-launch/tmux.mjs'
import { CLAUDE_WORKSPACE_ATTENTION } from '../shared/terminal-input-policy.mjs'

// The card identifies the question and the original live process without
// publishing its directory, settings or terminal output. Moving the cursor
// changes the selection, not the question the operator is reviewing.
function reviewId({ paneIdentity, workspace, realWorkspace, question }) {
  return createHash('sha256').update(JSON.stringify([paneIdentity, workspace, realWorkspace, question])).digest('hex')
}

// `waking` marks a question met while waking an agent that had already logged in.
export function workspaceAttention(agentId, frame, { waking = false } = {}) {
  if (!agentId || !frame?.paneIdentity || !frame.workspace || !frame.realWorkspace || !frame.question) {
    throw new Error('Missing workspace prompt identity')
  }
  return {
    type: 'terminal_attention', agent_id: agentId,
    text: CLAUDE_WORKSPACE_ATTENTION, reason: CLAUDE_WORKSPACE_ATTENTION,
    workspaceReview: reviewId(frame),
    ...(waking && { waking: true }),
  }
}

export async function checkWorkspaceReview(tmux, { tmuxSession, cwd }, expected) {
  const readIdentity = async () => (await tmux('display-message', '-p', '-t', tmuxSession, claudePaneIdentityFormat)).stdout.trim()
  const paneIdentity = await readIdentity()
  const { stdout } = await tmux('capture-pane', '-t', tmuxSession, '-p', '-J')
  const dialog = claudeWorkspaceTrustDialog(stdout)
  const realWorkspace = dialog && realpathSync(dialog.workspace)
  if (!dialog || !cwd || reviewId({ ...dialog, paneIdentity, realWorkspace }) !== expected ||
      realWorkspace !== realpathSync(cwd) || await readIdentity() !== paneIdentity) {
    throw new Error('The original Claude workspace question is no longer active on this terminal.')
  }
}
