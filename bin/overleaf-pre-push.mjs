#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import {
  isAgentEnvironment,
  isTldaRemotePush,
  pushApprovalFromEnv,
  pushApprovalReference,
} from '../shared/overleaf-approval.mjs'

export { isAgentEnvironment, isTldaRemotePush, pushApprovalFromEnv, pushApprovalReference }

export function isOverleafRemote(name, destination) {
  if (name?.toLowerCase() === 'overleaf') return true
  // Git accepts scp-style destinations with or without a user, unless a slash precedes the colon.
  const scpHost = String(destination || '').match(/^(?:[^/@:]+@)?([^/:]+):/)?.[1]
  let host
  try {
    host = new URL(destination).hostname || scpHost
  } catch {
    // Git's scp syntax need not be a valid standard URL.
    host = scpHost
  }
  return ['overleaf.com', 'git.overleaf.com'].includes(host?.toLowerCase())
}

export function checkPushApproval(remote, destination, approval = pushApprovalFromEnv(), env = process.env) {
  if (!remote || !destination) {
    console.error('Push refused: the approval hook requires Git pre-push remote and destination arguments.')
    return 1
  }
  let required = isOverleafRemote(remote, destination)
  if (!required) {
    // A coauthor copy can use any host. Its existing remote must be explicitly classified.
    const setting = spawnSync('git', ['config', '--bool', '--get', `remote.${remote}.tldaApprovalRequired`], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (setting.error || (setting.status !== 0 && !(setting.status === 1 && !setting.stderr))) {
      console.error('Push refused: Git could not read the remote approval requirement. No destination URL is logged.')
      return 1
    }
    required = setting.stdout.trim() === 'true'
  }
  if (!required) return 0
  if (isAgentEnvironment(env) && !isTldaRemotePush(env)) {
    console.error(`Push refused: agents may not run raw \`git push\` to Overleaf or a coauthor copy — it bypasses tlda sync and can create a divergent history.\nWith Skip's explicit approval, run: tlda project remote push ${remote} <branch> --approval chat#<id>`)
    return 1
  }
  const reference = pushApprovalReference(approval)
  if (!reference) {
    console.error(`Push refused: Overleaf or a coauthor copy needs a tlda chat id of Skip's message explicitly approving pushing this work to that destination. A request to have the work done is not approval to push.\nPass that reference via \`tlda project remote push ${remote} <branch> --approval chat#<id>\` (or for manual human pushes, \`TLDA_PUSH_APPROVAL_ID='chat#<id>' git push ${remote}\`). The reference belongs to the push, not each commit.`)
    return 1
  }
  console.error(`Push approval reference supplied: ${reference}. The caller asserts that this message explicitly approves this push; the hook does not verify the message.`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Do not consume stdin: a chained existing pre-push hook needs Git's complete ref update stream.
  process.exitCode = checkPushApproval(process.argv[2], process.argv[3])
}
