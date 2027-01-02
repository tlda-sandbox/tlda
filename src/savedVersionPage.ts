import { appendToken } from './authToken'
import { isCopiedVersion, savedVersionUrl } from './historyClock'
import { getPageFilename } from './stores/pageUrlStore'

type VersionPages = { targets?: { texBase: string; pages: number }[] }

/**
 * The file of a version's page. The version had documents and lengths of its
 * own, so its own page count says which. A history copy brings no such count,
 * and its papers are one document each.
 */
async function pageFile(projectName: string, version: string, page: number): Promise<string> {
  const ofOneDocument = () => {
    const first = getPageFilename(0)
    if (!first) throw new Error('no paper is open')
    return first.replace(/-page-\d+\.svg$/, `-page-${page}.svg`)
  }
  if (isCopiedVersion(projectName, version)) return ofOneDocument()
  const response = await fetch(appendToken(`/api/projects/${encodeURIComponent(projectName)}/history/shadow/${version.slice(0, 7)}/meta`))
  if (!response.ok) throw new Error(`its page count answered HTTP ${response.status}`)
  const { targets } = await response.json() as VersionPages
  if (!targets?.length) return ofOneDocument()
  let left = page
  for (const { texBase, pages } of targets) {
    if (left <= pages) return `${encodeURIComponent(texBase)}-page-${left}.svg`
    left -= pages
  }
  throw new Error(`it had ${page - left} pages`)
}

async function fetchPage(projectName: string, version: string, page: number): Promise<string> {
  const response = await fetch(appendToken(savedVersionUrl(projectName, version, await pageFile(projectName, version, page))))
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.text()
}

const pages = new Map<string, Promise<string>>()

/**
 * The SVG of a page of the open paper, as a saved version had it. A version
 * never changes, so each page is fetched once; a failure is tried again.
 */
export function loadSavedVersionPage(projectName: string, version: string, page: number): Promise<string> {
  const key = JSON.stringify([projectName, version, page])
  let text = pages.get(key)
  if (!text) {
    text = fetchPage(projectName, version, page)
    pages.set(key, text)
    text.catch(() => pages.delete(key))
  }
  return text
}
