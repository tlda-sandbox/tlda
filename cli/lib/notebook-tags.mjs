import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

// The editor's tag file addresses tlda projects. The published index addresses
// staged papers by URL path. Never expose an unstaged manuscript or its files.
export async function readNotebookTags(repo) {
  const file = join(repo, 'notebook-tags.json')
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw new Error(`Notebook index: ${file}: ${error.message}`)
  }
}

export function notebookTags(source, paths) {
  const fail = detail => { throw new Error(`Notebook index: notebook-tags.json: ${detail}`) }
  const { suites, theme_tags: themes, paired_groups: pairs, notebook_entries: papers, external_entries: external } = source
  if (!suites || !themes || !Array.isArray(papers) || !Array.isArray(external)) {
    fail('expected suites, theme_tags, notebook_entries and external_entries')
  }
  const arxiv = (id, url) => {
    const match = /^https:\/\/arxiv\.org\/abs\/(\d{4}\.\d{4,5}(?:v\d+)?)$/.exec(url)
    if (!match) fail(`${id} has invalid arXiv URL ${JSON.stringify(url)}`)
    return match[1]
  }
  const positions = new Map()
  function tags(entry) {
    const { id, sequence_tags, theme_tags } = entry
    if (!Array.isArray(sequence_tags) || !Array.isArray(theme_tags)) fail(`${id} needs sequence_tags and theme_tags lists`)
    for (const tag of theme_tags) {
      if (!Object.hasOwn(themes, tag)) fail(`${id} has undefined theme ${tag}`)
    }
    const steps = sequence_tags.map(token => {
      const match = /^([^:]+):(0|[1-9]\d*)$/.exec(token)
      if (!match || !Object.hasOwn(suites, match[1])) fail(`${id} has invalid sequence tag ${token}`)
      if (positions.has(token)) fail(`${token} belongs to both ${positions.get(token)} and ${id}`)
      positions.set(token, id)
      return { suite: match[1], position: Number(match[2]) }
    })
    return { steps, themes: theme_tags }
  }

  const byPath = new Map()
  for (const entry of papers) {
    const path = paths.get(entry.folder)
    if (!path) continue
    if (byPath.has(path)) fail(`duplicate entry for ${entry.folder}`)
    const reading = tags(entry)
    if (entry.earlier_arxiv_url) reading.earlier = arxiv(entry.id, entry.earlier_arxiv_url)
    byPath.set(path, reading)
  }
  for (const { short, long } of Object.values(pairs ?? {})) {
    const a = byPath.get(paths.get(short)), b = byPath.get(paths.get(long))
    if (!a || !b) continue
    if (a === b || a.pair || b.pair) fail(`overlapping pair ${short} and ${long}`)
    a.pair = b.pair = { short: paths.get(short), long: paths.get(long) }
  }
  const published = external.map(entry => ({
    id: entry.id, title: entry.title, authors: entry.authors, year: entry.year, venue: entry.venue,
    arxiv: arxiv(entry.id, entry.arxiv_url), ...tags(entry),
  }))
  return { suites, themes, published, byPath: Object.fromEntries(byPath) }
}
