// Only a complete proposal fence opts into comparison. Other fences stay code.
export function chatProposal(fence) {
  const body = /^```proposal\r?\n([\s\S]*?)\r?\n```$/.exec(fence)?.[1]
  if (!body) return null
  const parts = body.split(/^--- (original|alternative) ---\r?$/m).map(s => s.trim())
  if (parts.some(s => !s) || parts.at(-2) !== 'original') return null
  if (parts.length === 3) return { proposed: parts[0], original: parts[2] }
  if (parts.length === 5 && parts[1] === 'alternative') {
    return { proposed: parts[0], alternative: parts[2], original: parts[4] }
  }
  return null
}
