import { getDisplayTimeZone } from '../../shared/display-time.mjs'

const day = at => {
  const year = date => date.toLocaleDateString('en-US', { year: 'numeric', timeZone: getDisplayTimeZone() })
  return new Date(at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', ...(year(new Date(at)) !== year(new Date()) && { year: 'numeric' }), timeZone: getDisplayTimeZone() })
}
const short = text => text.length > 90 ? `${text.slice(0, 88).replace(/\s+\S*$/, '')}…` : text

/** For an agent: whether each version has the words asked about. It says nothing of who wrote or approved them. */
export function formatAgainst({ version, file, against }, limit = 20_000) {
  const lines = [`${file} at ${version.slice(0, 7)}`]
  let size = lines[0].length, left = 0
  const say = line => { if (size + line.length > limit) { left++; return } size += line.length; lines.push(line) }
  const answer = ({ found, where, said }) => found === 'yes' ? `yes${where === file ? '' : `, and it was in ${where}`}.`
    : found === 'changed' ? `no, it's changed.${where === file ? '' : ` It was in ${where}.`} It said: "${said}"` : 'no, and nothing close.'
  for (const { called, at, error, parts, gone } of against) {
    if (error) { say(`${called}: could not be looked in: ${error}`); continue }
    const name = `${called} (${day(at)})`
    const alike = parts.length && parts.every(part => answer(part) === answer(parts[0]))
    if (!parts.length) say(`${name}: there is no text of the paper in those lines.`)
    else if (alike) say(`${name}: ${answer(parts[0])}`)
    else {
      say(`${name}:`)
      for (const part of parts) say(`  ${part.startLine === part.endLine ? `line ${part.startLine}` : `lines ${part.startLine}-${part.endLine}`}, "${short(part.text)}": ${answer(part)}`)
    }
    if (gone.length) say('  It also had, and the paper now doesn\'t:')
    for (const { file: where, line, text } of gone) say(`    ${where}:${line} "${text}"`)
  }
  if (left) lines.push(`${left} more line(s) did not fit. Ask about fewer lines, or one version at a time.`)
  return lines.join('\n')
}
