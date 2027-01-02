import { appendToken } from '../authToken'
// @ts-ignore — vanilla JS module
import { getHumanName } from '../fleet/fleet-data.mjs'

/**
 * A note that came back from somebody is named in the address of Edits by the
 * file it came in. What was changed in it becomes proposals once somebody asks
 * to see them, or sends the message that says so, and not before.
 */
const RETURNED = /^returned:(.+)$/
const asked = new Map<string, Promise<string | null>>()

/** The Edits slot to open for `edits`: for a returned note its first change, and otherwise the one it names. */
export async function editsSlot(project: string, edits: string): Promise<string | null> {
  const upload = RETURNED.exec(edits)?.[1]
  if (!upload) return edits === '1' ? null : edits
  const key = `${project}\0${upload}`
  if (!asked.has(key)) {
    asked.set(key, (async () => {
      const response = await fetch(appendToken(`/api/projects/${encodeURIComponent(project)}/passage-options/returned`), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ upload, added_by: getHumanName() || 'somebody' }),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok) throw new Error(result?.error || `What came back could not be read (HTTP ${response.status}).`)
      return result.slot_ids[0] ?? null
    })())
    asked.get(key)!.catch(() => asked.delete(key))
  }
  return asked.get(key)!
}

/** A sent message that names a returned note makes its changes be there for whoever follows it. */
export function returnedNotesSent(text: string) {
  for (const [, project, upload] of text.matchAll(/\/\?project=([\w-]+)&edits=(returned:[^)\s&]+)/g)) {
    // It has been sent, whatever comes of this.
    void (async () => editsSlot(project, decodeURIComponent(upload)))().catch(error => console.warn('[returned-note]', error))
  }
}
