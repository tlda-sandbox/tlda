// Which calls the shared tools process answers itself. It runs outside the
// agents' fences and opens no file for them, so every call that names a file,
// or might, goes to a process of the agent's own, inside its fence. A tool that
// is not listed goes there too.
const ANSWERED_HERE = new Set([
  'login', 'inbox', 'thread', 'search', 'roster', 'tasks', 'chat', 'chat_mark', 'label',
  'subscription', 'timer', 'report', 'task-append', 'delegate',
])

// Arguments that name a file, or that make the tool write one.
const FILE_ARGUMENTS = ['file', 'selector', 'output', 'drain', 'deck', 'template',
  'files_changed', 'screenshot_before', 'screenshot_after', 'worktree_branch', 'mint']

// A word with a slash or an ending like a file's, or a mark made by another
// tool, which that process remembers. Web addresses are not files.
// Too many matches only cost the agent a process of its own for that call.
const WEB_ADDRESS = /\bhttps?:\/\/[^\s)\]>"'`]+/g
const MAY_NAME_A_FILE = /[~.\w-]*\/[~.\w-]|[\w-]\.[a-z][a-z0-9]{0,9}\b|file:|«/i

function textMayNameAFile(value) {
  if (typeof value === 'string') return MAY_NAME_A_FILE.test(value.replace(WEB_ADDRESS, ' '))
  if (Array.isArray(value)) return value.some(textMayNameAFile)
  if (value && typeof value === 'object') return Object.values(value).some(textMayNameAFile)
  return false
}

// Reading tools send their arguments to the server as they are.
const ONLY_READS = new Set(['inbox', 'thread', 'search', 'roster', 'tasks'])

export function answeredHere(name, args = {}) {
  if (!ANSWERED_HERE.has(name)) return false
  const given = Object.entries(args || {})
    .filter(([key, value]) => value !== undefined && value !== null && value !== false && !(key === 'output' && value === 'context'))
  // Another environment has settings of its own.
  if (given.some(([key]) => key === 'env' || FILE_ARGUMENTS.includes(key))) return false
  return ONLY_READS.has(name) || !given.some(([, value]) => textMayNameAFile(value))
}
