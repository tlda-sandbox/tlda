/**
 * When an assignment's solutions open to its class, in milliseconds, or null
 * when no readable due date says. A due date that names no time zone is read as
 * the last place on Earth to reach it, and one that names no time as the end of
 * its day: a solution an hour late is a wait, and one an hour early is a leak.
 */
export function solutionsOpenAt({ dueAt } = {}) {
  const due = String(dueAt ?? '').trim()
  const [, day, time, zone] = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?)?$/.exec(due) || []
  const opens = Date.parse(day ? `${day}T${time || '23:59:59'}${(time && zone) || '-12:00'}` : '')
  return Number.isNaN(opens) ? null : opens
}
