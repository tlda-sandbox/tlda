// A private Markdown document for the current tab. An explicit "Record to
// file" is a separate operation that writes to the project's source.
const readers = new Set<() => void>()
let owner = ''
let markdown = ''
let lastTurn = ''
let storageError = ''

// A stroke's passage usually resolves after the first words arrive. Remember
// just this draft's headings, including turns separated by a call participant.
export function highlightTranscript(id: string) {
  const label = 'Highlight ' + id.replace(/^shape:/, '')
  const positions: number[] = []
  return {
    label, positions,
    finish(identity: string, passage: string, saved: boolean) {
      if (owner !== identity || !positions.length) return
      const old = heading(label)
      const excerpt = passage.replace(/\s+/g, ' ').trim()
      const name = excerpt ? 'Highlight “' + excerpt.slice(0, 80) + (excerpt.length > 80 ? '…' : '') + '”' : label
      const next = heading(saved ? name : name + ' (discarded)')
      for (const at of positions.reverse()) {
        if (markdown.startsWith(old + '** · ', at)) markdown = markdown.slice(0, at) + next + markdown.slice(at + old.length)
      }
      lastTurn = ''
      save()
    },
  }
}

export function subscribeTranscript(notify: () => void) {
  readers.add(notify)
  return () => { readers.delete(notify) }
}

export function readTranscript(identity: string) {
  if (owner !== identity) {
    owner = identity
    lastTurn = markdown = storageError = ''
    if (identity) {
      try { markdown = sessionStorage.getItem('tlda.voice.transcript.' + identity) || '' }
      catch { storageError = 'Tab storage is unavailable. A reload will lose the transcript.' }
    }
  }
  return markdown
}

export function transcriptStorageError() { return storageError }

function save() {
  try {
    const key = 'tlda.voice.transcript.' + owner
    if (markdown) sessionStorage.setItem(key, markdown)
    else sessionStorage.removeItem(key)
    storageError = ''
  } catch {
    storageError = markdown
      ? 'Tab storage failed. New speech is available here until reload.'
      : 'Tab storage failed. The saved transcript may reappear after reload.'
  }
  for (const notify of readers) notify()
}

export function clearTranscript(identity: string) {
  if (!identity) return
  readTranscript(identity)
  lastTurn = markdown = ''
  save()
}

function heading(s: string) {
  return s.replace(/[\n\r]+/g, ' ').replace(/([\\*_[\]<>])/g, '\\$1')
}

export function appendTranscript(identity: string, speaker: string, destination: string, text: string,
  draft?: ReturnType<typeof highlightTranscript>) {
  if (!identity || !text.trim()) return
  readTranscript(identity)
  const title = [speaker, destination].map(heading).join(' → ')
  if (title !== lastTurn) {
    const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    markdown += (markdown ? '\n\n' : '# Voice transcript\n\n') + '**' + title
    if (draft) draft.positions.push(markdown.length - heading(draft.label).length)
    markdown += '** · ' + time + '\n\n'
    lastTurn = title
  } else {
    markdown += ' '
  }
  markdown += text.trim()
  save()
}
