/**
 * A project's versions as the history scrubber goes through them: every build
 * in order, or only the ones somebody has named.
 *
 * One list answers where the slider's thumb is, where the step buttons go and
 * where a dot is drawn, so they can't disagree.
 */
import type { ShadowVersion } from './historyStore'

export interface VersionName { name: string; hash: string; by?: string; at?: number }
export interface VersionHistory {
  /** Every build, oldest first. */
  builds: ShadowVersion[]
  names: VersionName[]
}

/** Unpacks `GET /history/version-index`. */
export function readVersionIndex({ hashes, times, names }: { hashes: string; times: number[]; names: VersionName[] }): VersionHistory {
  let seconds = 0
  const builds = times.map((step, i) => ({ hash: hashes.slice(i * 40, i * 40 + 40), timestamp: (seconds += step) * 1000 }))
  return { builds: builds.reverse(), names }
}

export const namesOf = (history: VersionHistory | null, hash: string | undefined) => history?.names.filter(named => named.hash === hash) ?? []

/** The versions the scrubber stops at, oldest first. */
export function versionStops({ builds, names }: VersionHistory, namedOnly: boolean): ShadowVersion[] {
  if (!namedOnly) return builds
  const named = new Set(names.map(name => name.hash))
  return builds.filter(build => named.has(build.hash))
}

/**
 * Where a version is among the stops. One that isn't a stop, such as an
 * unnamed build with only named ones showing, is between two: `at` is the
 * older of them, or -1 before the first.
 */
export function placeAmong(stops: ShadowVersion[], version: ShadowVersion, { builds }: VersionHistory): { at: number; exact: boolean } {
  const exact = stops.findIndex(stop => stop.hash === version.hash)
  if (exact >= 0) return { at: exact, exact: true }
  // By place in the history where there is one: build times can repeat or run backwards.
  const place = new Map(builds.map((build, i) => [build.hash, i])), here = place.get(version.hash)
  const after = stops.findIndex(stop => here === undefined ? stop.timestamp > version.timestamp : (place.get(stop.hash) ?? -1) > here)
  return { at: (after < 0 ? stops.length : after) - 1, exact: false }
}

/** The stop one step away, or undefined at either end. */
export function stepFrom(stops: ShadowVersion[], version: ShadowVersion, history: VersionHistory, direction: 'older' | 'newer'): ShadowVersion | undefined {
  const { at, exact } = placeAmong(stops, version, history)
  return stops[direction === 'newer' ? at + 1 : exact ? at - 1 : at]
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAY = 24 * 60 * 60 * 1000

/**
 * The last moment a typed date can mean, or null if it isn't one: a day means
 * its end, a time its minute. Without a year it is the most recent such day.
 */
export function readDate(text: string, now = Date.now()): number | null {
  const today = new Date(now)
  const ago = text.match(/^(\d+)\s*(h|hours?|d|days?|w|weeks?)(?:\s+ago)?$/i)
  if (ago) return now - Number(ago[1]) * (/^h/i.test(ago[2]) ? DAY / 24 : /^w/i.test(ago[2]) ? 7 * DAY : DAY)
  const time = text.match(/(?:^|[\sT,]+(?:at\s+)?)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i)
  const clock = time && (time[2] || time[3]) ? time : null
  const hour = clock ? Number(clock[1]) % (clock[3] ? 12 : 24) + (/pm/i.test(clock[3] ?? '') ? 12 : 0) : 23
  const minute = clock ? Number(clock[2] ?? 0) : 59
  const day = (clock ? text.slice(0, clock.index) : text).trim().replace(/,/g, ' ')
  const end = (year: number, month: number, date: number) => {
    const found = new Date(year, month, date, hour, minute, 59, 999)
    return month >= 0 && month < 12 && found.getMonth() === month && found.getDate() === date && minute < 60 ? found.getTime() : null
  }
  const recent = (month: number, date: number) => {
    const found = end(today.getFullYear(), month, date)
    return found !== null && found - DAY > now ? end(today.getFullYear() - 1, month, date) : found
  }
  if (/^today$/i.test(day) || (!day && clock)) return end(today.getFullYear(), today.getMonth(), today.getDate())
  if (/^yesterday$/i.test(day)) { const was = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1); return end(was.getFullYear(), was.getMonth(), was.getDate()) }
  const iso = day.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (iso) return end(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]))
  const slashes = day.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/)
  if (slashes) return slashes[3] ? end(Number(slashes[3]) + (slashes[3].length === 2 ? 2000 : 0), Number(slashes[1]) - 1, Number(slashes[2])) : recent(Number(slashes[1]) - 1, Number(slashes[2]))
  const words = day.match(/^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s+(\d{4}))?$/i) ?? day.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\.?(?:\s+(\d{4}))?$/i)
  if (words) {
    const [name, date] = /^\d/.test(words[1]) ? [words[2], words[1]] : [words[1], words[2]], month = MONTHS.indexOf(name.slice(0, 3).toLowerCase())
    return month < 0 ? null : words[3] ? end(Number(words[3]), month, Number(date)) : recent(month, Number(date))
  }
  return null
}

export interface FoundVersion { version: ShadowVersion; name?: string }

/** What typed text can mean, best first: names, then a hash, then the build showing at a date. */
export function findVersions(text: string, { builds, names }: VersionHistory, now = Date.now()): FoundVersion[] {
  const typed = text.trim().toLowerCase().replace(/\s+/g, '-')
  const byHash = new Map(builds.map(build => [build.hash, build]))
  const newestFirst = names.flatMap(({ name, hash }) => { const version = byHash.get(hash); return version ? [{ version, name }] : [] })
    .sort((a, b) => b.version.timestamp - a.version.timestamp)
  if (!typed) return newestFirst
  const named = newestFirst.map(found => ({ found, at: found.name.toLowerCase().indexOf(typed) })).filter(({ at }) => at >= 0)
    // A name that is, starts with or holds the text, in that order.
    .sort((a, b) => Number(b.found.name.length === typed.length) - Number(a.found.name.length === typed.length) || Number(a.at > 0) - Number(b.at > 0))
    .map(({ found }) => found)
  const hashes = /^[0-9a-f]{4,40}$/.test(typed) ? builds.filter(build => build.hash.startsWith(typed)).map(version => ({ version })) : []
  const date = readDate(text.trim(), now)
  const then = date === null ? undefined : builds.filter(build => build.timestamp <= date).at(-1)
  return [...named, ...hashes, ...(then ? [{ version: then }] : [])]
}
