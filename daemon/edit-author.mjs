// Who made the edit a save carries. Only the part of the daemon that watches
// agents knows, and a save does not wait for it longer than `waitMs`: it then
// goes out without a name, and the log says so.
//
// One save can ask more than once, for different files; `save` is the same
// object for all of them, and `waitMs` is for all of them together. After a
// question that got no answer in time no other save waits either, until that
// question has been answered or has failed.
export function createEditAuthorLookup({ ask, waitMs, log }) {
  let unanswered = null
  const waited = new WeakMap() // save -> ms

  return async ({ save = {}, ...request }) => {
    const without = reason => {
      log.warn(`${request.project}: saved without the name of who made the edit: ${reason}`)
      return { unknown: 'no-answer-from-daemon' }
    }
    if (unanswered) return without(`a question from ${unanswered} is still unanswered`)
    const left = waitMs - (waited.get(save) || 0)
    if (left <= 0) return without(`the save had already waited ${waitMs / 1000} s`)
    const startedAt = performance.now()
    const askedAt = new Date().toISOString()
    let timer
    let late = false
    const answer = Promise.resolve().then(() => ask(request)).finally(() => { if (late) unanswered = null })
    answer.catch(() => { /* too late to matter, or reported below */ })
    try {
      return await Promise.race([answer, new Promise(resolve => {
        timer = setTimeout(() => {
          late = true
          unanswered = askedAt
          resolve(without(`no answer within ${waitMs / 1000} s`))
        }, left)
      })])
    } catch (error) {
      if (error?.code !== 'ERR_PROCESS_GONE') throw error
      return without(error.message)
    } finally {
      clearTimeout(timer)
      waited.set(save, late ? waitMs : (waited.get(save) || 0) + performance.now() - startedAt)
    }
  }
}
