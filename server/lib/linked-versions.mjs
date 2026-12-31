/**
 * Old versions of papers that messages link to, typeset when the message is
 * sent, so they are usually ready before anybody clicks.
 *
 * It asks for what opening the version asks for (lib/ensure.mjs), which is
 * never made twice: a click while one is being made waits for that one. One
 * document at a time, and below everything else on the machine, so a build
 * somebody is waiting for is not held up. Nothing is stored about it: after a
 * restart, opening the version makes it, as it always has.
 */
import { readProjectLink, readProjectVersion } from '../../shared/project-link.mjs'
import { ensure, historicalCtx } from './ensure.mjs'
import { readProject } from './project-store.mjs'
import { buildShadowPage, versionTimestamp } from './shadow-repo.mjs'
import { versionsOfTags } from './checkout-tags.mjs'
import { dropSideVersions, keepSideVersion } from './side-versions.mjs'

const IN_ONE_MESSAGE = 5
const WAITING = 40
const isHash = name => /^[0-9a-f]{7,40}$/i.test(name)

/** Each old version a message links to: `{ project, history, page }`. */
export function versionsLinkedIn(text) {
  const found = new Map()
  const add = link => {
    if (link?.project && link.history && found.size < IN_ONE_MESSAGE) found.set(`${link.project} ${link.history}`, { project: link.project, history: link.history, page: link.page ?? null })
  }
  for (const [address] of String(text ?? '').matchAll(/\/\?[^\s"'<>()[\]`]*\bhistory=[^\s"'<>()[\]`]*/g)) add(readProjectLink(new URLSearchParams(address.slice(2).replaceAll('&amp;', '&').replace(/#.*|[.,;:!?*]+$/, ''))))
  for (const [reference] of String(text ?? '').matchAll(/(?<![\w@.-])[a-z0-9][\w-]*@[0-9a-f]{7,40}\b/gi)) add(readProjectVersion(reference))
  return [...found.values()]
}

/**
 * `readTags(project)` lists the tags in the project's checkout, which is on
 * another machine, and `sendTag(project, tag)` has that machine send one the
 * project was never like (lib/side-versions.mjs).
 */
export function createLinkedVersions({ readTags, sendTag = null, log = console, makeTarget = makeTargetQuietly, makePage = buildShadowPage }) {
  // The version each tag was of when it was last looked up here.
  const called = new Map()
  // The commit each of those tags was on.
  const taggedAt = new Map()
  const finding = new Map()
  const waiting = []
  let working = null

  /** The version a link names: `{ hash, timestamp }`, or null when no build or tag is called that. */
  const find = (project, name) => {
    // A click while a sent link is looked up waits for the same answer.
    const key = `${project} ${name}`
    if (!finding.has(key)) finding.set(key, look(project, name).finally(() => finding.delete(key)))
    return finding.get(key)
  }

  /** What the checkout's tags are now. A version kept for a tag that has gone goes too, and one that has moved is asked for again. */
  async function listed(project, answer) {
    const forget = key => { called.delete(key); taggedAt.delete(key) }
    for (const tag of await dropSideVersions(project, answer)) forget(`${project} ${tag}`)
    for (const { name, commit } of answer.tags) {
      const key = `${project} ${name}`
      if (taggedAt.has(key) && taggedAt.get(key) !== commit) forget(key)
    }
  }

  async function look(project, name) {
    if (isHash(name)) {
      const timestamp = await versionTimestamp(project, name)
      if (timestamp !== null) return { hash: name.toLowerCase(), timestamp }
    }
    const answer = await readTags(project), { tags } = answer
    await listed(project, answer)
    for (const { name: tag, hash, at } of await versionsOfTags(project, tags)) {
      if (hash) called.set(`${project} ${tag}`, { hash, timestamp: await versionTimestamp(project, hash) ?? at })
      else if (tag === name && sendTag) {
        const sent = await sendTag(project, tag)
        await keepSideVersion(project, tag, sent)
        called.set(`${project} ${tag}`, { hash: sent.commit, timestamp: sent.at * 1000 })
      }
    }
    for (const { name: tag, commit } of tags) if (called.has(`${project} ${tag}`)) taggedAt.set(`${project} ${tag}`, commit)
    return called.get(`${project} ${name}`) ?? null
  }

  async function make({ project, history, page }) {
    const record = await readProject(project)
    const targets = (record?.targets ?? []).filter(target => target?.texBase)
    if (!targets.length) return
    const version = await find(project, history)
    if (!version) return
    const hash7 = version.hash.slice(0, 7)
    let before = 0
    for (const { texBase, pages } of targets) {
      try {
        await makeTarget(project, hash7, texBase)
        // The page the reader will land on. Its number is one of the paper as it is now.
        if (page > before && page <= before + pages) await makePage(project, hash7, page - before, texBase)
      } catch (error) {
        if (error.code !== 'HISTORICAL_DOCUMENT_ABSENT') log.warn(`[linked-versions] ${project}@${hash7} ${texBase} is not ready ahead of its link: ${error.message.split('\n')[0]}`)
      }
      before += pages ?? 0
    }
  }

  async function work() {
    while (waiting.length) {
      const next = waiting.shift()
      try { await make(next) } catch (error) {
        // Preparing is only a head start: opening the link does the same work and shows the failure.
        log.warn(`[linked-versions] ${next.project}@${next.history} could not be looked up ahead of its link: ${error.message}`)
      }
    }
  }

  return {
    find,
    listed,
    /**
     * What a tag was of when it was last looked up, without asking the other
     * machine. Null while a message naming it waits to be looked up: the tag
     * may have been moved for it.
     */
    known: (project, name) => finding.has(`${project} ${name}`) || waiting.some(link => link.project === project && link.history === name) ? null : called.get(`${project} ${name}`) ?? null,
    /** Start on the versions a message links to. Returns at once; the promise is for tests. */
    prepare(text) {
      for (const link of versionsLinkedIn(text)) {
        if (waiting.length < WAITING && !waiting.some(other => other.project === link.project && other.history === link.history)) waiting.push(link)
      }
      if (waiting.length) working ??= work().finally(() => { working = null })
      return working ?? Promise.resolve()
    },
  }
}

const makeTargetQuietly = (project, hash7, texBase) => ensure({ ...historicalCtx(project, hash7, texBase), shown: true, quiet: true }, `${texBase}.meta.json`)
