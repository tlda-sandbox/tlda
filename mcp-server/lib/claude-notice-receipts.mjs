// Whether a Claude has received a channel notice, read from its own session
// file: Claude appends a `queue-operation` / `enqueue` line holding the notice
// as soon as its channel handler gets it, whether or not a turn can run (at a
// usage limit none can). A notice shown before that handler registers leaves
// no line.
//
// Every failure to find the file or the line answers "not received", so the
// caller shows the notice again.
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ENTITIES = { quot: '"', apos: "'", '#39': "'", lt: '<', gt: '>', amp: '&' }

function attribute(tag, name) {
  const value = tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1]
  return value === undefined ? null : value.replace(/&(quot|apos|#39|lt|gt|amp);/g, (_, entity) => ENTITIES[entity])
}

function isReceiptFor(line, { eventIds, publishedAtMs }) {
  let entry
  try { entry = JSON.parse(line) } catch { return false }
  if (entry?.type !== 'queue-operation' || entry.operation !== 'enqueue' || typeof entry.content !== 'string') return false
  const tag = entry.content.match(/^<channel [^>]*>/)?.[0]
  if (!tag || attribute(tag, 'source') !== 'tlda') return false
  return attribute(tag, 'publishedAtMs') === String(publishedAtMs)
    && attribute(tag, 'eventIds') === (eventIds?.length ? JSON.stringify(eventIds) : null)
}

export function createClaudeNoticeReceipts({ env = process.env, log = () => {} } = {}) {
  let found = null

  async function sessionFile() {
    const sessionId = env.CLAUDE_CODE_SESSION_ID
    if (found || !sessionId) return found
    const projects = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')
    for (const project of await readdir(projects)) {
      const file = join(projects, project, `${sessionId}.jsonl`)
      if (await stat(file).then(info => info.isFile(), () => false)) return found = file
    }
    return null
  }

  return {
    /** Where the session file ends now. A session with no file yet starts at 0. */
    async position() {
      try {
        const file = await sessionFile()
        return file ? (await stat(file)).size : 0
      } catch (error) {
        log(`[notice-receipts] could not read the end of the session file: ${error.message}`)
        return null
      }
    },
    /** Whether Claude recorded this notice after `position`. */
    async received(notice, position) {
      if (position === null || !Number.isFinite(Number(notice.publishedAtMs ?? NaN))) return false
      let handle
      try {
        const file = await sessionFile()
        if (!file) return false
        handle = await open(file, 'r')
        const length = (await handle.stat()).size - position
        if (length <= 0) return false
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, position)
        return buffer.toString('utf8', 0, bytesRead).split('\n').some(line => isReceiptFor(line, notice))
      } catch (error) {
        log(`[notice-receipts] could not look for a notice in the session file: ${error.message}`)
        return false
      } finally {
        await handle?.close().catch(() => {})
      }
    },
  }
}
