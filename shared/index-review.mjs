export const reviewKey = project => 'paper-approval:' + project
export const isReview = key => typeof key === 'string' && key.startsWith('paper-approval:')

// The general preference endpoints can name another person. Reviewed
// passages are only returned on that person's own browser connection.
export function ordinaryPreferences(prefs) {
  return Object.fromEntries(Object.entries(prefs).filter(([key]) => !isReview(key)))
}

export function ownsReview(socket, user) {
  return !!user && socket?._tldaHumanId === user && !socket._tldaAgentId
}
