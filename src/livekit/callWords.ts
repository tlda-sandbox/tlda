import type { CallState } from './callConnection'

/** "Robin", "Robin and Wren", "Robin, Wren and Finch". */
export function namesOf(names: readonly string[]) {
  const all = [...new Set(names)]
  return all.length < 2 ? all[0] ?? '' : `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`
}

/** Who in the call hears you. Past two, names don't fit where this is shown. */
export function whoHears(others: readonly string[]) {
  const count = new Set(others).size
  return `${count > 2 ? 'Everyone in the call' : namesOf(others)} can hear this`
}

export function transcriptLabel({ transcript, pausedBy, people }: Pick<CallState, 'transcript' | 'pausedBy' | 'people'>) {
  if (transcript === 'off') return 'No transcript'
  if (transcript === 'paused') return pausedBy ? `Transcript paused by ${pausedBy}` : 'Transcript paused'
  if (transcript === 'failing') return 'Transcript not working'
  const missing = people.filter(person => person.trouble).map(person => person.name)
  return missing.length ? `Transcript is missing ${namesOf(missing)}` : 'Transcript on'
}
