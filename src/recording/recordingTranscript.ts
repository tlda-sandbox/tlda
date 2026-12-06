export interface TranscriptWord {
  id: string
  text: string
  startMs: number
  endMs: number
  participantId?: string
  participantName?: string
}

export interface RecordingTranscriptSegment {
  startMs: number
  endMs: number
  text: string
  participantId?: string
  participantName?: string
}

export interface RecordingTranscriptSpeaker {
  participantId: string
  participantName: string
}

export interface RecordingTranscript {
  source: 'deepgram'
  status: 'captured' | 'empty' | 'partial' | 'unavailable'
  segments: RecordingTranscriptSegment[]
  speakers?: RecordingTranscriptSpeaker[]
  error?: string
}

export interface TranscriptTurn {
  participantId?: string
  participantName?: string
  startMs: number
  endMs: number
  text: string
}

export interface TranscriptCapture {
  pause(at: number): void
  resume(at: number): void
  snapshot(): RecordingTranscript
  finish(at: number): Promise<RecordingTranscript>
  cancel(): void
}

export type TranscriptSource = (sink: {
  active: (capturedAt?: number) => boolean
  result: (event: { final: boolean; words: TranscriptWord[] }) => void
  error: (reason: string) => void
}) => { flush: () => boolean; release: () => void }

/** Group consecutive segments from the same speaker into readable turns. */
export function formatTranscriptTurns(segments: readonly RecordingTranscriptSegment[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = []
  for (const segment of segments) {
    const speakerKey = segment.participantId ?? segment.participantName ?? ''
    const prev = turns[turns.length - 1]
    const prevKey = prev ? (prev.participantId ?? prev.participantName ?? '') : null
    if (prev && prevKey === speakerKey) {
      prev.endMs = Math.max(prev.endMs, segment.endMs)
      prev.text = prev.text ? `${prev.text} ${segment.text}` : segment.text
      continue
    }
    turns.push({
      ...(segment.participantId ? { participantId: segment.participantId } : {}),
      ...(segment.participantName ? { participantName: segment.participantName } : {}),
      startMs: segment.startMs,
      endMs: segment.endMs,
      text: segment.text,
    })
  }
  return turns
}

/** Format a finalized transcript line for markdown documents (plain when single-speaker). */
export function formatAttributedTranscriptLine(text: string, participantName?: string | null): string {
  const trimmed = String(text || '').trim()
  if (!trimmed) return ''
  const speaker = typeof participantName === 'string' ? participantName.trim() : ''
  return speaker ? `**${speaker}:** ${trimmed}` : trimmed
}

/** A recording owns its time windows; the voice session owns recognition. */
export function captureRecordingTranscript(start: number, subscribe: TranscriptSource, waitMs: number): TranscriptCapture {
  const windows = [{ start, end: Infinity }]
  const words = new Map<string, TranscriptWord>()
  const pendingBySpeaker = new Map<string, TranscriptWord[]>()
  let error = ''
  let closed = false
  let cancelled = false
  const active = (capturedAt?: number) => !closed && windows.at(-1)?.end === Infinity
    && (capturedAt === undefined || capturedAt >= windows[windows.length - 1].start)
  const contains = (word: TranscriptWord) => windows.some(w => word.startMs >= w.start && word.endMs <= w.end)
  const elapsed = (at: number) => windows.reduce((sum, w) => sum + Math.max(0, Math.min(at, w.end) - w.start), 0)
  const snapshot = (): RecordingTranscript => {
    const ordered = [...words.values()].sort((a, b) =>
      a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id))
    const speakerMap = new Map<string, RecordingTranscriptSpeaker>()
    const segments: RecordingTranscriptSegment[] = ordered.map(word => {
      if (word.participantId) {
        const name = word.participantName || word.participantId
        speakerMap.set(word.participantId, { participantId: word.participantId, participantName: name })
      }
      return {
        startMs: Math.round(elapsed(word.startMs)),
        endMs: Math.round(elapsed(word.endMs)),
        text: word.text,
        ...(word.participantId ? { participantId: word.participantId } : {}),
        ...(word.participantName ? { participantName: word.participantName } : {}),
      }
    })
    const speakers = speakerMap.size > 0 ? [...speakerMap.values()] : undefined
    return {
      source: 'deepgram',
      status: error ? (words.size ? 'partial' : 'unavailable') : words.size ? 'captured' : 'empty',
      segments,
      ...(speakers ? { speakers } : {}),
      ...(error ? { error } : {}),
    }
  }
  const source = subscribe({
    active,
    error: reason => { error = reason },
    result: event => {
      if (cancelled) return
      const valid = event.words.filter(word => typeof word.id === 'string' && typeof word.text === 'string'
        && Number.isFinite(word.startMs) && Number.isFinite(word.endMs) && word.endMs >= word.startMs)
      if (!valid.length) return
      // Track provisional words per speaker so one speaker finalizing never
      // discards another speaker's in-flight interim words.
      const speakerKey = valid[0].participantId ?? ''
      if (!event.final) {
        pendingBySpeaker.set(speakerKey, valid)
        return
      }
      const last = Math.max(...valid.map(word => word.endMs))
      const prevPending = pendingBySpeaker.get(speakerKey) ?? []
      const remaining = prevPending.filter(word => word.endMs > last)
      if (remaining.length) pendingBySpeaker.set(speakerKey, remaining)
      else pendingBySpeaker.delete(speakerKey)
      for (const word of valid) {
        if (contains(word) && !words.has(word.id)) words.set(word.id, word)
      }
    },
  })
  const pause = (at: number) => {
    if (active()) windows[windows.length - 1].end = at
  }
  return {
    pause,
    resume(at) { if (!closed && !active()) windows.push({ start: at, end: Infinity }) },
    snapshot,
    async finish(at) {
      pause(at)
      closed = true
      try {
        if (source.flush()) await new Promise(resolve => setTimeout(resolve, waitMs))
        const hasPending = [...pendingBySpeaker.values()].some(list => list.some(contains))
        if (hasPending) error ||= 'Some speech did not finish transcribing before the sticky was wrapped.'
      } catch {
        error = 'Transcription failed; the recording is still available.'
      } finally {
        source.release()
      }
      return snapshot()
    },
    cancel() { cancelled = true; closed = true; source.release() },
  }
}
