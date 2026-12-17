import { voiceTranscriptUrl } from '../shared/voice-transcript.mjs'

type Destination = { destination: string, highlightId?: string }

// Wait for the passage the speaker actually kept, including a redraw. The
// paragraph is immutable once readers can select and highlight it.
export function highlightTranscript(id: string) {
  const label = 'Highlight ' + id.replace(/^shape:/, '')
  let resolve!: (value: Destination) => void
  const destination = new Promise<Destination>(done => { resolve = done })
  return {
    destination,
    // Speech after a merge is about every passage of the card.
    finish(passages: string | string[], saved: boolean, highlightId: string) {
      const excerpts = [passages].flat().map(passage => passage.replace(/\s+/g, ' ').trim()).filter(Boolean)
        .map(excerpt => '“' + excerpt.slice(0, 80) + (excerpt.length > 80 ? '…' : '') + '”')
      const name = excerpts.length ? (excerpts.length > 1 ? 'Highlights ' : 'Highlight ') + excerpts.join(' + ') : label
      resolve(saved ? { destination: name, highlightId } : { destination: name + ' (discarded)' })
    },
  }
}

// Preserve the order of finals from the microphone and LiveKit, including
// those heard while the destination of a highlight was still being chosen.
let pending = Promise.resolve()

export function appendTranscript(project: string, speaker: string, destination: string | Promise<Destination>, text: string) {
  const at = Date.now()
  const write = pending.then(async () => {
    const target = typeof destination === 'string' ? { destination } : await destination
    const turn = { speaker, ...target, text, at }
    const response = await fetch(voiceTranscriptUrl(project), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turns: [turn] }), keepalive: true,
    })
    if (!response.ok) throw new Error('HTTP ' + response.status + ' · ' + (await response.json()).error)
  })
  pending = write.catch(() => {}) // The caller reports the error. Later speech can still be saved.
  return write
}
