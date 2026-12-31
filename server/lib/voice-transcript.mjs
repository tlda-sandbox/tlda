import { appendFile, readFile } from 'node:fs/promises'
import { VOICE_TITLE } from '../../shared/voice-transcript.mjs'

export async function readVoiceTranscript(file) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return '# ' + VOICE_TITLE + '\n'
  }
}

// Speech, names and quoted passages are literal text, even in the Markdown
// renderer that permits embedded HTML, math, links and document directives.
export function literal(value) {
  return value.trim().replace(/\s+/g, ' ')
    .replace(/[&<>\\*_~$\x60[\]{}#|]/g, ch => '&#' + ch.charCodeAt(0) + ';')
    .replace(/^(\d*)([-+.)]) /, (_, digits, mark) => digits + '\\' + mark + ' ')
}

export function validVoiceTurns(turns) {
  return Array.isArray(turns) && turns.length > 0 && turns.every(turn =>
    [turn?.speaker, turn?.destination, turn?.text].every(s => typeof s === 'string' && s.trim()) &&
    (turn.highlightId === undefined || (typeof turn.highlightId === 'string' && /^shape:[\w-]+$/.test(turn.highlightId))) &&
    Number.isFinite(turn.at) && Number.isFinite(new Date(turn.at).getTime()))
}

// Keep paragraphs immutable. Appending to the previous paragraph would
// invalidate selections and move the line anchors of highlighted speech.
export async function appendVoiceTurns(file, turns) {
  const previous = await readVoiceTranscript(file)
  const start = previous.lastIndexOf('\n\n**')
  let last = start < 0 ? '' : previous.slice(start + 2, previous.indexOf('\n', start + 2))
  let added = previous === '# ' + VOICE_TITLE + '\n' ? previous : ''
  for (const { speaker, destination, text, at, highlightId } of turns) {
    const time = new Date(at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'
    const target = highlightId ? '[' + literal(destination) + '](#' + highlightId + ')' : literal(destination)
    const heading = '**' + literal(speaker) + ' → ' + target + '** · ' + time
    if (heading !== last) added += '\n' + heading + '\n'
    added += '\n' + literal(text) + '\n'
    last = heading
  }
  await appendFile(file, added)
}
