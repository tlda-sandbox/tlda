/**
 * A project's versions as the history scrubber goes through them: every build
 * in order, or only the ones somebody has tagged in Git.
 *
 * One list answers where the slider's thumb is, where the step buttons go and
 * where a dot is drawn, so they can't disagree.
 */
import type { ShadowVersion } from './historyStore'

/** A Git tag in the project's checkout, and the version it is of (server/lib/checkout-tags.mjs). `named` is Git's annotated tag. */
export interface CheckoutTag { name: string; named: boolean; hash: string | null; at: number; /** When the tagged commit was written, which copying it later doesn't change. */ written?: number; source?: boolean }

export interface VersionHistory {
  /** Every build, oldest first. */
  builds: ShadowVersion[]
  /** The checkout's annotated tags that are of a version here. */
  tags: Array<{ name: string; hash: string }>
  /** Its other tags, for finding by typing. No hash for one that is of nothing here. */
  otherTags: Array<{ name: string; hash: string | null }>
  /** Tagged revisions of the source that were never built. */
  unbuilt: ShadowVersion[]
}

export function versionHistory(builds: ShadowVersion[], tags: CheckoutTag[]): VersionHistory {
  return {
    builds,
    tags: tags.flatMap(({ name, named, hash }) => named && hash ? [{ name, hash }] : []),
    otherTags: tags.filter(tag => !tag.named || !tag.hash).map(({ name, hash }) => ({ name, hash })),
    unbuilt: tags.flatMap(({ hash, at, source }) => source && hash ? [{ hash, timestamp: at }] : []),
  }
}

/** Unpacks `GET /history/version-index`: every build, oldest first. */
export function readVersionIndex({ hashes, times }: { hashes: string; times: number[] }): ShadowVersion[] {
  let seconds = 0
  return times.map((step, i) => ({ hash: hashes.slice(i * 40, i * 40 + 40), timestamp: (seconds += step) * 1000 })).reverse()
}

export const tagsOf = (history: VersionHistory | null, hash: string | undefined) => history?.tags.filter(tag => tag.hash === hash) ?? []

/** The versions the scrubber stops at, oldest first. */
export function versionStops(history: VersionHistory, taggedOnly: boolean): ShadowVersion[] {
  if (!taggedOnly) return history.builds
  const tagged = new Set(history.tags.map(tag => tag.hash)), place = placeIn(history)
  const revisions = new Map(history.unbuilt.filter(({ hash }) => tagged.has(hash)).map(version => [version.hash, version]))
  return [...history.builds.filter(build => tagged.has(build.hash)), ...revisions.values()].sort((a, b) => place(a) - place(b))
}

/** Where a version comes in the history: a build by its place in it, since build times can repeat or run backwards, and anything else by its time. */
function placeIn({ builds }: VersionHistory) {
  const places = new Map(builds.map((build, i) => [build.hash, i]))
  return ({ hash, timestamp }: ShadowVersion) => places.get(hash) ?? builds.filter(build => build.timestamp <= timestamp).length - 0.5
}

/**
 * Where a version is among the stops. One that isn't a stop, such as an
 * untagged build with only tagged ones showing, is between two: `at` is the
 * older of them, or -1 before the first.
 */
export function placeAmong(stops: ShadowVersion[], version: ShadowVersion, history: VersionHistory): { at: number; exact: boolean } {
  const exact = stops.findIndex(stop => stop.hash === version.hash)
  if (exact >= 0) return { at: exact, exact: true }
  const place = placeIn(history), here = place(version)
  const after = stops.findIndex(stop => place(stop) > here)
  return { at: (after < 0 ? stops.length : after) - 1, exact: false }
}

/** The stop one step away, or undefined at either end. */
export function stepFrom(stops: ShadowVersion[], version: ShadowVersion, history: VersionHistory, direction: 'older' | 'newer'): ShadowVersion | undefined {
  const { at, exact } = placeAmong(stops, version, history)
  return stops[direction === 'newer' ? at + 1 : exact ? at - 1 : at]
}

/** The version a link names: the start of its hash, or a Git tag as written. */
export function versionCalled(name: string, { builds, tags, otherTags, unbuilt }: VersionHistory): ShadowVersion | undefined {
  const versions = [...builds, ...unbuilt], hash = name.toLowerCase()
  const byHash = /^[0-9a-f]{7,40}$/.test(hash) ? versions.filter(version => version.hash.startsWith(hash)) : []
  if (byHash.length === 1) return byHash[0]
  const tagged = [...tags, ...otherTags].find(tag => tag.name === name)?.hash
  return versions.find(version => version.hash === tagged)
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

/** `version` is null for a tag that is of nothing here. */
export interface FoundVersion { version: ShadowVersion | null; name?: string }

/** What typed text can mean, best first: tags, then a hash, then the build showing at a date. */
export function findVersions(text: string, { builds, tags, otherTags, unbuilt }: VersionHistory, now = Date.now()): FoundVersion[] {
  const typed = text.trim().toLowerCase().replace(/\s+/g, '-')
  const byHash = new Map([...unbuilt, ...builds].map(version => [version.hash, version]))
  const newestFirst = (some: Array<{ name: string; hash: string | null }>): Array<FoundVersion & { name: string }> => some
    .map(({ name, hash }) => ({ version: (hash && byHash.get(hash)) || null, name }))
    .sort((a, b) => (b.version?.timestamp ?? 0) - (a.version?.timestamp ?? 0))
  if (!typed) return newestFirst(tags).filter(({ version }) => version)
  const tagged = [...newestFirst(tags), ...newestFirst(otherTags)].map(found => ({ found, at: found.name.toLowerCase().indexOf(typed) })).filter(({ at }) => at >= 0)
    // A tag that is, starts with or holds the text, in that order.
    .sort((a, b) => Number(!a.found.version) - Number(!b.found.version) || Number(b.found.name.length === typed.length) - Number(a.found.name.length === typed.length) || Number(a.at > 0) - Number(b.at > 0))
    .map(({ found }) => found)
  const hashes = /^[0-9a-f]{4,40}$/.test(typed) ? builds.filter(build => build.hash.startsWith(typed)).map(version => ({ version })) : []
  const date = readDate(text.trim(), now)
  const then = date === null ? undefined : builds.filter(build => build.timestamp <= date).at(-1)
  return [...tagged, ...hashes, ...(then ? [{ version: then }] : [])]
}
