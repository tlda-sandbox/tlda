/**
 * Frontend client for the shadow history API.
 */

import { getPageFilename } from './stores/pageUrlStore'
import { STORE_HTTP } from './activeConfig'
import { log } from './logger'
import { historicalPagePath } from '../shared/historical-tex.mjs'
import type { ChangelogCommit } from './overlays/SpaceTimeDots'
import { readVersionIndex, versionCalled, versionHistory, type CheckoutTag } from './historyVersions'

const serverBase = STORE_HTTP

/**
 * Shadow version entry — one build commit in the shadow repo.
 */
export interface ShadowVersion {
  hash: string
  timestamp: number
  message?: string
  /** What the link that opened it calls it, when that is a Git tag. */
  calledAs?: string
}

/**
 * Time bounds for the shadow repo — oldest and newest build timestamps.
 */
export interface ShadowTimeBounds {
  oldest: ShadowVersion
  newest: ShadowVersion
}

/**
 * Fetch the build active at a given timestamp (nearest build at or before that time).
 */
export async function versionAtTime(projectName: string, timestamp: number): Promise<ShadowVersion | null> {
  try {
    const res = await fetch(
      `${serverBase}/api/projects/${projectName}/history/shadow/at?time=${timestamp}`
    )
    if (!res.ok) return null
    const data = await res.json()
    return data.version ?? null
  } catch {
    return null
  }
}

/**
 * Fetch the time bounds (oldest + newest build) for the shadow repo.
 */
export async function fetchShadowTimeBounds(projectName: string): Promise<ShadowTimeBounds | null> {
  try {
    const res = await fetch(`${serverBase}/api/projects/${projectName}/history/shadow/bounds`)
    if (!res.ok) return null
    const data = await res.json()
    if (!data.oldest || !data.newest) return null
    return data as ShadowTimeBounds
  } catch {
    return null
  }
}

async function answerOf(res: Response, what: string, context?: { project: string; version?: string; includeStatus?: boolean }) {
  if (res.ok) return res.json()
  const detail = (await res.json().catch(() => null))?.error
  const summary = `${what} (${res.status})`
  const error = detail || summary
  if (context) log.error('history', what, { project: context.project, version: context.version ?? null, status: res.status, error })
  throw new Error(detail && context?.includeStatus ? `${summary}: ${detail}` : error)
}

/** The points of the current pages and of an old build of them that belong level, for the place being read; `old` is null when there are none. */
export async function fetchLevel(projectName: string, version: string, target: string, page: number, y: number): Promise<{ page: number; y: number; old: { page: number; y: number } | null }> {
  const res = await fetch(`${serverBase}/api/projects/${projectName}/history/level?${new URLSearchParams({ version, target, page: `${page}`, y: `${y}` })}`)
  return answerOf(res, 'This place in the old version could not be found', { project: projectName, version })
}

/** Every build. Throws what the server said when it can't tell. */
export async function fetchVersionHistory(projectName: string): Promise<ShadowVersion[]> {
  const res = await fetch(`${serverBase}/api/projects/${projectName}/history/version-index`)
  return readVersionIndex(await answerOf(res, 'Versions unavailable', { project: projectName }))
}

/** For each build that changed the paper, the pages where, as they are now. */
export async function fetchChangelog(projectName: string): Promise<{ commits: ChangelogCommit[]; totalPages: number }> {
  const answer = await answerOf(await fetch(`${serverBase}/api/projects/history/shadow/changelog/batch`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projects: [projectName] }),
  }), 'What each version changed is unavailable', { project: projectName })
  const changelog = answer.projects[projectName]
  if (!changelog || changelog.error) throw new Error(changelog?.error ?? `${projectName} is not in the answer`)
  return changelog
}

/** The Git tags in the project's checkout. Throws when the machine that has it can't be asked. */
export async function fetchCheckoutTags(projectName: string): Promise<CheckoutTag[]> {
  return (await answerOf(await fetch(`${serverBase}/api/projects/${projectName}/history/checkout-tags`), "The checkout's tags are unavailable")).tags
}

/**
 * The version a link names, by the start of its hash or by a Git tag. Throws
 * what was looked through when there is none.
 */
export async function findVersion(projectName: string, name: string): Promise<ShadowVersion> {
  // Only a tag can be called something that isn't a hash.
  if (!/^[0-9a-f]{7,40}$/i.test(name)) {
    const { version } = await answerOf(await fetch(`${serverBase}/api/projects/${projectName}/history/version-called?name=${encodeURIComponent(name)}`), `The version “${name}” is unavailable`)
    return { ...version as ShadowVersion, calledAs: name }
  }
  const builds = await fetchVersionHistory(projectName)
  const built = versionCalled(name, versionHistory(builds, []))
  if (built) return built
  // Neither of these is needed for a build, and the tags are on another
  // machine. The first that has it will do.
  const tagged = fetchCheckoutTags(projectName).then(tags => {
    const found = versionCalled(name, versionHistory(builds, tags))
    return found && (tags.some(tag => tag.name === name) ? { ...found, calledAs: name } : found)
  })
  const accepted = fetchSourceRevisions(projectName).then(revisions => versionCalled(name, versionHistory(revisions, [])))
  const found = await Promise.any([tagged, accepted].map(answer => answer.then(version => version ?? Promise.reject()))).catch(() => null)
  if (found) return found
  const why = (await Promise.allSettled([tagged, accepted])).flatMap(answer => answer.status === 'rejected' ? [answer.reason instanceof Error ? answer.reason.message : String(answer.reason)] : [])
  throw new Error(`${projectName} has no version “${name}”: it is not among its ${builds.length} builds, its Git tags or its source revisions.${why.length ? ` ${why.join(' ')}` : ''}`)
}

/**
 * Fetch shadow repo versions for a project. Returns newest-first.
 */
export async function fetchShadowVersions(projectName: string, limit = 9999): Promise<ShadowVersion[]> {
  try {
    const res = await fetch(`${serverBase}/api/projects/${projectName}/history/shadow?limit=${limit}`)
    if (!res.ok) return []
    const data = await res.json()
    return data.versions || []
  } catch {
    return []
  }
}

/**
 * The project's accepted source revisions, newest first.
 *
 * Separate from `fetchShadowVersions` because the two histories are different
 * records and neither contains the other: builds begin when a project was
 * linked, while the source history goes back as far as the writing. A paper
 * carried into tlda after months of work has revisions no build list mentions,
 * and those are the ones the scrubber could not reach.
 *
 * Throws rather than returning an empty list, so "this project has no earlier
 * revisions" and "the server could not tell me" stay distinguishable.
 */
export async function fetchSourceRevisions(projectName: string, limit = 200): Promise<ShadowVersion[]> {
  const res = await fetch(`${serverBase}/api/projects/${projectName}/history/source-revisions?limit=${limit}`)
  const data = await answerOf(res, 'Source revisions unavailable', { project: projectName, includeStatus: true })
  if (!Array.isArray(data.versions)) {
    throw new Error('Source revisions unavailable: the reply carried no versions array')
  }
  return data.versions as ShadowVersion[]
}

/**
 * Get the URL for a shadow snapshot's SVG page (page is 1-based).
 */
export function shadowSnapshotPageUrl(projectName: string, hash: string, page: number): string {
  const filename = getPageFilename(page - 1) ?? `page-${page}.svg`
  return serverBase + historicalPagePath(projectName, hash, filename)
}

/**
 * Fetch page count for a shadow version.
 * Returns null if not yet compiled.
 */
export interface ShadowMeta {
  pages: number | null
  targets?: { texBase: string; pages: number }[]
  hash7?: string
  compiledAt?: number | null
}

export async function fetchShadowMeta(projectName: string, hash: string): Promise<ShadowMeta> {
  const hash7 = hash.slice(0, 7)
  const res = await fetch(`${serverBase}/api/projects/${projectName}/history/shadow/${hash7}/meta`)
  // Only a 200 with pages:null means "nothing built yet".
  return answerOf(res, 'Shadow layout unavailable', { project: projectName, version: hash7, includeStatus: true })
}

export type SentenceState = [from: number, to: number, approved: boolean, broken: boolean, bySomebodyElse?: boolean, joins?: boolean]

/** Something a person did to the ribbon, or an agent passed on for them (server/lib/ribbon.mjs). */
export type RibbonMark = {
  id: string
  status: string
  approvedAtCommit: string
  at: number
  by: string
  byName?: string
  spans: Array<[file: string, from: number, to: number]>
  whole?: boolean
  files?: string[]
  automated?: boolean
  /** The edit it approved, as `slot/option`, so putting that back takes it off. */
  edit?: string
  said?: number
  viaName?: string
  reason?: string
  method?: string
  taskId?: string
}

export type RibbonAnswer = {
  version: string
  rows: Array<{
    target: string; page: number; top: number; bottom: number; sentences: number[]; maybe: number[]
    status: import('./shapes/UnderstandingLineShape').LineStatus | null; marks?: number[]; breakAbove?: boolean; breakBelow?: boolean
  }>
  sentences: Array<[file: string, from: number, to: number]>
  marks: string[]
  /** Everybody else who has approved something, each with the ids of the marks beside every row or null. */
  others: Array<{ by: string; rows: Array<{ marks: string[]; breakAbove?: boolean; breakBelow?: boolean } | null> }>
  /** When each version a mark is on was made. */
  versions: Record<string, number>
}

/** A file as it is in a version: its text, and its sentences, each with whether the reader approved it, whether something they approved is gone from before it, whether somebody else approved it, and whether it goes on the sentence before it, as the words after an equation do. */
export async function fetchSentences(
  projectName: string,
  body: { version: string; sentences: true; file: string; person: string; automated: boolean; marks: RibbonMark[] },
): Promise<{ version: string; text: string | null; sentences: SentenceState[] }> {
  const response = await fetch(`${serverBase}/api/projects/${projectName}/history/ribbon`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  return answerOf(response, 'What is approved is unavailable')
}

/** What the marks come to on the printed lines of the build on screen. */
export async function fetchRibbon(
  projectName: string,
  body: { version: string; rows: true; person: string; automated: boolean; marks: RibbonMark[] },
): Promise<RibbonAnswer> {
  const response = await fetch(`${serverBase}/api/projects/${projectName}/history/ribbon`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  return answerOf(response, 'What is approved is unavailable')
}
